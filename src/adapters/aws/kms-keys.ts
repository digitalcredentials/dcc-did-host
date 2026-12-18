import {
  CreateAliasCommand,
  CreateKeyCommand,
  DescribeKeyCommand,
  GetPublicKeyCommand,
  ScheduleKeyDeletionCommand,
  SignCommand,
  TagResourceCommand,
  UpdateAliasCommand,
  type KMSClient,
  type Tag
} from '@aws-sdk/client-kms'
import { setTimeout as sleep } from 'node:timers/promises'
import { UnknownKeyError } from '../../core/errors.js'
import type {
  CreatedKey,
  CreateKeyRequest,
  KeysPort
} from '../../core/ports.js'
import { SUBJECT_NAME_PATTERN } from '../../core/subjects.js'
import { errorName } from './errors.js'
import { assertSameAccount, keyPolicy, parseRoleArn } from './key-policy.js'

/** The tags every managed key carries; each names a DID, never a host name. */
export const KEY_TAGS = {
  /** `update` or `signing`. */
  role: 'dcc:role',
  /** The DID the key belongs to, set by `tagKey` once the DID is known. */
  did: 'dcc:did',
  /** Signing keys: the subject's signer tag. */
  signer: 'dcc:signer'
} as const

export interface KmsKeysOptions {
  client: KMSClient
  /**
   * Where this environment's aliases live, ending in `/`:
   * `alias/dcc-did-host/<env>/`. A subject's alias is this plus its name.
   */
  aliasPrefix: string
  /**
   * The writer's role (`WRITER_ROLE_ARN`): every key's policy lets it manage
   * the key, and only it signs with update keys.
   */
  writerRoleArn: string
  /**
   * Each signer tag's role (`SIGNER_ROLES`): the one role that signs with
   * the signing keys made for that tag. A signing key whose tag is not here
   * is not made.
   */
  signerRoles: Readonly<Record<string, string>>
  /** Days KMS waits before deleting a key scheduled for deletion (7–30). */
  deletionWindowDays?: number
}

/**
 * KMS is eventually consistent: a key it has just made can be reported as
 * not found for a moment. Calls on a key this instance made within
 * `NEW_KEY_WINDOW_MS` are retried after these waits.
 */
const NEW_KEY_RETRY_DELAYS_MS = [50, 100, 200, 400, 800] as const
const NEW_KEY_WINDOW_MS = 60_000

/** DER SubjectPublicKeyInfo of an Ed25519 key, up to the 32 key bytes. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

/**
 * Ed25519 keys in AWS KMS (`ECC_NIST_EDWARDS25519`, `SIGN_VERIFY`). A key's
 * ref is its key ARN. Signing is pure Ed25519 over the message as given
 * (`ED25519_SHA_512`, `MessageType: RAW`), so KMS returns the same 64-byte
 * signature any Ed25519 library makes. Aliases are `aliasPrefix` + the
 * subject's name. Deletion is `ScheduleKeyDeletion`; a key is never only
 * disabled.
 *
 * Each key is made with its policy (`keyPolicy`): the account administers
 * it and never signs; only the writer signs with an update key; only the
 * signer role mapped to the subject's signer tag signs with a signing key.
 */
export class KmsKeys implements KeysPort {
  readonly #client: KMSClient
  readonly #aliasPrefix: string
  readonly #writerRoleArn: string
  readonly #signerRoles: Readonly<Record<string, string>>
  readonly #deletionWindowDays: number
  /** Keys this instance made, by ref, with when it made them. */
  readonly #made = new Map<string, number>()

  constructor(options: KmsKeysOptions) {
    if (!/^alias\/[A-Za-z0-9/_-]*\/$/.test(options.aliasPrefix)) {
      throw new Error(
        `Invalid KMS alias prefix ${JSON.stringify(options.aliasPrefix)}: expected alias/.../`
      )
    }
    const days = options.deletionWindowDays ?? 30
    if (!Number.isInteger(days) || days < 7 || days > 30) {
      throw new Error(`Invalid KMS deletion window ${days}: expected 7 to 30`)
    }
    parseRoleArn(options.writerRoleArn)
    for (const [tag, arn] of Object.entries(options.signerRoles)) {
      try {
        assertSameAccount(options.writerRoleArn, arn)
      } catch (error) {
        throw new Error(`Signer role for ${JSON.stringify(tag)}`, {
          cause: error
        })
      }
    }
    this.#client = options.client
    this.#aliasPrefix = options.aliasPrefix
    this.#writerRoleArn = options.writerRoleArn
    this.#signerRoles = { ...options.signerRoles }
    this.#deletionWindowDays = days
  }

  async createKey(request: CreateKeyRequest): Promise<CreatedKey> {
    const policy = keyPolicy({
      role: request.role,
      writerRoleArn: this.#writerRoleArn,
      ...(request.role === 'signing'
        ? { signerRoleArn: this.#signerRoleFor(request.signerTag) }
        : {})
    })
    const tags: Tag[] = [{ TagKey: KEY_TAGS.role, TagValue: request.role }]
    if (request.signerTag !== undefined) {
      tags.push({ TagKey: KEY_TAGS.signer, TagValue: request.signerTag })
    }
    const { KeyMetadata } = await this.#client.send(
      new CreateKeyCommand({
        KeySpec: 'ECC_NIST_EDWARDS25519',
        KeyUsage: 'SIGN_VERIFY',
        Origin: 'AWS_KMS',
        Description: `dcc-did-host ${request.role} key`,
        Policy: JSON.stringify(policy),
        Tags: tags
      })
    )
    const ref = KeyMetadata?.Arn
    if (ref === undefined) throw new Error('KMS CreateKey returned no key ARN')
    this.#remember(ref)
    return { ref, publicKey: await this.getPublicKey(ref) }
  }

  async tagKey(ref: string, did: string): Promise<void> {
    if (did.length === 0) throw new Error('Cannot tag a key with an empty DID')
    await this.#call(ref, () =>
      this.#untilVisible(ref, () =>
        this.#client.send(
          new TagResourceCommand({
            KeyId: ref,
            Tags: [{ TagKey: KEY_TAGS.did, TagValue: did }]
          })
        )
      )
    )
  }

  async getPublicKey(ref: string): Promise<Uint8Array> {
    const { PublicKey, KeySpec } = await this.#call(ref, () =>
      this.#untilVisible(ref, () =>
        this.#client.send(new GetPublicKeyCommand({ KeyId: ref }))
      )
    )
    if (KeySpec !== 'ECC_NIST_EDWARDS25519' || PublicKey === undefined) {
      throw new UnknownKeyError(ref, `not an Ed25519 key (${KeySpec})`)
    }
    const der = Buffer.from(PublicKey)
    if (
      der.length !== ED25519_SPKI_PREFIX.length + 32 ||
      !der.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)
    ) {
      throw new Error(`KMS returned a malformed Ed25519 public key for ${ref}`)
    }
    return new Uint8Array(der.subarray(ED25519_SPKI_PREFIX.length))
  }

  async sign(ref: string, message: Uint8Array): Promise<Uint8Array> {
    const { Signature } = await this.#call(ref, () =>
      this.#client.send(
        new SignCommand({
          KeyId: ref,
          Message: message,
          MessageType: 'RAW',
          SigningAlgorithm: 'ED25519_SHA_512'
        })
      )
    )
    if (Signature === undefined || Signature.length !== 64) {
      throw new Error(
        `KMS returned a ${Signature?.length ?? 0}-byte signature for ${ref}, not 64`
      )
    }
    return new Uint8Array(Signature)
  }

  async moveAlias(alias: string, ref: string): Promise<void> {
    const AliasName = this.#aliasName(alias)
    const update = () =>
      this.#call(ref, () =>
        this.#client.send(
          new UpdateAliasCommand({ AliasName, TargetKeyId: ref })
        )
      )
    try {
      await this.#client.send(
        new UpdateAliasCommand({ AliasName, TargetKeyId: ref })
      )
      return
    } catch (error) {
      // KMS says NotFound both for a missing alias and a missing key;
      // creating the alias tells them apart.
      if (errorName(error) !== 'NotFoundException') throw error
    }
    try {
      await this.#call(ref, () =>
        this.#client.send(
          new CreateAliasCommand({ AliasName, TargetKeyId: ref })
        )
      )
    } catch (error) {
      // Another writer created it first: move it as asked.
      if (errorName(error) !== 'AlreadyExistsException') throw error
      await update()
    }
  }

  async resolveAlias(alias: string): Promise<string | undefined> {
    const KeyId = this.#aliasName(alias)
    try {
      const { KeyMetadata } = await this.#client.send(
        new DescribeKeyCommand({ KeyId })
      )
      return KeyMetadata?.Arn
    } catch (error) {
      if (errorName(error) === 'NotFoundException') return undefined
      throw error
    }
  }

  async scheduleDeletion(ref: string): Promise<void> {
    try {
      await this.#call(ref, () =>
        this.#client.send(
          new ScheduleKeyDeletionCommand({
            KeyId: ref,
            PendingWindowInDays: this.#deletionWindowDays
          })
        )
      )
    } catch (error) {
      if (errorName(error) !== 'KMSInvalidStateException') throw error
      // Scheduling again changes nothing; any other state is an error.
      const { KeyMetadata } = await this.#call(ref, () =>
        this.#client.send(new DescribeKeyCommand({ KeyId: ref }))
      )
      if (KeyMetadata?.KeyState !== 'PendingDeletion') throw error
    }
  }

  #signerRoleFor(signerTag: string | undefined): string {
    if (signerTag === undefined) {
      throw new Error('A signing key needs a signer tag')
    }
    const arn = Object.hasOwn(this.#signerRoles, signerTag)
      ? this.#signerRoles[signerTag]
      : undefined
    if (arn === undefined) {
      throw new Error(
        `No signer role for signer tag ${JSON.stringify(signerTag)}: add it to the signer roles`
      )
    }
    return arn
  }

  #aliasName(alias: string): string {
    if (!SUBJECT_NAME_PATTERN.test(alias)) {
      throw new Error(
        `Invalid alias ${JSON.stringify(alias)}: expected one lowercase segment`
      )
    }
    return `${this.#aliasPrefix}${alias}`
  }

  #remember(ref: string): void {
    const now = Date.now()
    for (const [made, at] of this.#made) {
      if (now - at > NEW_KEY_WINDOW_MS) this.#made.delete(made)
    }
    this.#made.set(ref, now)
  }

  /**
   * Run a call on `ref`, retrying while KMS says a key this instance has
   * just made is not found. Any other key, or any other error, is not
   * retried.
   */
  async #untilVisible<T>(ref: string, send: () => Promise<T>): Promise<T> {
    for (const delay of NEW_KEY_RETRY_DELAYS_MS) {
      try {
        return await send()
      } catch (error) {
        const made = this.#made.get(ref)
        if (
          errorName(error) !== 'NotFoundException' ||
          made === undefined ||
          Date.now() - made > NEW_KEY_WINDOW_MS
        ) {
          throw error
        }
      }
      await sleep(delay)
    }
    return send()
  }

  /** Run a KMS call on `ref`, reporting a key KMS does not have as unknown. */
  async #call<T>(ref: string, send: () => Promise<T>): Promise<T> {
    try {
      return await send()
    } catch (error) {
      const name = errorName(error)
      if (name === 'NotFoundException' || name === 'InvalidArnException') {
        throw new UnknownKeyError(ref)
      }
      if (name === 'DisabledException') {
        throw new UnknownKeyError(ref, 'disabled')
      }
      throw error
    }
  }
}
