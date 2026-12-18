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
}

/** CloudFormation refuses a response over 4096 bytes; a reason is kept short. */
const MAX_REASON_LENGTH = 1000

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
      const outcome = await deps.run({
        trigger: 'deploy',
        subjectsFile,
        subjectsSha256,
        requestId: invocation.requestId,
        remainingMs: invocation.remainingMs
      })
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
  await deps.respond(event.ResponseURL, JSON.stringify(response))
  return response
}

/**
 * PUT `body` to a custom resource's pre-signed S3 URL, as CloudFormation
 * expects: no content type, and the length of the body.
 */
export function putResponse(url: string, body: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    if (target.protocol !== 'https:') {
      reject(new Error('the response URL must be https'))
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
