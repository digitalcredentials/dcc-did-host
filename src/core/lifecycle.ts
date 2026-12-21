import type { KeyRecordEntry, KeyRecordKey } from './ports.js'
import type { Subject } from './subjects.js'

/**
 * The key lifecycle's rules, as pure functions of the subjects file, the key
 * record and the time. `reconcile` acts on them, and the writer uses the same
 * rules to tell which work is due and how late it is.
 *
 * A signing key's life, for a `scheduled` subject:
 *
 * 1. once the current key has been current for `rotationDays`, a new key is
 *    made and recorded `pending`, and a log entry adds it to the document;
 * 2. once that log has been published for `aliasDelaySeconds` (so the read
 *    path and every resolver's cache hold it), the signing alias moves to the
 *    new key, which becomes `current`; the old key becomes `retired`;
 * 3. once the old key has been retired for `deletionDelaySeconds` (so every
 *    signer has picked up the moved alias), its private key is scheduled
 *    for deletion;
 * 4. once it has been retired for its kind's retention, a log entry takes its
 *    public key out of the document. With retention `forever` it stays.
 *
 * A key named under the subject's `compromised` skips the waits: one entry
 * adds the replacement and removes the suspect key, the alias moves at once,
 * and the suspect key is scheduled for deletion at once. A compromised update
 * key is replaced by one entry, signed by the old key, that names the new
 * one. A retired subject's signing keys are retired and scheduled for
 * deletion at once; its public keys stay listed, its update key is kept, and
 * its log is written no more except to remove a compromised key.
 */

/** How long an old public key stays listed: a number of days, or for ever. */
export type Retention = number | 'forever'

/**
 * Retention by subject kind. Registry DIDs keep every old public key for
 * ever in every environment, so what the registry signed always verifies;
 * only tenants' retention is a setting.
 */
export interface RetentionDays {
  tenant: Retention
  registry: 'forever'
}

export interface LifecyclePolicy {
  /** Days a `scheduled` subject's signing key is current before it is replaced. */
  rotationDays: number
  /** Days a retired signing key's public key stays listed, by subject kind. */
  retentionDays: Readonly<RetentionDays>
  /** Seconds from publishing a new signing key to moving the alias to it. */
  aliasDelaySeconds: number
  /** Seconds from retiring a signing key on rotation to deleting its private key. */
  deletionDelaySeconds: number
}

export const DEFAULT_ROTATION_DAYS = 90
/**
 * Signers find their key through the alias and refresh it every few
 * minutes; a day leaves room for a signer that was mid-way through a batch,
 * or briefly unable to reach KMS, when the alias moved.
 */
export const DEFAULT_DELETION_DELAY_SECONDS = 24 * 60 * 60

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * The policy with defaults for whatever is left out: rotation every
 * `DEFAULT_ROTATION_DAYS`, old public keys kept for ever, the alias moved
 * one `ttl` after a new key is published, and an old private key deleted
 * `DEFAULT_DELETION_DELAY_SECONDS` after it is retired.
 */
export function lifecyclePolicy(
  options: Partial<LifecyclePolicy>,
  ttlSeconds: number
): LifecyclePolicy {
  return {
    rotationDays: options.rotationDays ?? DEFAULT_ROTATION_DAYS,
    retentionDays: options.retentionDays ?? {
      tenant: 'forever',
      registry: 'forever'
    },
    aliasDelaySeconds: options.aliasDelaySeconds ?? ttlSeconds,
    deletionDelaySeconds:
      options.deletionDelaySeconds ?? DEFAULT_DELETION_DELAY_SECONDS
  }
}

/** Work `reconcile` has to do for a subject, and since when it has been due. */
export type DueAction =
  | 'mint'
  | 'retire'
  | 'compromise'
  | 'publish-key'
  | 'move-alias'
  | 'rotate'
  | 'delete-key'
  | 'remove-key'

export interface DueWork {
  action: DueAction
  /**
   * Since when it has been due, when the record says. Absent when only the
   * subjects file says it is due (a mark the file gained at some time), or a
   * run left it half done; the writer then counts from when it first saw it.
   */
  since?: string
}

/** The key's public key as a Multikey, if the record holds it. */
export function recordedMultikey(key: KeyRecordKey): string | undefined {
  if (key.publicKeyMultibase !== undefined) return key.publicKeyMultibase
  const fragment = key.verificationMethodId?.split('#')[1]
  return fragment === undefined || fragment === '' ? undefined : fragment
}

/**
 * The Multikey a `compromised` entry names: a verification-method id (of
 * the did:webvh DID or its did:web twin) or a bare Multikey, as in
 * `updateKeys`.
 */
export function markedMultikey(mark: string): string {
  const hash = mark.indexOf('#')
  return hash === -1 ? mark : mark.slice(hash + 1)
}

/** The one key of `role` with `status`; throws if there are several. */
export function onlyKey(
  entry: KeyRecordEntry,
  role: KeyRecordKey['role'],
  status: KeyRecordKey['status']
): KeyRecordKey | undefined {
  const found = entry.keys.filter(
    (key) => key.role === role && key.status === status
  )
  if (found.length > 1) {
    throw new Error(
      `${entry.did} has ${found.length} ${status} ${role} keys in the key record, not at most 1`
    )
  }
  return found[0]
}

/** A pending key that is not compromised: the one to bring into use. */
export function livePending(
  entry: KeyRecordEntry,
  role: KeyRecordKey['role']
): KeyRecordKey | undefined {
  const pending = onlyKey(entry, role, 'pending')
  return pending?.compromised === undefined ? pending : undefined
}

/**
 * When the subject's current signing key is due to be replaced on schedule,
 * or `undefined` if it is not: the subject is `on-demand` or retired, or a
 * replacement is already pending.
 */
export function rotationDueAt(
  subject: Subject,
  entry: KeyRecordEntry,
  policy: LifecyclePolicy
): Date | undefined {
  if (subject.rotate !== 'scheduled' || subject.retired) return undefined
  if (entry.retired !== undefined || entry.minting !== undefined) {
    return undefined
  }
  if (livePending(entry, 'signing') !== undefined) return undefined
  const current = onlyKey(entry, 'signing', 'current')
  // Keys minted before rotation existed carry no `activated`: they became
  // current when the DID was made.
  const since = current?.activated ?? entry.created
  if (current === undefined || since === undefined) return undefined
  return new Date(new Date(since).getTime() + policy.rotationDays * DAY_MS)
}

/**
 * When the alias is due to move to the pending signing key: at once if the
 * current key is compromised, otherwise `aliasDelaySeconds` after the
 * pending key was published. `undefined` while nothing is pending or the
 * pending key is not published yet.
 */
export function aliasDueAt(
  entry: KeyRecordEntry,
  policy: LifecyclePolicy
): Date | undefined {
  if (entry.retired !== undefined) return undefined
  const pending = livePending(entry, 'signing')
  if (pending?.published === undefined) return undefined
  const published = new Date(pending.published)
  const current = onlyKey(entry, 'signing', 'current')
  if (current?.compromised !== undefined) return published
  return new Date(published.getTime() + policy.aliasDelaySeconds * 1000)
}

/**
 * When a retired key's private key is due for deletion: at once if it is
 * compromised, an update key (replaced only when compromised), or retired
 * with its subject; otherwise `deletionDelaySeconds` after it was retired.
 * `undefined` if it is not retired or is already scheduled.
 */
export function deletionDueAt(
  entry: KeyRecordEntry,
  key: KeyRecordKey,
  policy: LifecyclePolicy
): Date | undefined {
  if (key.status !== 'retired' || key.deletionScheduled !== undefined) {
    return undefined
  }
  const retired = new Date(key.retired ?? key.compromised ?? entry.retired ?? 0)
  if (
    key.compromised !== undefined ||
    key.role === 'update' ||
    entry.retired !== undefined
  ) {
    return retired
  }
  return new Date(retired.getTime() + policy.deletionDelaySeconds * 1000)
}

/**
 * When a retired signing key's public key is due to leave the document by
 * its kind's retention, or `undefined` if it is kept: retention `forever`,
 * the key is not retired or not yet deleted, or the subject is retired (its
 * log is kept as it was).
 */
export function removalDueAt(
  subject: Subject,
  entry: KeyRecordEntry,
  key: KeyRecordKey,
  policy: LifecyclePolicy
): Date | undefined {
  const retention = policy.retentionDays[subject.kind]
  if (
    retention === 'forever' ||
    key.role !== 'signing' ||
    key.status !== 'retired' ||
    key.retired === undefined ||
    key.deletionScheduled === undefined ||
    key.removed !== undefined ||
    entry.retired !== undefined
  ) {
    return undefined
  }
  return new Date(new Date(key.retired).getTime() + retention * DAY_MS)
}

/** True if `at` is set and not later than `now`. */
export function isDue(at: Date | undefined, now: Date): at is Date {
  return at !== undefined && at.getTime() <= now.getTime()
}

/**
 * The work due for one subject of the subjects file at `now`, given the key
 * record entries held for its name. Work still waiting out a delay is not
 * due. After a run that went well nothing is due; after one that failed,
 * this is what the next run has to do.
 */
export function dueWork(
  subject: Subject,
  entries: readonly KeyRecordEntry[],
  policy: LifecyclePolicy,
  now: Date
): DueWork[] {
  if (entries.length === 0) return subject.retired ? [] : [{ action: 'mint' }]
  const work: DueWork[] = []
  for (const entry of entries) {
    if (entry.minting !== undefined) {
      work.push({
        action: 'mint',
        ...(entry.created !== undefined ? { since: entry.created } : {})
      })
      continue
    }
    if (subject.retired && entry.retired === undefined) {
      work.push({ action: 'retire' })
    }
    const marked = new Set(
      entry.keys
        .filter((key) => key.compromised !== undefined)
        .map(recordedMultikey)
    )
    if (
      (subject.compromised ?? []).some(
        (mark) => !marked.has(markedMultikey(mark))
      )
    ) {
      work.push({ action: 'compromise' })
    }
    if (
      entry.keys.some(
        (key) =>
          key.status === 'pending' &&
          key.compromised === undefined &&
          key.published === undefined
      )
    ) {
      work.push({ action: 'publish-key' })
    }
    const timed: [DueAction, Date | undefined][] = [
      ['move-alias', aliasDueAt(entry, policy)],
      ['rotate', rotationDueAt(subject, entry, policy)],
      ...entry.keys.map((key): [DueAction, Date | undefined] => [
        'delete-key',
        deletionDueAt(entry, key, policy)
      ]),
      ...entry.keys.map((key): [DueAction, Date | undefined] => [
        'remove-key',
        removalDueAt(subject, entry, key, policy)
      ])
    ]
    for (const [action, at] of timed) {
      if (isDue(at, now)) work.push({ action, since: at.toISOString() })
    }
  }
  return work
}
