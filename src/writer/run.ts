import type { KeyRecordPort } from '../core/ports.js'
import type { ReconcileResult } from '../core/reconcile.js'
import { ReconcileError } from '../core/reconcile.js'
import type { SubjectsFile } from '../core/subjects.js'
import { lifecyclePolicy } from '../core/lifecycle.js'
import { DEFAULT_TTL_SECONDS } from '../core/reconcile.js'
import {
  dueTimes,
  oldestDue,
  OVERDUE_AFTER_SECONDS,
  parseDueKey,
  pendingWork,
  sameDueTimes
} from './due.js'
import { describeError, type Logger } from './logger.js'
import type { DueTimesPort, LeasePort } from './ports.js'
import { lifecycleSettings, type Settings } from './settings.js'

/** What `run` needs from the core, so tests can stand in for it. */
export interface ReconcilerLike {
  reconcile(options: { now: Date }): Promise<ReconcileResult>
}

export interface RunDeps {
  settings: Settings
  log: Logger
  now(): Date
  sleep(ms: number): Promise<void>
  lease: LeasePort
  dueTimes: DueTimesPort
  keyRecord: KeyRecordPort
  /** Build the reconciler for these subjects (it resolves the distribution). */
  reconciler(subjects: SubjectsFile): Promise<ReconcilerLike>
  /** Read the subjects file shipped with the deploy, refusing a wrong hash. */
  readSubjects(path: string, sha256: string): Promise<SubjectsFile>
}

export type RunTrigger = 'deploy' | 'schedule'

export interface RunRequest {
  trigger: RunTrigger
  /** The subjects file's path in the build, and the hash the deploy named. */
  subjectsFile: string
  subjectsSha256: string
  /** Names the lease's holder: the invocation's request id. */
  requestId: string
  /** Time left before Lambda stops the invocation. */
  remainingMs(): number
}

export type RunOutcome =
  | { status: 'reconciled'; result: ReconcileResult }
  /** Another run held the lease, so this one did nothing. */
  | { status: 'skipped'; reason: 'lease-held' }

/** A subject's signer tag maps to no role in `SIGNER_ROLES`. */
export class MissingSignerRolesError extends Error {
  readonly name = 'MissingSignerRolesError'

  constructor(readonly signerTags: readonly string[]) {
    super(
      `SIGNER_ROLES has no role for the signer tag(s) ${signerTags.join(', ')} in the subjects file`
    )
  }
}

/** The lease stayed held until there was no time left to reconcile. */
export class LeaseHeldError extends Error {
  readonly name = 'LeaseHeldError'

  constructor() {
    super(
      'another reconcile held the lease until there was no time left to wait for it'
    )
  }
}

/** A lease outlives its invocation by this much, then expires. */
export const LEASE_GRACE_MS = 30_000
/** A run that waits for the lease looks again this often. */
export const LEASE_POLL_MS = 5_000
/** A run that waits for the lease stops waiting with this much time left. */
export const MIN_RUN_MS = 120_000

/**
 * One reconcile, one at a time.
 *
 * Refused before any work: unusable settings are the caller's business, and
 * a subjects file with a signer tag that `SIGNER_ROLES` does not map. Then
 * the run takes the lease, a conditional row in the key-record table that
 * expires when the invocation would have. If it is held:
 *
 * - the hourly schedule exits cleanly (`skipped`): the holder is doing the
 *   work, and the next hour looks again;
 * - a deploy waits for it, so the deploy's own subjects file is reconciled
 *   and a deploy never reports success for work that was not done; it fails
 *   if the lease is still held when too little time is left to run.
 *
 * Afterwards it records which work is still due (mints, retirements,
 * compromises, rotations, alias moves, deletions and removals), and logs
 * `ROTATION_OVERDUE` for the oldest when it is over a day late, which the
 * platform's metric filter counts. A failed run throws after the lease is
 * released.
 */
export async function runReconcile(
  deps: RunDeps,
  request: RunRequest
): Promise<RunOutcome> {
  const { log, settings } = deps
  const subjects = await deps.readSubjects(
    request.subjectsFile,
    request.subjectsSha256
  )
  const unmapped = [
    ...new Set(
      subjects.subjects
        .map((subject) => subject.signerTag)
        .filter((tag) => !Object.hasOwn(settings.signerRoles, tag))
    )
  ].sort()
  if (unmapped.length > 0) throw new MissingSignerRolesError(unmapped)

  if (!(await acquire(deps, request))) {
    log.info('RECONCILE_SKIPPED', {
      trigger: request.trigger,
      reason: 'lease-held'
    })
    return { status: 'skipped', reason: 'lease-held' }
  }
  try {
    return await reconcileHoldingLease(deps, request, subjects)
  } finally {
    try {
      await deps.lease.release(request.requestId)
    } catch (error) {
      log.warn('LEASE_RELEASE_FAILED', describeError(error))
    }
  }
}

/** True once this run holds the lease; false if a schedule found it held. */
async function acquire(deps: RunDeps, request: RunRequest): Promise<boolean> {
  for (;;) {
    const now = deps.now()
    const expiresAt = new Date(
      now.getTime() + request.remainingMs() + LEASE_GRACE_MS
    )
    if (await deps.lease.tryAcquire(request.requestId, now, expiresAt)) {
      return true
    }
    if (request.trigger === 'schedule') return false
    if (request.remainingMs() - LEASE_POLL_MS < MIN_RUN_MS) {
      throw new LeaseHeldError()
    }
    deps.log.info('LEASE_HELD_WAITING', { trigger: request.trigger })
    await deps.sleep(LEASE_POLL_MS)
  }
}

async function reconcileHoldingLease(
  deps: RunDeps,
  request: RunRequest,
  subjects: SubjectsFile
): Promise<RunOutcome> {
  const { log } = deps
  log.info('RECONCILE_STARTED', {
    trigger: request.trigger,
    subjects: subjects.subjects.length
  })
  let result: ReconcileResult | undefined
  let failure: unknown
  try {
    const reconciler = await deps.reconciler(subjects)
    result = await reconciler.reconcile({ now: deps.now() })
  } catch (error) {
    failure = error
  }
  await trackDue(deps, subjects, failure !== undefined)
  if (failure !== undefined || result === undefined) {
    log.error('RECONCILE_FAILED', {
      trigger: request.trigger,
      ...describeError(failure),
      ...(failure instanceof ReconcileError
        ? {
            failedSubjects: failure.failures.map((f) => f.name),
            actions: actions(failure.result)
          }
        : {})
    })
    throw failure
  }
  log.info('RECONCILE_DONE', {
    trigger: request.trigger,
    actions: actions(result)
  })
  return { status: 'reconciled', result }
}

function actions(result: ReconcileResult): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const { action } of result.subjects) {
    counts[action] = (counts[action] ?? 0) + 1
  }
  return counts
}

/**
 * Record which work is still due after a run. After a failed run, it is what
 * the lifecycle rules say is due for each subject of the file, since the
 * time the key record says it fell due, or else since it was first seen so;
 * after a good run nothing is. Failing to record this never fails the run it
 * follows.
 */
async function trackDue(
  deps: RunDeps,
  subjects: SubjectsFile,
  failed: boolean
): Promise<void> {
  try {
    const now = deps.now()
    const previous = await deps.dueTimes.read()
    const pending = failed
      ? pendingWork(
          subjects,
          (await deps.keyRecord.list()).map((entry) => entry.value),
          lifecyclePolicy(
            lifecycleSettings(deps.settings),
            DEFAULT_TTL_SECONDS
          ),
          now
        )
      : []
    const next = dueTimes(previous, pending, now)
    if (!sameDueTimes(previous, next)) await deps.dueTimes.write(next)
    const oldest = oldestDue(next, now)
    if (oldest !== undefined && oldest.seconds > OVERDUE_AFTER_SECONDS) {
      deps.log.error('ROTATION_OVERDUE', {
        ...parseDueKey(oldest.key),
        dueSeconds: oldest.seconds,
        overdueSeconds: oldest.seconds - OVERDUE_AFTER_SECONDS
      })
    }
  } catch (error) {
    deps.log.error('DUE_TRACKING_FAILED', describeError(error))
  }
}
