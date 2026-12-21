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
   * Signing keys: the subject's signer tag, which names the signer role
   * that may sign with the key. Adapters tag the key with it.
   */
  signerTag?: string
}

export interface CreatedKey {
  /** The adapter's reference to the key: a KMS key ARN, or a local key id. */
  ref: string
  /** The raw 32-byte Ed25519 public key. */
  publicKey: Uint8Array
}

/**
 * Managed Ed25519 keys. A did:webvh DID is known only once its update and
 * first signing key exist (its SCID hashes their public keys), so a key is
 * created first, tagged with its role (`dcc:role`) and any signer tag, and
 * named with its DID (`dcc:did`) by `tagKey`, once, when the DID is known. Tags
 * and policies name the DID, never the hosted name.
 *
 * An alias is one lowercase segment (`^[a-z0-9][a-z0-9-]*$`, the subject's
 * name); each adapter maps it into its own namespace, such as
 * `alias/dcc-did-host/<env>/<alias>` in KMS. Signers find a DID's current
 * signing key through it.
 */
export interface KeysPort {
  /** Create an Ed25519 update or signing key, tagged with its role. */
  createKey(request: CreateKeyRequest): Promise<CreatedKey>
  /**
   * Tag `ref` with the DID it belongs to. A key is tagged once: callers never
   * tag a key that already has a DID, and an adapter may refuse a second tag
   * (the writer's IAM policy does in AWS; the local adapter does too).
   */
  tagKey(ref: string, did: string): Promise<void>
  /** The raw 32-byte Ed25519 public key of `ref`. */
  getPublicKey(ref: string): Promise<Uint8Array>
  /**
   * Sign a 64-byte message (the two hashes a Data Integrity proof signs)
   * with `ref`, returning the 64-byte Ed25519 signature.
   */
  sign(ref: string, message: Uint8Array): Promise<Uint8Array>
  /** Point `alias` at `ref`, creating the alias if it does not exist. */
  moveAlias(alias: string, ref: string): Promise<void>
  /** The key `alias` points at, or `undefined` if there is no such alias. */
  resolveAlias(alias: string): Promise<string | undefined>
  /**
   * Schedule `ref`'s private key for deletion. From then on it no longer
   * signs. Scheduling it again changes nothing.
   */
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

/**
 * Where a key is in its life:
 * - `pending`: made to replace the current key of its role, and listed (or
 *   about to be listed) in the log, but not in use yet;
 * - `current`: the key in use: the one a signing alias points at, or the
 *   update key that signs log entries;
 * - `retired`: no longer in use. Its private key is deleted once
 *   `deletionScheduled` is set; its public key may stay listed.
 */
export type KeyStatus = 'pending' | 'current' | 'retired'

/**
 * One managed key of a DID: the private facts the published log does not
 * hold. Times are ISO 8601. Keys recorded before key rotation existed carry
 * only `ref`, `role`, `status` and a signing key's `verificationMethodId`;
 * every time field is optional for them.
 */
export interface KeyRecordKey {
  /** The adapter's reference to the key: a KMS key ARN, or a local key id. */
  ref: string
  role: KeyRole
  /** Signing keys: the verification-method id in the DID document. */
  verificationMethodId?: string
  status: KeyStatus
  /** The public key as a Multikey (`z6Mk…`), as the log lists it. */
  publicKeyMultibase?: string
  /** When a published log first listed the key. */
  published?: string
  /** When the key became `current`. */
  activated?: string
  /** When the key became `retired`. */
  retired?: string
  /** When its private key was scheduled for deletion; it signs no more. */
  deletionScheduled?: string
  /** Signing keys: when a log entry took the public key out of the document. */
  removed?: string
  /** When the key was found named under the subject's `compromised`. */
  compromised?: string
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
  /**
   * For a DID whose log this service writes: the first log entry's
   * `versionTime`. With the keys, it is all it takes to build that entry
   * again with the same DID, so a mint that died, or a log lost from the
   * read path, can be published again.
   */
  created?: string
  /**
   * Present while the DID is being minted: its keys exist and the DID is
   * known, but the log may not be published yet. `reconcile` finishes the
   * mint and removes it.
   */
  minting?: true
  /**
   * When the subject was retired: its signing keys were retired with it and
   * its log is written no more, except to act on a compromised key.
   */
  retired?: string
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
