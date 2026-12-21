import { SCID_PLACEHOLDER, type DIDLog } from '@interop/did-method-webvh'
import { assertHost, hostedLocation, type HostedLocation } from './dids.js'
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
  createGenesis,
  deriveDidWebDocument,
  isoSeconds,
  parseLog,
  resolveLog,
  serializeDocument,
  serializeLog,
  type Genesis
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
}

/**
 * What a run did for one subject:
 * - `minted`: a new DID, minted from start to finish;
 * - `resumed`: a mint an earlier run left unfinished, finished;
 * - `republished`: the DID exists, and its log or `did.json` was missing or
 *   wrong at the read path and has been written again;
 * - `unchanged`: the DID exists, its files are as they should be, and
 *   nothing was due;
 * - `not-minted`: a retired subject with no DID yet, which gets none.
 */
export type SubjectAction =
  'minted' | 'resumed' | 'republished' | 'unchanged' | 'not-minted'

export interface SubjectOutcome {
  name: string
  action: SubjectAction
  /** The did:webvh DID, once there is one. */
  did?: string
  /** The did:web twin, once there is a did:webvh DID. */
  didWeb?: string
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
 * wants. Today that is minting, and keeping what was minted published:
 *
 * - every subject with no key-record entry gets an update key, a first
 *   signing key, a did:webvh log and the did:web document derived from it;
 * - for every subject with a DID, the log and `did.json` at the read path
 *   are checked on each run, and written again if missing or wrong.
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
 * ones.
 */
export class Reconciler {
  readonly #options: ReconcilerOptions
  readonly #ttl: number

  constructor(options: ReconcilerOptions) {
    assertHost(options.host)
    this.#options = options
    this.#ttl = options.ttl ?? DEFAULT_TTL_SECONDS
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
    const written = await this.#publish(entry, location, undefined)
    if (written.length > 0) await this.#options.cache.invalidate(written)
    return this.#outcome(
      subject,
      location,
      written.length > 0 ? 'republished' : 'unchanged',
      entry.did
    )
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
        { ref: update.ref, role: 'update', status: 'current' },
        {
          ref: signing.ref,
          role: 'signing',
          verificationMethodId: genesis.verificationMethodId,
          status: 'current'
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
    const update = currentKey(entry, 'update')
    const signing = currentKey(entry, 'signing')
    if (entry.keys.length !== 2) {
      throw new Error(
        `${entry.did} has no published log, and its key record holds more than its first entry's keys, so it cannot be built again from the record`
      )
    }
    const genesis = await this.#genesis(
      entry.subject,
      update.ref,
      await keys.getPublicKey(update.ref),
      await keys.getPublicKey(signing.ref),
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
