import {
  SCID_PLACEHOLDER,
  type DIDDoc,
  type DIDLog,
  type VerificationMethod
} from '@interop/did-method-webvh'
import { assertHost, hostedLocation, type HostedLocation } from './dids.js'
import {
  aliasDueAt,
  deletionDueAt,
  isDue,
  lifecyclePolicy,
  livePending,
  markedMultikey,
  onlyKey,
  recordedMultikey,
  removalDueAt,
  rotationDueAt,
  type LifecyclePolicy
} from './lifecycle.js'
import { ed25519Multikey, ed25519PublicKey } from './multikey.js'
import type {
  CachePort,
  KeyRecordEntry,
  KeyRecordKey,
  KeyRecordPort,
  KeysPort,
  PublishedFilesPort,
  Versioned
} from './ports.js'
import type { Subject, SubjectsFile } from './subjects.js'
import {
  appendEntry,
  createGenesis,
  deriveDidWebDocument,
  isoSeconds,
  parseLog,
  resolveLog,
  serializeDocument,
  serializeLog,
  type Genesis,
  type ResolvedLog
} from './webvh.js'

/** The log's `ttl` and the read path's cache lifetime, in seconds. */
export const DEFAULT_TTL_SECONDS = 300

/** Media type of a published `did.jsonl` (the did:webvh specification's SHOULD). */
export const LOG_CONTENT_TYPE = 'text/jsonl'
/** Media type of a published `did.json`, a DID document in JSON. */
export const DOCUMENT_CONTENT_TYPE = 'application/did+json'

export interface ReconcilerOptions {
  /** The host DIDs are minted under, such as `id.staging.dccommons.org`. */
  host: string
  subjects: SubjectsFile
  keys: KeysPort
  files: PublishedFilesPort
  cache: CachePort
  keyRecord: KeyRecordPort
  /** The `ttl` written in new logs; `DEFAULT_TTL_SECONDS` if absent. */
  ttl?: number
  /**
   * The key lifecycle's settings. Each one left out takes its default:
   * rotation every `DEFAULT_ROTATION_DAYS`, old public keys kept for ever,
   * the alias moved `ttl` seconds after a new key is published, and an old
   * private key deleted `DEFAULT_DELETION_DELAY_SECONDS` after it is retired.
   */
  lifecycle?: Partial<LifecyclePolicy>
}

/**
 * What a run did to a subject that already had a DID, in the order done:
 * - `retired`: its signing keys were retired with the subject;
 * - `compromise-marked`: a key under `compromised` was marked so;
 * - `key-created`: a new signing or update key was made, pending;
 * - `log-updated`: a log entry was published;
 * - `alias-moved`: the signing alias moved to the pending key;
 * - `alias-repaired`: the signing alias was missing or pointed elsewhere,
 *   and now points at the current key again;
 * - `deletion-scheduled`: retired private keys were scheduled for deletion.
 */
export type LifecycleStep =
  | 'retired'
  | 'compromise-marked'
  | 'key-created'
  | 'log-updated'
  | 'alias-moved'
  | 'alias-repaired'
  | 'deletion-scheduled'

/**
 * What a run did for one subject:
 * - `minted`: a new DID, minted from start to finish;
 * - `resumed`: a mint an earlier run left unfinished, finished;
 * - `republished`: the DID exists, and its log or `did.json` was missing or
 *   wrong at the read path and has been written again;
 * - `updated`: the DID exists and its keys moved on; `steps` says how;
 * - `unchanged`: the DID exists, its files are as they should be, and
 *   nothing was due;
 * - `not-minted`: a retired subject with no DID yet, which gets none.
 */
export type SubjectAction =
  'minted' | 'resumed' | 'republished' | 'updated' | 'unchanged' | 'not-minted'

export interface SubjectOutcome {
  name: string
  action: SubjectAction
  /** The did:webvh DID, once there is one. */
  did?: string
  /** The did:web twin, once there is a did:webvh DID. */
  didWeb?: string
  /** For `updated`: what was done. */
  steps?: LifecycleStep[]
}

export interface ReconcileResult {
  subjects: SubjectOutcome[]
}

/** One or more subjects failed; the others were reconciled. */
export class ReconcileError extends Error {
  readonly name = 'ReconcileError'

  constructor(
    readonly failures: { name: string; error: unknown }[],
    readonly result: ReconcileResult
  ) {
    super(
      `reconcile failed for ${failures.length} subject(s):\n${failures
        .map(({ name, error }) => `  - ${name}: ${messageOf(error)}`)
        .join('\n')}`
    )
  }
}

/**
 * Brings the published logs and the key record to what the subjects file
 * and the lifecycle rules (`lifecycle.ts`) want:
 *
 * - every subject with no key-record entry gets an update key, a first
 *   signing key, a did:webvh log and the did:web document derived from it;
 * - for every subject with a DID, the log and `did.json` at the read path
 *   are checked on each run, and written again if missing or wrong;
 * - its keys move on: scheduled rotation, `compromised` and `retired` from
 *   the subjects file, deletion of old private keys and removal of old
 *   public keys by retention;
 * - its signing alias is checked on each run, and pointed at the current
 *   key again if it was deleted or moved.
 *
 * A subject missing from the file is never touched. A recorded DID on a
 * host other than the configured one fails its subject, loudly.
 *
 * Every step is idempotent and resumable. Once the DID is known, both new
 * keys are tagged with it, then the key record is written, marked
 * `minting`, before anything is published; a run that dies after that is
 * finished by the next, which never tags those keys again (in AWS, the
 * writer may tag a key with its DID only once). A run that dies before the
 * record is written leaves its keys unused, and the next run mints with new
 * ones. Later steps work the same way: a new key is tagged, then recorded
 * `pending`, before any log names it; each step after that reads what the
 * log and record already show, and the record is written after each step it
 * depends on, so a run that dies anywhere is finished by the next. A key
 * made but never recorded is left unused, as in minting.
 */
export class Reconciler {
  readonly #options: ReconcilerOptions
  readonly #ttl: number
  readonly #policy: LifecyclePolicy

  constructor(options: ReconcilerOptions) {
    assertHost(options.host)
    this.#options = options
    this.#ttl = options.ttl ?? DEFAULT_TTL_SECONDS
    this.#policy = lifecyclePolicy(options.lifecycle ?? {}, this.#ttl)
  }

  async reconcile({ now }: { now: Date }): Promise<ReconcileResult> {
    const bySubject = new Map<string, Versioned<KeyRecordEntry>[]>()
    for (const entry of await this.#options.keyRecord.list()) {
      const list = bySubject.get(entry.value.subject) ?? []
      list.push(entry)
      bySubject.set(entry.value.subject, list)
    }

    const result: ReconcileResult = { subjects: [] }
    const failures: { name: string; error: unknown }[] = []
    for (const subject of this.#options.subjects.subjects) {
      try {
        result.subjects.push(
          await this.#reconcileSubject(
            subject,
            bySubject.get(subject.name) ?? [],
            now
          )
        )
      } catch (error) {
        failures.push({ name: subject.name, error })
      }
    }
    if (failures.length > 0) throw new ReconcileError(failures, result)
    return result
  }

  async #reconcileSubject(
    subject: Subject,
    records: Versioned<KeyRecordEntry>[],
    now: Date
  ): Promise<SubjectOutcome> {
    const location = hostedLocation(this.#options.host, subject.name)
    if (records.length > 1) {
      throw new Error(
        `the key record holds ${records.length} DIDs for this subject: ${records
          .map((r) => r.value.did)
          .join(', ')}`
      )
    }
    const record = records[0]
    if (record === undefined) {
      // A retired subject keeps its name forever, but one never minted
      // has nothing to retire.
      if (subject.retired) return { name: subject.name, action: 'not-minted' }
      const did = await this.#mint(subject, location, now)
      return this.#outcome(subject, location, 'minted', did)
    }
    const entry = record.value
    assertOnHost(entry.did, location, this.#options.host)
    if (entry.minting !== undefined) {
      await this.#finishMint(record, location, undefined)
      return this.#outcome(subject, location, 'resumed', entry.did)
    }
    const { steps, written } = await new SubjectRun(
      this.#runContext(),
      subject,
      record,
      location,
      now
    ).run()
    const action: SubjectAction =
      steps.length > 0
        ? 'updated'
        : written.length > 0
          ? 'republished'
          : 'unchanged'
    return {
      ...this.#outcome(subject, location, action, entry.did),
      ...(steps.length > 0 ? { steps } : {})
    }
  }

  /** The ports and settings a `SubjectRun` works with. */
  #runContext(): RunContext {
    return {
      ...this.#options,
      policy: this.#policy,
      publishedLog: (location, did) => this.#publishedLog(location, did),
      rebuildGenesis: (entry) => this.#rebuildGenesis(entry),
      put: (path, body, contentType) => this.#put(path, body, contentType)
    }
  }

  async #mint(
    subject: Subject,
    location: HostedLocation,
    now: Date
  ): Promise<string> {
    const { keys, keyRecord } = this.#options
    const update = await keys.createKey({ role: 'update' })
    const signing = await keys.createKey({
      role: 'signing',
      signerTag: subject.signerTag
    })
    const created = isoSeconds(now)
    const genesis = await this.#genesis(
      subject.name,
      update.ref,
      update.publicKey,
      signing.publicKey,
      created
    )
    const entry: KeyRecordEntry = {
      did: genesis.did,
      subject: subject.name,
      keys: [
        {
          ref: update.ref,
          role: 'update',
          status: 'current',
          publicKeyMultibase: ed25519Multikey(update.publicKey)
        },
        {
          ref: signing.ref,
          role: 'signing',
          verificationMethodId: genesis.verificationMethodId,
          status: 'current',
          publicKeyMultibase: ed25519Multikey(signing.publicKey)
        }
      ],
      created,
      minting: true
    }
    // Tagged here, once, before the record exists: a resumed mint finds the
    // keys already tagged and never tags them again.
    await keys.tagKey(update.ref, genesis.did)
    await keys.tagKey(signing.ref, genesis.did)
    const version = await keyRecord.put(entry, null)
    await this.#finishMint({ value: entry, version }, location, genesis)
    return genesis.did
  }

  /**
   * Publish a minted DID and finish its record: put the log and `did.json`,
   * invalidate both, point the signing alias at the key and clear `minting`.
   * Its keys were tagged before the record was written, so nothing here
   * tags them. Each step may already have been done by a run that died;
   * doing it again changes nothing. Both paths are invalidated even when
   * nothing was written, since the run that wrote them may have died before
   * invalidating.
   */
  async #finishMint(
    record: Versioned<KeyRecordEntry>,
    location: HostedLocation,
    built: Genesis | undefined
  ): Promise<void> {
    const { keys, cache, keyRecord } = this.#options
    const entry = record.value
    const signing = currentKey(entry, 'signing')

    await this.#publish(entry, location, built)
    await cache.invalidate([location.logPath, location.documentPath])
    await keys.moveAlias(entry.subject, signing.ref)

    const { minting: _done, ...finished } = entry
    await keyRecord.put(finished, record.version)
  }

  /**
   * Make the read path hold the DID's log and the `did.json` derived from
   * it. A log that is missing, or is not a valid did:webvh log, is written
   * again from the record (its first entry, built again with the same DID);
   * a valid log of this DID is kept as it is, since the log is the source of
   * truth. `did.json` is written whenever it differs from the derivation.
   * Returns the paths written.
   */
  async #publish(
    entry: KeyRecordEntry,
    location: HostedLocation,
    built: Genesis | undefined
  ): Promise<string[]> {
    const written: string[] = []
    let log = await this.#publishedLog(location, entry.did)
    if (log === undefined) {
      log = (built ?? (await this.#rebuildGenesis(entry))).log
      if (
        await this.#put(location.logPath, serializeLog(log), LOG_CONTENT_TYPE)
      ) {
        written.push(location.logPath)
      }
    }
    if (
      await this.#put(
        location.documentPath,
        serializeDocument(await deriveDidWebDocument(log)),
        DOCUMENT_CONTENT_TYPE
      )
    ) {
      written.push(location.documentPath)
    }
    return written
  }

  /**
   * The DID's first log entry, built again from the record: its keys and
   * `created` time. Only a record that holds nothing beyond the first entry
   * (one update key and one signing key, both current) can be rebuilt this
   * way; anything more would publish an older state of the DID.
   */
  async #rebuildGenesis(entry: KeyRecordEntry): Promise<Genesis> {
    const { keys } = this.#options
    if (entry.created === undefined) {
      throw new Error(
        `${entry.did} has no published log, and its key record has no created time to build it again from`
      )
    }
    const update = entry.keys.find((key) => key.role === 'update')
    const signing = entry.keys.find((key) => key.role === 'signing')
    if (
      entry.keys.length !== 2 ||
      update === undefined ||
      signing === undefined ||
      update.status !== 'current' ||
      signing.removed !== undefined
    ) {
      throw new Error(
        `${entry.did} has no published log, and its key record holds more than its first entry's keys, so it cannot be built again from the record`
      )
    }
    // A retired subject's signing key may be deleted already, so its public
    // key comes from the record where the record has it.
    const signingMultikey = recordedMultikey(signing)
    const genesis = await this.#genesis(
      entry.subject,
      update.ref,
      await keys.getPublicKey(update.ref),
      signingMultikey !== undefined
        ? ed25519PublicKey(signingMultikey)
        : await keys.getPublicKey(signing.ref),
      entry.created
    )
    if (genesis.did !== entry.did) {
      throw new Error(
        `rebuilt first entry names ${genesis.did}, not ${entry.did}`
      )
    }
    return genesis
  }

  async #genesis(
    name: string,
    updateRef: string,
    updatePublicKey: Uint8Array,
    signingPublicKey: Uint8Array,
    versionTime: string
  ): Promise<Genesis> {
    const { keys } = this.#options
    return createGenesis({
      host: this.#options.host,
      name,
      updateKey: {
        publicKey: updatePublicKey,
        sign: (message) => keys.sign(updateRef, message)
      },
      signingPublicKey,
      versionTime: new Date(versionTime),
      ttl: this.#ttl
    })
  }

  /**
   * The valid log published for `did`, or `undefined` if the path holds no
   * file, or nothing that resolves as a did:webvh log. A valid log of any
   * other DID is an error: the path is taken.
   */
  async #publishedLog(
    location: HostedLocation,
    did: string
  ): Promise<DIDLog | undefined> {
    const published = await this.#options.files.get(location.logPath)
    if (published === undefined) return undefined
    let log: DIDLog
    let resolvedDid: string
    try {
      log = parseLog(published.value)
      resolvedDid = (await resolveLog(log)).did
    } catch {
      return undefined
    }
    if (resolvedDid !== did) {
      throw new Error(
        `${location.logPath} already holds the log of ${resolvedDid}, not ${did}`
      )
    }
    return log
  }

  /** Put `body` at `path` unless it is already there; true if written. */
  async #put(
    path: string,
    body: string,
    contentType: string
  ): Promise<boolean> {
    const { files } = this.#options
    const current = await files.get(path)
    if (current?.value === body) return false
    await files.put(path, body, {
      expectedVersion: current?.version ?? null,
      contentType
    })
    return true
  }

  #outcome(
    subject: Subject,
    location: HostedLocation,
    action: SubjectAction,
    did: string | undefined
  ): SubjectOutcome {
    return {
      name: subject.name,
      action,
      ...(did !== undefined ? { did, didWeb: location.didWeb } : {})
    }
  }
}

/**
 * Throw unless `did` is this subject's did:webvh DID on the configured host,
 * `did:webvh:<SCID>:<host>:u:<name>`. A DID minted under another host is
 * never published under this one, nor paired with this host's did:web.
 */
function assertOnHost(
  did: string,
  location: HostedLocation,
  host: string
): void {
  const [prefix = '', suffix = ''] =
    location.didWebvhTemplate.split(SCID_PLACEHOLDER)
  const scid =
    did.startsWith(prefix) && did.endsWith(suffix)
      ? did.slice(prefix.length, did.length - suffix.length)
      : ''
  if (scid === '' || scid.includes(':')) {
    throw new Error(
      `the key record's DID ${did} is not this subject's on host ${host}; has the host changed?`
    )
  }
}

function currentKey(
  entry: KeyRecordEntry,
  role: KeyRecordKey['role']
): KeyRecordKey {
  const found = entry.keys.filter(
    (key) => key.role === role && key.status === 'current'
  )
  if (found.length !== 1) {
    throw new Error(
      `${entry.did} has ${found.length} current ${role} keys in the key record, not 1`
    )
  }
  return found[0]!
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** What `SubjectRun` borrows from its `Reconciler`. */
interface RunContext extends ReconcilerOptions {
  policy: LifecyclePolicy
  publishedLog(
    location: HostedLocation,
    did: string
  ): Promise<DIDLog | undefined>
  rebuildGenesis(entry: KeyRecordEntry): Promise<Genesis>
  put(path: string, body: string, contentType: string): Promise<boolean>
}

/**
 * One run's work on one subject that already has a DID, in the order the
 * steps must happen:
 *
 * 1. the log at the read path, written again from the record if lost;
 * 2. what the subjects file and the rules ask of the record: retire the
 *    subject, mark compromised keys, make a pending replacement key (made
 *    and tagged before it is recorded, so a key is never recorded untagged);
 * 3. the log brought to what the record wants, in at most one new entry:
 *    pending keys added, compromised keys and keys past retention removed,
 *    a pending update key named; then `did.json`;
 * 4. the record brought to what the log now shows (pending keys published,
 *    removed keys, the new update key current), after invalidating both
 *    paths, so a run that died between publishing and invalidating is
 *    finished by the next;
 * 5. the signing alias moved to the pending key once it is due, or put back
 *    on the current key if it is missing or points elsewhere;
 * 6. retired private keys scheduled for deletion once due.
 *
 * Each step decides from what the log and record already show, so a run
 * that died between any two is finished by the next one, and one that
 * finished leaves nothing for the next to do.
 */
class SubjectRun {
  readonly #context: RunContext
  readonly #subject: Subject
  readonly #location: HostedLocation
  readonly #now: Date
  readonly #time: string
  #record: Versioned<KeyRecordEntry>
  readonly steps: LifecycleStep[] = []
  readonly written: string[] = []

  constructor(
    context: RunContext,
    subject: Subject,
    record: Versioned<KeyRecordEntry>,
    location: HostedLocation,
    now: Date
  ) {
    this.#context = context
    this.#subject = subject
    this.#record = record
    this.#location = location
    this.#now = now
    this.#time = now.toISOString()
  }

  get #entry(): KeyRecordEntry {
    return this.#record.value
  }

  async run(): Promise<{ steps: LifecycleStep[]; written: string[] }> {
    let log = await this.#log()
    await this.#decide(await resolveLog(log))
    log = await this.#converge(log)
    await this.#note(log)
    await this.#alias()
    await this.#deletions()
    return { steps: this.steps, written: this.written }
  }

  async #save(entry: KeyRecordEntry): Promise<void> {
    const version = await this.#context.keyRecord.put(
      entry,
      this.#record.version
    )
    this.#record = { value: entry, version }
  }

  #step(step: LifecycleStep): void {
    if (!this.steps.includes(step)) this.steps.push(step)
  }

  /** Step 1: the published log, or the first entry built again and written. */
  async #log(): Promise<DIDLog> {
    const { logPath } = this.#location
    const published = await this.#context.publishedLog(
      this.#location,
      this.#entry.did
    )
    if (published !== undefined) return published
    const { log } = await this.#context.rebuildGenesis(this.#entry)
    if (await this.#context.put(logPath, serializeLog(log), LOG_CONTENT_TYPE)) {
      this.written.push(logPath)
    }
    return log
  }

  /** Step 2: retirement, compromise marks and replacement keys, recorded. */
  async #decide(resolved: ResolvedLog): Promise<void> {
    const subject = this.#subject
    const entry: KeyRecordEntry = structuredClone(this.#entry)
    const time = this.#time
    let changed = false

    // A pending update key the log already trusts (a run died before
    // recording it) is the one that signs next: make it current before any
    // compromise mark is read, so a mark on it replaces it by an entry it
    // signs, rather than deleting the only key the log accepts. As in step 4,
    // the run that published that log may have died before invalidating.
    const trusted = livePending(entry, 'update')
    const trustedKey =
      trusted === undefined ? undefined : recordedMultikey(trusted)
    if (
      trusted !== undefined &&
      trustedKey !== undefined &&
      resolved.updateKeys.includes(trustedKey)
    ) {
      promoteUpdateKey(entry, trusted, time)
      await this.#context.cache.invalidate([
        this.#location.logPath,
        this.#location.documentPath
      ])
      changed = true
    }

    if (subject.retired && entry.retired === undefined) {
      for (const key of entry.keys) {
        if (key.role === 'signing' && key.status !== 'retired') {
          key.status = 'retired'
          key.retired = time
        }
      }
      entry.retired = time
      changed = true
      this.#step('retired')
    }

    for (const mark of subject.compromised ?? []) {
      const key = await this.#keyMarked(entry, mark)
      if (key.compromised !== undefined) continue
      key.compromised = time
      if (key.status === 'pending') {
        key.status = 'retired'
        key.retired = time
      }
      changed = true
      this.#step('compromise-marked')
    }

    const currentSigning = onlyKey(entry, 'signing', 'current')
    const replaceSigning =
      entry.retired === undefined &&
      livePending(entry, 'signing') === undefined &&
      (currentSigning?.compromised !== undefined ||
        isDue(rotationDueAt(subject, entry, this.#context.policy), this.#now))
    if (replaceSigning) {
      entry.keys.push(await this.#newKey('signing'))
      changed = true
    }
    const currentUpdate = onlyKey(entry, 'update', 'current')
    if (
      currentUpdate?.compromised !== undefined &&
      livePending(entry, 'update') === undefined
    ) {
      entry.keys.push(await this.#newKey('update'))
      changed = true
    }

    if (changed) await this.#save(entry)
  }

  /**
   * The record's key that `mark` names. A key the record does not hold
   * fails the subject, so a mistyped mark is never silently ignored.
   */
  async #keyMarked(entry: KeyRecordEntry, mark: string): Promise<KeyRecordKey> {
    const hash = mark.indexOf('#')
    if (hash !== -1) {
      const did = mark.slice(0, hash)
      if (did !== entry.did && did !== this.#location.didWeb) {
        throw new Error(
          `compromised names ${mark}, which is not a key of ${entry.did}`
        )
      }
    }
    const multikey = markedMultikey(mark)
    for (const key of entry.keys) {
      if ((await this.#multikey(key)) === multikey) {
        key.publicKeyMultibase ??= multikey
        return key
      }
    }
    throw new Error(
      `compromised names ${mark}, which is not a key of ${entry.did}`
    )
  }

  /**
   * A key's Multikey: from the record, or else (an update key recorded
   * before the record held public keys) from the keys port. A key whose
   * private key is deleted may no longer be readable; it has none.
   */
  async #multikey(key: KeyRecordKey): Promise<string | undefined> {
    const recorded = recordedMultikey(key)
    if (recorded !== undefined || key.deletionScheduled !== undefined) {
      return recorded
    }
    return ed25519Multikey(await this.#context.keys.getPublicKey(key.ref))
  }

  /** A new key, tagged with the DID, ready to be recorded `pending`. */
  async #newKey(role: KeyRecordKey['role']): Promise<KeyRecordKey> {
    const { keys } = this.#context
    const did = this.#entry.did
    const created = await keys.createKey({
      role,
      ...(role === 'signing' ? { signerTag: this.#subject.signerTag } : {})
    })
    await keys.tagKey(created.ref, did)
    const multikey = ed25519Multikey(created.publicKey)
    this.#step('key-created')
    return {
      ref: created.ref,
      role,
      ...(role === 'signing'
        ? { verificationMethodId: `${did}#${multikey}` }
        : {}),
      status: 'pending',
      publicKeyMultibase: multikey
    }
  }

  /**
   * Step 3: the log as the record wants it, in at most one new entry, and
   * `did.json` derived from it. Keys the log lists that the record does not
   * hold are left alone.
   */
  async #converge(log: DIDLog): Promise<DIDLog> {
    const { logPath, documentPath } = this.#location
    const entry = this.#entry
    const resolved = await resolveLog(log)
    const listed = (resolved.doc.verificationMethod ?? []).map(
      (method) => method.publicKeyMultibase
    )
    const byMultikey = new Map<string, KeyRecordKey>()
    for (const key of entry.keys) {
      const multikey = recordedMultikey(key)
      if (multikey !== undefined) byMultikey.set(multikey, key)
    }

    const keep = listed.filter((multikey) => {
      const key = multikey === undefined ? undefined : byMultikey.get(multikey)
      return key === undefined || !this.#leaves(key)
    })
    const add = entry.keys
      .filter(
        (key) =>
          key.role === 'signing' &&
          (key.status === 'pending' || key.status === 'current') &&
          key.compromised === undefined
      )
      .map((key) => recordedMultikey(key))
      .filter(
        (multikey): multikey is string =>
          multikey !== undefined && !listed.includes(multikey)
      )
    const pendingUpdate = livePending(entry, 'update')
    const nextUpdateKey =
      pendingUpdate === undefined ? undefined : recordedMultikey(pendingUpdate)
    const updateKeysChange =
      nextUpdateKey !== undefined &&
      !(
        resolved.updateKeys.length === 1 &&
        resolved.updateKeys[0] === nextUpdateKey
      )

    let next = log
    if (add.length > 0 || keep.length !== listed.length || updateKeysChange) {
      next = await appendEntry({
        log,
        doc: withSigningKeys(resolved.doc, entry.did, keep, add),
        updateKey: await this.#activeUpdateKey(resolved.updateKeys),
        ...(updateKeysChange ? { updateKeys: [nextUpdateKey] } : {}),
        versionTime: this.#now
      })
      await this.#context.files.put(logPath, serializeLog(next), {
        expectedVersion:
          (await this.#context.files.get(logPath))?.version ?? null,
        contentType: LOG_CONTENT_TYPE
      })
      this.written.push(logPath)
      this.#step('log-updated')
    }
    if (
      await this.#context.put(
        documentPath,
        serializeDocument(await deriveDidWebDocument(next)),
        DOCUMENT_CONTENT_TYPE
      )
    ) {
      this.written.push(documentPath)
    }
    return next
  }

  /** True if a listed key is to leave the document. */
  #leaves(key: KeyRecordKey): boolean {
    return (
      key.compromised !== undefined ||
      isDue(
        removalDueAt(this.#subject, this.#entry, key, this.#context.policy),
        this.#now
      )
    )
  }

  /** The recorded update key the log lets sign its next entry. */
  async #activeUpdateKey(updateKeys: readonly string[]) {
    const { keys } = this.#context
    for (const key of this.#entry.keys) {
      if (key.role !== 'update' || key.deletionScheduled !== undefined) continue
      if (updateKeys.includes((await this.#multikey(key)) ?? '')) {
        return {
          publicKey: await keys.getPublicKey(key.ref),
          sign: (message: Uint8Array) => keys.sign(key.ref, message)
        }
      }
    }
    throw new Error(
      `the key record holds no usable update key among the log's updateKeys for ${this.#entry.did}: each is unknown or deleted, so the log cannot be written again`
    )
  }

  /**
   * Step 4: record what the log lists. When the record lags the log, the
   * run that published the log may have died before invalidating, so both
   * paths are invalidated before the record catches up; otherwise only the
   * paths this run wrote are.
   */
  async #note(log: DIDLog): Promise<void> {
    const { logPath, documentPath } = this.#location
    const resolved = await resolveLog(log)
    const listed = new Set(
      (resolved.doc.verificationMethod ?? []).map(
        (method) => method.publicKeyMultibase
      )
    )
    const entry: KeyRecordEntry = structuredClone(this.#entry)
    const time = this.#time
    let changed = false
    for (const key of entry.keys) {
      const multikey = recordedMultikey(key)
      if (multikey === undefined) continue
      if (key.role === 'signing') {
        if (
          key.status === 'pending' &&
          key.compromised === undefined &&
          key.published === undefined &&
          listed.has(multikey)
        ) {
          key.published = time
          changed = true
        }
        if (
          key.removed === undefined &&
          !listed.has(multikey) &&
          (key.compromised !== undefined || key.status === 'retired')
        ) {
          key.removed = time
          changed = true
        }
      } else if (
        key.status === 'pending' &&
        key.compromised === undefined &&
        resolved.updateKeys.includes(multikey)
      ) {
        promoteUpdateKey(entry, key, time)
        changed = true
      }
    }
    const paths = changed ? [logPath, documentPath] : this.written
    if (paths.length > 0) await this.#context.cache.invalidate(paths)
    if (changed) await this.#save(entry)
  }

  /**
   * Step 5: the signing alias. It moves to the pending key once that is due,
   * which retires the key it pointed at; otherwise it must point at the
   * current key, and is put back if it was deleted or moved. A retired
   * subject's alias is left alone.
   */
  async #alias(): Promise<void> {
    const { keys, policy } = this.#context
    const entry = this.#entry
    if (entry.retired !== undefined) return
    const pending = livePending(entry, 'signing')
    if (pending !== undefined && isDue(aliasDueAt(entry, policy), this.#now)) {
      await keys.moveAlias(entry.subject, pending.ref)
      const next: KeyRecordEntry = structuredClone(entry)
      for (const key of next.keys) {
        if (key.role !== 'signing') continue
        if (key.status === 'current') {
          key.status = 'retired'
          key.retired = this.#time
        } else if (key.ref === pending.ref) {
          key.status = 'current'
          key.activated = this.#time
        }
      }
      await this.#save(next)
      this.#step('alias-moved')
      return
    }
    const current = onlyKey(entry, 'signing', 'current')
    if (current === undefined) return
    if ((await keys.resolveAlias(entry.subject)) !== current.ref) {
      await keys.moveAlias(entry.subject, current.ref)
      this.#step('alias-repaired')
    }
  }

  /** Step 6: retired private keys whose deletion is due. */
  async #deletions(): Promise<void> {
    const { keys, policy } = this.#context
    const entry: KeyRecordEntry = structuredClone(this.#entry)
    let changed = false
    for (const key of entry.keys) {
      if (!isDue(deletionDueAt(entry, key, policy), this.#now)) continue
      await keys.scheduleDeletion(key.ref)
      key.deletionScheduled = this.#time
      changed = true
    }
    if (changed) {
      await this.#save(entry)
      this.#step('deletion-scheduled')
    }
  }
}

/**
 * Make `key`, a pending update key the log now names in `updateKeys`, the
 * current one; the update key it replaces is retired.
 */
function promoteUpdateKey(
  entry: KeyRecordEntry,
  key: KeyRecordKey,
  time: string
): void {
  const old = onlyKey(entry, 'update', 'current')
  if (old !== undefined) {
    old.status = 'retired'
    old.retired = time
  }
  key.status = 'current'
  key.published = time
  key.activated = time
}

/**
 * `doc` with its verification methods (and their places in every
 * relationship) cut to the `keep` Multikeys, and `add` appended as
 * `assertionMethod` Multikeys named `<did>#<multikey>`.
 */
function withSigningKeys(
  doc: DIDDoc,
  did: string,
  keep: readonly (string | undefined)[],
  add: readonly string[]
): DIDDoc {
  const next = structuredClone(doc)
  const kept = (doc.verificationMethod ?? []).filter((method) =>
    keep.includes(method.publicKeyMultibase)
  )
  const added = add.map((multikey) => ({
    id: `${did}#${multikey}`,
    type: 'Multikey',
    controller: did,
    publicKeyMultibase: multikey
  })) satisfies VerificationMethod[]
  const ids = new Set([...kept, ...added].map((method) => method.id))
  next.verificationMethod = [...kept, ...added]
  for (const relationship of [
    'authentication',
    'assertionMethod',
    'keyAgreement',
    'capabilityInvocation',
    'capabilityDelegation'
  ] as const) {
    const listed = doc[relationship]
    if (listed === undefined) continue
    next[relationship] = listed.filter(
      (id) => typeof id !== 'string' || ids.has(id)
    )
  }
  next.assertionMethod = [
    ...(next.assertionMethod ?? []),
    ...added.map((method) => method.id)
  ]
  return next
}
