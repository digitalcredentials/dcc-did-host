import type { KeyRecordEntry } from '../core/ports.js'
import type { SubjectsFile } from '../core/subjects.js'
import type { DueSince } from './ports.js'

/** A due action this much behind is logged as `ROTATION_OVERDUE`. */
export const OVERDUE_AFTER_SECONDS = 24 * 60 * 60

/**
 * The subjects whose mint is due and not done: not retired, with no
 * key-record entry, or an entry still marked `minting`. (Rotation is due
 * work too, but it comes later; this is minting only.) `created` is the time
 * a started mint began, when the record has one.
 */
export function pendingMints(
  subjects: SubjectsFile,
  entries: readonly KeyRecordEntry[]
): { name: string; created?: string }[] {
  const pending: { name: string; created?: string }[] = []
  for (const subject of subjects.subjects) {
    if (subject.retired) continue
    const held = entries.filter((entry) => entry.subject === subject.name)
    if (held.length === 0) {
      pending.push({ name: subject.name })
    } else if (held.some((entry) => entry.minting !== undefined)) {
      const created = held.find((entry) => entry.minting)?.created
      pending.push({ name: subject.name, ...(created ? { created } : {}) })
    }
  }
  return pending
}

/**
 * The due times after a run: each pending subject keeps the earliest time
 * known for it (the stored one, or its record's `created`), or `now` the
 * first time it is seen; subjects no longer pending are dropped.
 */
export function dueTimes(
  previous: DueSince,
  pending: readonly { name: string; created?: string }[],
  now: Date
): DueSince {
  const next: Record<string, string> = {}
  for (const { name, created } of pending) {
    const known = [previous[name], created].filter(
      (time): time is string => time !== undefined
    )
    next[name] = known.length > 0 ? known.sort()[0]! : now.toISOString()
  }
  return next
}

/** The longest-due subject and how long it has been due, in whole seconds. */
export function oldestDue(
  since: DueSince,
  now: Date
): { name: string; seconds: number } | undefined {
  let oldest: { name: string; seconds: number } | undefined
  for (const [name, time] of Object.entries(since)) {
    const seconds = Math.max(
      0,
      Math.floor((now.getTime() - new Date(time).getTime()) / 1000)
    )
    if (oldest === undefined || seconds > oldest.seconds) {
      oldest = { name, seconds }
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
