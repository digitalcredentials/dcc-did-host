import type { DIDLog } from '@interop/did-method-webvh'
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
/** Media type of a published `did.json` (the did:web specification's). */
export const DOCUMENT_CONTENT_TYPE = 'application/json'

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
 * - `unchanged`: the DID exists and nothing was due;
 * - `not-minted`: a retired subject with no DID yet, which gets none.
 */
export type SubjectAction = 'minted' | 'resumed' | 'unchanged' | 'not-minted'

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
 * wants. Today that is minting: every subject with no key-record entry gets
 * an update key, a first signing key, a did:webvh log and the did:web
 * document derived from it. A subject missing from the file is never
 * touched.
 *
 * Every step is idempotent and resumable. The key record is written as soon
 * as the DID is known, marked `minting`, before anything is published; a run
 * that dies after that is finished by the next. (A run that dies between
 * creating keys and writing the record leaves those keys unused, and the
 * next run mints with new ones.)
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
    if (record.value.minting !== undefined) {
      await this.#finishMint(record, location, undefined)
      return this.#outcome(subject, location, 'resumed', record.value.did)
    }
    return this.#outcome(subject, location, 'unchanged', record.value.did)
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
    const versionTime = isoSeconds(now)
    const genesis = await this.#genesis(
      subject.name,
      update.ref,
      update.publicKey,
      signing.publicKey,
      versionTime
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
      minting: { versionTime }
    }
    const version = await keyRecord.put(entry, null)
    await this.#finishMint({ value: entry, version }, location, genesis)
    return genesis.did
  }

  /**
   * Publish a minted DID and finish its record: tag its keys, put the log
   * and `did.json`, invalidate both, point the signing alias at the key and
   * clear `minting`. Each step may already have been done by a run that
   * died; doing it again changes nothing.
   */
  async #finishMint(
    record: Versioned<KeyRecordEntry>,
    location: HostedLocation,
    built: Genesis | undefined
  ): Promise<void> {
    const { keys, cache, keyRecord } = this.#options
    const entry = record.value
    const minting = entry.minting
    if (minting === undefined) throw new Error('not minting')
    const update = currentKey(entry, 'update')
    const signing = currentKey(entry, 'signing')

    await keys.tagKey(update.ref, entry.did)
    await keys.tagKey(signing.ref, entry.did)

    let log = await this.#publishedLog(location, entry.did)
    if (log === undefined) {
      const genesis =
        built ??
        (await this.#genesis(
          entry.subject,
          update.ref,
          await keys.getPublicKey(update.ref),
          await keys.getPublicKey(signing.ref),
          minting.versionTime
        ))
      if (genesis.did !== entry.did) {
        throw new Error(
          `rebuilt first entry names ${genesis.did}, not ${entry.did}; has the host changed?`
        )
      }
      log = genesis.log
      await this.#put(location.logPath, serializeLog(log), LOG_CONTENT_TYPE)
    }
    await this.#put(
      location.documentPath,
      serializeDocument(await deriveDidWebDocument(log)),
      DOCUMENT_CONTENT_TYPE
    )
    await cache.invalidate([location.logPath, location.documentPath])
    await keys.moveAlias(entry.subject, signing.ref)

    const { minting: _done, ...finished } = entry
    await keyRecord.put(finished, record.version)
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
   * The log already published for `did`, or `undefined` if none is. A log
   * at the path for any other DID is an error: the path is taken.
   */
  async #publishedLog(
    location: HostedLocation,
    did: string
  ): Promise<DIDLog | undefined> {
    const published = await this.#options.files.get(location.logPath)
    if (published === undefined) return undefined
    const log = parseLog(published.value)
    const resolved = await resolveLog(log)
    if (resolved.did !== did) {
      throw new Error(
        `${location.logPath} already holds the log of ${resolved.did}, not ${did}`
      )
    }
    return log
  }

  /** Put `body` at `path` unless it is already there. */
  async #put(path: string, body: string, contentType: string): Promise<void> {
    const { files } = this.#options
    const current = await files.get(path)
    if (current?.value === body) return
    await files.put(path, body, {
      expectedVersion: current?.version ?? null,
      contentType
    })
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
