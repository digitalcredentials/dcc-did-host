import type { SubjectsFile } from '../core/subjects.js'
import {
  handleCustomResource,
  isCustomResourceEvent
} from './custom-resource.js'
import {
  isFunctionUrlEvent,
  serveFunctionUrl,
  type FunctionUrlResult
} from './function-url.js'
import { healthApp, type HealthChecks } from './health.js'
import { describeError, type Logger } from './logger.js'
import type { DueTimesPort, LeasePort } from './ports.js'
import {
  runReconcile,
  type ReconcilerLike,
  type RunOutcome,
  type RunTrigger
} from './run.js'
import type { KeyRecordPort } from '../core/ports.js'
import {
  SettingsError,
  type Settings,
  type SettingsResult
} from './settings.js'

/** The AWS side of the writer, built once the settings have read. */
export interface WriterAws {
  lease: LeasePort
  dueTimes: DueTimesPort
  keyRecord: KeyRecordPort
  health: HealthChecks
  reconciler(subjects: SubjectsFile): Promise<ReconcilerLike>
}

export interface WriterDeps {
  settings: SettingsResult
  log: Logger
  now(): Date
  sleep(ms: number): Promise<void>
  readSubjects(path: string, sha256: string): Promise<SubjectsFile>
  respond(url: string, body: string): Promise<void>
  /** Called at most once, and only with settings that read. */
  aws(settings: Settings): WriterAws
}

/** The parts of Lambda's context read here. */
export interface InvocationContext {
  awsRequestId: string
  getRemainingTimeInMillis(): number
}

/** The hourly schedule's constant input. */
export interface ScheduleEvent {
  kind: 'schedule'
  subjectsFile: string
  subjectsSha256: string
}

export function isScheduleEvent(event: unknown): event is ScheduleEvent {
  const e = event as Partial<ScheduleEvent> | null
  return (
    typeof e === 'object' &&
    e !== null &&
    e.kind === 'schedule' &&
    typeof e.subjectsFile === 'string' &&
    typeof e.subjectsSha256 === 'string'
  )
}

/** The event is none of the three the writer answers. */
export class UnknownEventError extends Error {
  readonly name = 'UnknownEventError'

  constructor() {
    super(
      'the event is not a Function URL request, a CloudFormation custom resource request or the hourly schedule'
    )
  }
}

export type WriterResult =
  FunctionUrlResult | RunOutcome | { status: 'answered' }

/**
 * The writer Lambda's one entry point, which tells its three kinds of event
 * apart by their shape:
 *
 * - a Function URL request (CloudFront's `/health/*`) goes to the Hono app;
 * - a CloudFormation custom resource request reconciles on Create and
 *   Update, and is answered to its response URL, whatever happens;
 * - the hourly schedule's event reconciles, and throws if reconcile fails,
 *   so Lambda's `Errors` metric counts it.
 *
 * Nothing here throws while the module loads: settings that do not read are
 * reported by each route when it is used.
 */
export function createHandler(deps: WriterDeps) {
  let aws: WriterAws | undefined
  const awsOf = (): WriterAws => {
    if (!deps.settings.ok) throw new SettingsError(deps.settings.problems)
    aws ??= deps.aws(deps.settings.settings)
    return aws
  }

  const run = async (
    trigger: RunTrigger,
    request: {
      subjectsFile: string
      subjectsSha256: string
      requestId: string
      remainingMs(): number
    }
  ): Promise<RunOutcome> => {
    const { settings } = deps
    if (!settings.ok) throw new SettingsError(settings.problems)
    const parts = awsOf()
    return runReconcile(
      {
        settings: settings.settings,
        log: deps.log,
        now: deps.now,
        sleep: deps.sleep,
        lease: parts.lease,
        dueTimes: parts.dueTimes,
        keyRecord: parts.keyRecord,
        reconciler: parts.reconciler,
        readSubjects: deps.readSubjects
      },
      { ...request, trigger }
    )
  }

  const app = healthApp({
    settings: deps.settings,
    checks: () => awsOf().health,
    log: deps.log
  })

  return async function handler(
    event: unknown,
    context: InvocationContext
  ): Promise<WriterResult> {
    if (isFunctionUrlEvent(event)) return serveFunctionUrl(app, event)

    if (isCustomResourceEvent(event)) {
      await handleCustomResource(
        {
          log: deps.log,
          run: (request) =>
            run(request.trigger, {
              subjectsFile: request.subjectsFile,
              subjectsSha256: request.subjectsSha256,
              requestId: request.requestId,
              remainingMs: request.remainingMs
            }),
          respond: deps.respond,
          sleep: deps.sleep
        },
        event,
        {
          requestId: context.awsRequestId,
          remainingMs: () => context.getRemainingTimeInMillis()
        }
      )
      return { status: 'answered' }
    }

    if (isScheduleEvent(event)) {
      try {
        return await run('schedule', {
          subjectsFile: event.subjectsFile,
          subjectsSha256: event.subjectsSha256,
          requestId: context.awsRequestId,
          remainingMs: () => context.getRemainingTimeInMillis()
        })
      } catch (error) {
        deps.log.error('SCHEDULE_FAILED', describeError(error))
        throw error
      }
    }

    deps.log.error('UNKNOWN_EVENT', {})
    throw new UnknownEventError()
  }
}
