/**
 * The core's four ports. Each has an AWS adapter (KMS, S3, CloudFront,
 * DynamoDB) and a local one (a key directory, an output directory, a no-op,
 * a JSON file or memory), and each port has one shared test suite that every
 * adapter passes. Nothing under src/core/ imports AWS.
 */

/** A value read together with the opaque version token a later write names. */
export interface Versioned<T> {
  value: T
  /** Opaque to the core; compare only for equality. */
  version: string
}

// ---------------------------------------------------------------------------
// Keys

/** What a managed key is for: signing log entries, or signing credentials. */
export type KeyRole = 'update' | 'signing'

export interface CreateKeyRequest {
  role: KeyRole
  /**
   * The DID the key belongs to. Adapters tag the key with it (`dcc:did`)
   * and with its role (`dcc:role`); tags and policies name the DID, never
   * the hosted name.
   */
  did: string
}

export interface CreatedKey {
  /** The adapter's reference to the key: a KMS key ARN, or a local key id. */
  ref: string
  /** The raw 32-byte Ed25519 public key. */
  publicKey: Uint8Array
}

export interface KeysPort {
  /** Create an Ed25519 update or signing key, tagged with its role and DID. */
  createKey(request: CreateKeyRequest): Promise<CreatedKey>
  /** The raw 32-byte Ed25519 public key of `ref`. */
  getPublicKey(ref: string): Promise<Uint8Array>
  /**
   * Sign a 64-byte message (the two hashes a Data Integrity proof signs)
   * with `ref`, returning the 64-byte Ed25519 signature.
   */
  sign(ref: string, message: Uint8Array): Promise<Uint8Array>
  /** Point `alias` at `ref`, creating the alias if it does not exist. */
  moveAlias(alias: string, ref: string): Promise<void>
  /** Schedule `ref`'s private key for deletion. */
  scheduleDeletion(ref: string): Promise<void>
}

// ---------------------------------------------------------------------------
// Published files

export interface PutFileOptions {
  /**
   * The version the caller last read, or `null` when the file must not
   * exist yet. A mismatch throws `VersionConflictError` and writes nothing.
   */
  expectedVersion: string | null
  /** Served media type, such as `text/jsonl` for `did.jsonl`. */
  contentType: string
}

/**
 * The files the read path serves, such as `u/qa/did.jsonl` and
 * `u/qa/did.json`. Paths are in the form `assertPublishedPath` accepts.
 */
export interface PublishedFilesPort {
  /** The file's UTF-8 text and version, or `undefined` if absent. */
  get(path: string): Promise<Versioned<string> | undefined>
  /** Write the file if its version matches; returns the new version. */
  put(path: string, body: string, options: PutFileOptions): Promise<string>
  /** Every path that starts with `prefix` (all paths by default), sorted. */
  list(prefix?: string): Promise<string[]>
}

// ---------------------------------------------------------------------------
// Cache

export interface CachePort {
  /** Make the read path serve the current content of these published paths. */
  invalidate(paths: readonly string[]): Promise<void>
}

// ---------------------------------------------------------------------------
// Key record

export type KeyStatus = 'current' | 'retired'

/** One managed key of a DID: the private facts the published log does not hold. */
export interface KeyRecordKey {
  /** The adapter's reference to the key: a KMS key ARN, or a local key id. */
  ref: string
  role: KeyRole
  /** Signing keys: the verification-method id in the DID document. */
  verificationMethodId?: string
  status: KeyStatus
}

/**
 * The private key record of one DID, keyed by the DID. An entry may hold no
 * update key and have no published log (a DID hosted elsewhere, for
 * instance); the core must not assume either exists.
 */
export interface KeyRecordEntry {
  did: string
  /**
   * The subjects-file name the DID was made for. A name is never reused, so
   * the record is how the core tells a retired subject from a new one.
   */
  subject: string
  keys: KeyRecordKey[]
}

export interface KeyRecordPort {
  get(did: string): Promise<Versioned<KeyRecordEntry> | undefined>
  /**
   * Write the entry if its stored version is `expectedVersion` (`null`: no
   * entry for this DID yet). A mismatch throws `VersionConflictError` and
   * writes nothing. Returns the new version.
   */
  put(entry: KeyRecordEntry, expectedVersion: string | null): Promise<string>
  /** Every entry, sorted by DID. */
  list(): Promise<Versioned<KeyRecordEntry>[]>
}
