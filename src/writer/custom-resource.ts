import { request } from 'node:https'
import { describeError, type Logger } from './logger.js'
import type { RunOutcome, RunRequest } from './run.js'

/** The parts of a CloudFormation custom resource event read here. */
export interface CustomResourceEvent {
  RequestType: 'Create' | 'Update' | 'Delete'
  ResponseURL: string
  StackId: string
  RequestId: string
  LogicalResourceId: string
  PhysicalResourceId?: string
  ResourceProperties?: Record<string, unknown>
}

export function isCustomResourceEvent(
  event: unknown
): event is CustomResourceEvent {
  const e = event as Partial<CustomResourceEvent> | null
  return (
    typeof e === 'object' &&
    e !== null &&
    (e.RequestType === 'Create' ||
      e.RequestType === 'Update' ||
      e.RequestType === 'Delete') &&
    typeof e.ResponseURL === 'string' &&
    typeof e.StackId === 'string' &&
    typeof e.RequestId === 'string' &&
    typeof e.LogicalResourceId === 'string'
  )
}

export interface CustomResourceResponse {
  Status: 'SUCCESS' | 'FAILED'
  Reason: string
  PhysicalResourceId: string
  StackId: string
  RequestId: string
  LogicalResourceId: string
  Data?: Record<string, string>
}

export interface CustomResourceDeps {
  log: Logger
  /** Run reconcile for a deploy. */
  run(request: RunRequest): Promise<RunOutcome>
  /** PUT the response body to the event's pre-signed URL. */
  respond(url: string, body: string): Promise<void>
  sleep(ms: number): Promise<void>
}

/** CloudFormation refuses a response over 4096 bytes; a reason is kept short. */
const MAX_REASON_LENGTH = 1000

/** A run is stopped this long before Lambda would stop it, to answer in time. */
export const ANSWER_MARGIN_MS = 5_000
/** The wait before the one retry of a response that could not be sent. */
export const RESPOND_RETRY_MS = 1_000

/**
 * Handle a `Custom::Reconcile` event. Create and Update run `reconcile`
 * against the subjects file the properties name (`SubjectsFile`,
 * `SubjectsSha256`) and answer SUCCESS, or FAILED with the reason, so a
 * failed reconcile fails the deploy. Delete does nothing and answers
 * SUCCESS. Every event is answered: whatever goes wrong, CloudFormation
 * hears FAILED rather than waiting out its timeout.
 */
export async function handleCustomResource(
  deps: CustomResourceDeps,
  event: CustomResourceEvent,
  invocation: { requestId: string; remainingMs(): number }
): Promise<CustomResourceResponse> {
  const { log } = deps
  const physicalId =
    event.PhysicalResourceId ?? `reconcile-${event.LogicalResourceId}`
  const base = {
    PhysicalResourceId: physicalId,
    StackId: event.StackId,
    RequestId: event.RequestId,
    LogicalResourceId: event.LogicalResourceId
  }

  let response: CustomResourceResponse
  if (event.RequestType === 'Delete') {
    log.info('CUSTOM_RESOURCE_DELETE', {})
    response = { Status: 'SUCCESS', Reason: 'Nothing to delete', ...base }
  } else {
    try {
      const properties = event.ResourceProperties ?? {}
      const subjectsFile = properties.SubjectsFile
      const subjectsSha256 = properties.SubjectsSha256
      if (
        typeof subjectsFile !== 'string' ||
        typeof subjectsSha256 !== 'string'
      ) {
        throw new Error(
          'the resource must have the string properties SubjectsFile and SubjectsSha256'
        )
      }
      const outcome = await withinTime(
        deps.run({
          trigger: 'deploy',
          subjectsFile,
          subjectsSha256,
          requestId: invocation.requestId,
          remainingMs: invocation.remainingMs
        }),
        invocation.remainingMs() - ANSWER_MARGIN_MS
      )
      response = {
        Status: 'SUCCESS',
        Reason: 'Reconciled',
        ...base,
        Data: {
          subjects: String(
            outcome.status === 'reconciled' ? outcome.result.subjects.length : 0
          )
        }
      }
    } catch (error) {
      const { errorName, errorMessage } = describeError(error)
      log.error('CUSTOM_RESOURCE_FAILED', {
        requestType: event.RequestType,
        errorName,
        errorMessage
      })
      response = {
        Status: 'FAILED',
        Reason: `${errorName}: ${errorMessage}`.slice(0, MAX_REASON_LENGTH),
        ...base
      }
    }
  }
  await answer(deps, event.ResponseURL, JSON.stringify(response))
  return response
}

/** The run did not finish in time for the answer to be sent. */
export class RunTimedOutError extends Error {
  readonly name = 'RunTimedOutError'

  constructor() {
    super(
      'reconcile did not finish before the function timed out; its lease expires on its own and a new deploy runs it again'
    )
  }
}

/**
 * `run`, unless it takes longer than `ms`: then a `RunTimedOutError`, so
 * CloudFormation is told FAILED instead of waiting out its own timeout. The
 * run is left to finish or be frozen with the invocation.
 */
async function withinTime<T>(run: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  run.catch(() => undefined)
  try {
    return await Promise.race([
      run,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new RunTimedOutError()),
          Math.max(ms, 0)
        )
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Send the response, and once more after a wait if that fails. A response
 * that cannot be sent leaves CloudFormation waiting, so the failure is
 * logged (never with the URL, which is pre-signed) and thrown, for Lambda's
 * `Errors` to count.
 */
async function answer(
  deps: CustomResourceDeps,
  url: string,
  body: string
): Promise<void> {
  let failure = ''
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await deps.respond(url, body)
      return
    } catch (error) {
      const { errorName, errorMessage } = describeError(error)
      const message = errorMessage.replace(/https?:\/\/\S+/g, '[a URL]')
      deps.log.error('CUSTOM_RESOURCE_RESPONSE_FAILED', {
        attempt,
        errorName,
        errorMessage: message
      })
      failure = `${errorName}: ${message}`
    }
    if (attempt === 1) await deps.sleep(RESPOND_RETRY_MS)
  }
  throw new Error(`CloudFormation could not be answered: ${failure}`)
}

/**
 * PUT `body` to a custom resource's pre-signed S3 URL, as CloudFormation
 * expects: no content type, and the length of the body.
 */
export function putResponse(url: string, body: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let target: URL
    try {
      target = new URL(url)
    } catch {
      reject(new Error('the response URL is not a URL'))
      return
    }
    if (target.protocol !== 'https:') {
      reject(new Error('the response URL must be https'))
      return
    }
    // CloudFormation's response URLs are pre-signed S3 URLs.
    if (!target.hostname.endsWith('.amazonaws.com')) {
      reject(new Error('the response URL must be on amazonaws.com'))
      return
    }
    const req = request(
      target,
      {
        method: 'PUT',
        headers: {
          'content-type': '',
          'content-length': Buffer.byteLength(body)
        }
      },
      (res) => {
        res.resume()
        res.on('end', () => {
          const status = res.statusCode ?? 0
          if (status >= 200 && status < 300) resolve()
          else
            reject(
              new Error(`CloudFormation answered the response with ${status}`)
            )
        })
      }
    )
    req.on('error', reject)
    req.setTimeout(10_000, () =>
      req.destroy(new Error('the response timed out'))
    )
    req.end(body)
  })
}
