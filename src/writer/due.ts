import {
  dueWork,
  type DueAction,
  type LifecyclePolicy
} from '../core/lifecycle.js'
import type { KeyRecordEntry } from '../core/ports.js'
import type { SubjectsFile } from '../core/subjects.js'
import type { DueSince } from './ports.js'

/** Due work this much behind is logged as `ROTATION_OVERDUE`. */
export const OVERDUE_AFTER_SECONDS = 24 * 60 * 60

/** One piece of due work, keyed for the due-times row. */
export interface PendingWork {
  /** `<subject>` for a mint (as rows written before rotation existed), else `<subject>:<action>`. */
  key: string
  /** Since when it has been due, when the key record says. */
  since?: string
}

/** The due-times key of a subject's due `action`. */
export function dueKey(subject: string, action: DueAction): string {
  return action === 'mint' ? subject : `${subject}:${action}`
}

/** The subject and action a due-times key names. */
export function parseDueKey(key: string): {
  subject: string
  action: DueAction
} {
  const [subject = key, action = 'mint'] = key.split(':')
  return { subject, action: action as DueAction }
}

/**
 * The work due and not done for every subject of the file at `now`, by the
 * lifecycle rules (`dueWork`): mints, retirements, compromises, rotations,
 * alias moves, deletions and removals. Work still waiting out a delay is not
 * due.
 */
export function pendingWork(
  subjects: SubjectsFile,
  entries: readonly KeyRecordEntry[],
  policy: LifecyclePolicy,
  now: Date
): PendingWork[] {
  const pending = new Map<string, PendingWork>()
  for (const subject of subjects.subjects) {
    const held = entries.filter((entry) => entry.subject === subject.name)
    for (const work of dueWork(subject, held, policy, now)) {
      // One action can be due for several keys (two old keys to delete):
      // the work has been due since the earliest of them.
      const key = dueKey(subject.name, work.action)
      const since = earliest(pending.get(key)?.since, work.since)
      pending.set(key, { key, ...(since !== undefined ? { since } : {}) })
    }
  }
  return [...pending.values()]
}

/**
 * The due times after a run: each pending piece of work keeps the earliest
 * time known for it (the stored one, or the time the record says it fell
 * due), or `now` the first time it is seen; work no longer pending is
 * dropped.
 */
export function dueTimes(
  previous: DueSince,
  pending: readonly PendingWork[],
  now: Date
): DueSince {
  const next: Record<string, string> = {}
  for (const { key, since } of pending) {
    const known = [previous[key], since].filter(
      (time): time is string => time !== undefined
    )
    next[key] =
      known.length > 0
        ? known.sort((a, b) => Date.parse(a) - Date.parse(b))[0]!
        : now.toISOString()
  }
  return next
}

/** The longest-due work and how long it has been due, in whole seconds. */
export function oldestDue(
  since: DueSince,
  now: Date
): { key: string; seconds: number } | undefined {
  let oldest: { key: string; seconds: number } | undefined
  for (const [key, time] of Object.entries(since)) {
    const seconds = Math.max(
      0,
      Math.floor((now.getTime() - new Date(time).getTime()) / 1000)
    )
    if (oldest === undefined || seconds > oldest.seconds) {
      oldest = { key, seconds }
    }
  }
  return oldest
}

export function sameDueTimes(a: DueSince, b: DueSince): boolean {
  const keys = Object.keys(a)
  return (
    keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k])
  )
}

/** The earlier of two times; a time known beats one that is not. */
function earliest(
  a: string | undefined,
  b: string | undefined
): string | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return Date.parse(b) < Date.parse(a) ? b : a
}
