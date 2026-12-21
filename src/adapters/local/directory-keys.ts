import {
  createPrivateKey,
  generateKeyPair,
  randomUUID,
  sign as cryptoSign
} from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { UnknownKeyError } from '../../core/errors.js'
import type {
  CreatedKey,
  CreateKeyRequest,
  KeysPort
} from '../../core/ports.js'
import { SUBJECT_NAME_PATTERN } from '../../core/subjects.js'
import { isNotFound, writeFileAtomic } from './atomic-write.js'
import { serialFor, type Serial } from './lock.js'

const generateEd25519 = promisify(generateKeyPair)

/** What the index says about one key; the private key is a file beside it. */
export interface LocalKeyInfo {
  role: CreateKeyRequest['role']
  signerTag?: string
  did?: string
  /** The raw public key, base64url. */
  publicKey: string
  /** Set once deletion is scheduled; the private key file is gone. */
  deletionScheduled?: true
}

/** `index.json`: every key's tags and public key, and every alias. */
export interface LocalKeyIndex {
  keys: Record<string, LocalKeyInfo>
  aliases: Record<string, string>
}

const REF_PATTERN = /^[0-9a-f-]{36}$/

/**
 * Ed25519 keys as files in a directory, for the CLI, tests and anyone
 * running without AWS. `index.json` holds each key's tags (role, signer tag,
 * DID), its public key and the aliases; `private/<ref>.pem` holds each
 * private key (PKCS #8, readable by the owner only). Scheduling deletion
 * removes the private key at once; its public key stays in the index.
 *
 * The directory holds private keys: keep it out of version control and off
 * anything served.
 */
export class DirectoryKeys implements KeysPort {
  readonly #serial: Serial

  constructor(readonly root: string) {
    // One lock per directory in this process, so every instance over the
    // same keys takes the same lock.
    this.#serial = serialFor(root)
  }

  async createKey(request: CreateKeyRequest): Promise<CreatedKey> {
    const ref = randomUUID()
    const { publicKey, privateKey } = await generateEd25519('ed25519')
    const raw = rawPublicKey(publicKey.export({ format: 'jwk' }).x)
    const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
    await mkdir(this.#privateDir, { recursive: true, mode: 0o700 })
    // A new file, readable by the owner only from the moment it exists.
    await writeFile(this.#privateFile(ref), pem, { mode: 0o600, flag: 'wx' })
    await this.#update((index) => {
      index.keys[ref] = {
        role: request.role,
        ...(request.signerTag !== undefined
          ? { signerTag: request.signerTag }
          : {}),
        publicKey: Buffer.from(raw).toString('base64url')
      }
    })
    return { ref, publicKey: raw }
  }

  async tagKey(ref: string, did: string): Promise<void> {
    if (did.length === 0) throw new Error('Cannot tag a key with an empty DID')
    await this.#update((index) => {
      const info = requireKey(index, ref)
      // As the writer's IAM policy does in AWS: a key's DID is set once.
      if (info.did !== undefined) {
        throw new Error(
          `Key ${JSON.stringify(ref)} is already tagged with ${info.did}`
        )
      }
      info.did = did
    })
  }

  async getPublicKey(ref: string): Promise<Uint8Array> {
    const info = requireKey(await this.readIndex(), ref)
    return new Uint8Array(Buffer.from(info.publicKey, 'base64url'))
  }

  async sign(ref: string, message: Uint8Array): Promise<Uint8Array> {
    const info = requireKey(await this.readIndex(), ref)
    if (info.deletionScheduled) {
      throw new UnknownKeyError(ref, 'deletion is scheduled')
    }
    const pem = await readFile(this.#privateFile(ref), 'utf8')
    return new Uint8Array(cryptoSign(null, message, createPrivateKey(pem)))
  }

  async moveAlias(alias: string, ref: string): Promise<void> {
    assertAlias(alias)
    await this.#update((index) => {
      requireKey(index, ref)
      index.aliases[alias] = ref
    })
  }

  async resolveAlias(alias: string): Promise<string | undefined> {
    assertAlias(alias)
    return (await this.readIndex()).aliases[alias]
  }

  async scheduleDeletion(ref: string): Promise<void> {
    await this.#update(async (index) => {
      const info = requireKey(index, ref)
      info.deletionScheduled = true
      await rm(this.#privateFile(ref), { force: true })
    })
  }

  /** The index as stored: tags, public keys and aliases. */
  async readIndex(): Promise<LocalKeyIndex> {
    try {
      return JSON.parse(
        await readFile(this.#indexFile, 'utf8')
      ) as LocalKeyIndex
    } catch (error) {
      if (isNotFound(error)) return { keys: {}, aliases: {} }
      throw error
    }
  }

  get #indexFile(): string {
    return join(this.root, 'index.json')
  }

  get #privateDir(): string {
    return join(this.root, 'private')
  }

  #privateFile(ref: string): string {
    if (!REF_PATTERN.test(ref)) throw new UnknownKeyError(ref)
    return join(this.#privateDir, `${ref}.pem`)
  }

  #update(change: (index: LocalKeyIndex) => void | Promise<void>) {
    return this.#serial.run(async () => {
      const index = await this.readIndex()
      await change(index)
      await writeFileAtomic(
        this.#indexFile,
        `${JSON.stringify(index, null, 2)}\n`
      )
    })
  }
}

function requireKey(index: LocalKeyIndex, ref: string): LocalKeyInfo {
  const info = Object.hasOwn(index.keys, ref) ? index.keys[ref] : undefined
  if (info === undefined) throw new UnknownKeyError(ref)
  return info
}

function assertAlias(alias: string): void {
  if (!SUBJECT_NAME_PATTERN.test(alias)) {
    throw new Error(
      `Invalid alias ${JSON.stringify(alias)}: expected one lowercase segment`
    )
  }
}

function rawPublicKey(x: string | undefined): Uint8Array {
  if (x === undefined) throw new Error('Ed25519 public key has no x')
  return new Uint8Array(Buffer.from(x, 'base64url'))
}
