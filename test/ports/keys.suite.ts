import { createPublicKey, verify } from 'node:crypto'
import {
  multibaseEncode,
  MultibaseEncoding,
  resolveDIDFromLog
} from '@interop/did-method-webvh'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { UnknownKeyError } from '../../src/core/errors.js'
import type { KeysPort } from '../../src/core/ports.js'
import { createGenesis } from '../../src/core/webvh.js'

export interface KeysFixture {
  port: KeysPort
  /** Another instance of the adapter over the same keys. */
  reopen: () => KeysPort
  cleanup?: () => Promise<void>
}

/** A 64-byte message, the size of what a Data Integrity proof signs. */
const MESSAGE = new Uint8Array(64).map((_, i) => i)

const QA_DID = 'did:webvh:QmSCID:id.localhost:u:qa'

/** An Ed25519 signature check that does not go through the port. */
function verifies(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array
): boolean {
  const key = createPublicKey({
    key: {
      kty: 'OKP',
      crv: 'Ed25519',
      x: Buffer.from(publicKey).toString('base64url')
    },
    format: 'jwk'
  })
  return verify(null, message, key, signature)
}

/** The keys contract. Every adapter of the port passes it. */
export function keysSuite(
  name: string,
  create: () => Promise<KeysFixture>
): void {
  describe(`KeysPort: ${name}`, () => {
    let fixture: KeysFixture
    let keys: KeysPort

    beforeEach(async () => {
      fixture = await create()
      keys = fixture.port
    })
    afterEach(async () => {
      await fixture.cleanup?.()
    })

    it('creates an Ed25519 key and returns its 32-byte public key', async () => {
      const key = await keys.createKey({ role: 'update' })
      expect(key.ref).not.toBe('')
      expect(key.publicKey).toHaveLength(32)
      expect(await keys.getPublicKey(key.ref)).toEqual(key.publicKey)
    })

    it('creates a signing key with a signer tag', async () => {
      const key = await keys.createKey({ role: 'signing', signerTag: 'qa' })
      expect(await keys.getPublicKey(key.ref)).toEqual(key.publicKey)
    })

    it('creates a different key each time', async () => {
      const a = await keys.createKey({ role: 'signing', signerTag: 'qa' })
      const b = await keys.createKey({ role: 'signing', signerTag: 'qa' })
      expect(a.ref).not.toBe(b.ref)
      expect(a.publicKey).not.toEqual(b.publicKey)
    })

    it('signs a 64-byte message with a plain Ed25519 signature', async () => {
      const key = await keys.createKey({ role: 'update' })
      const signature = await keys.sign(key.ref, MESSAGE)
      expect(signature).toHaveLength(64)
      expect(verifies(key.publicKey, MESSAGE, signature)).toBe(true)
      expect(verifies(key.publicKey, MESSAGE.slice().fill(1), signature)).toBe(
        false
      )
    })

    it('signs a did:webvh log entry that @interop/did-method-webvh verifies', async () => {
      const update = await keys.createKey({ role: 'update' })
      const signing = await keys.createKey({
        role: 'signing',
        signerTag: 'qa'
      })
      const { did, log } = await createGenesis({
        host: 'id.localhost',
        name: 'qa',
        updateKey: {
          publicKey: update.publicKey,
          sign: (message) => keys.sign(update.ref, message)
        },
        signingPublicKey: signing.publicKey,
        versionTime: new Date(),
        ttl: 300
      })
      const resolved = await resolveDIDFromLog(log, { network: 'none' })
      expect(resolved.meta.error).toBeUndefined()
      expect(resolved.did).toBe(did)

      // A well-formed signature by the wrong key is refused.
      const tampered = structuredClone(log)
      tampered[0]!.proof![0]!.proofValue = multibaseEncode(
        await keys.sign(signing.ref, MESSAGE),
        MultibaseEncoding.BASE58_BTC
      )
      const refused = await resolveDIDFromLog(tampered, {
        network: 'none'
      }).catch((error: unknown) => ({ meta: { error } }))
      expect(refused.meta.error).toBeDefined()
    })

    it('tags a key with its DID, and again with no change', async () => {
      const key = await keys.createKey({ role: 'update' })
      await keys.tagKey(key.ref, QA_DID)
      await keys.tagKey(key.ref, QA_DID)
      expect(await keys.getPublicKey(key.ref)).toEqual(key.publicKey)
    })

    it('points an alias at a key, and moves it', async () => {
      const first = await keys.createKey({ role: 'signing', signerTag: 'qa' })
      const second = await keys.createKey({ role: 'signing', signerTag: 'qa' })
      expect(await keys.resolveAlias('qa')).toBeUndefined()
      await keys.moveAlias('qa', first.ref)
      expect(await keys.resolveAlias('qa')).toBe(first.ref)
      await keys.moveAlias('qa', first.ref)
      expect(await keys.resolveAlias('qa')).toBe(first.ref)
      await keys.moveAlias('qa', second.ref)
      expect(await keys.resolveAlias('qa')).toBe(second.ref)
      expect(await keys.resolveAlias('test')).toBeUndefined()
    })

    it('stops signing once deletion is scheduled', async () => {
      const key = await keys.createKey({ role: 'signing', signerTag: 'qa' })
      await keys.scheduleDeletion(key.ref)
      await expect(keys.sign(key.ref, MESSAGE)).rejects.toThrow()
      await keys.scheduleDeletion(key.ref)
    })

    it('keeps every change when two instances write at once', async () => {
      const other = fixture.reopen()
      const made = await Promise.all([
        keys.createKey({ role: 'update' }),
        other.createKey({ role: 'update' }),
        keys.createKey({ role: 'signing', signerTag: 'qa' }),
        other.createKey({ role: 'signing', signerTag: 'test' })
      ])
      await Promise.all([
        keys.tagKey(made[0]!.ref, QA_DID),
        other.tagKey(made[1]!.ref, QA_DID),
        keys.moveAlias('qa', made[2]!.ref),
        other.moveAlias('test', made[3]!.ref)
      ])
      for (const key of made) {
        expect(await other.getPublicKey(key.ref)).toEqual(key.publicKey)
        expect(await keys.getPublicKey(key.ref)).toEqual(key.publicKey)
      }
      expect(await other.resolveAlias('qa')).toBe(made[2]!.ref)
      expect(await keys.resolveAlias('test')).toBe(made[3]!.ref)
    })

    it('refuses an unknown key', async () => {
      const real = await keys.createKey({ role: 'update' })
      const unknown = `${real.ref.slice(0, -1)}${real.ref.endsWith('0') ? '1' : '0'}`
      await expect(keys.getPublicKey(unknown)).rejects.toBeInstanceOf(
        UnknownKeyError
      )
      await expect(keys.sign(unknown, MESSAGE)).rejects.toBeInstanceOf(
        UnknownKeyError
      )
      await expect(keys.tagKey(unknown, QA_DID)).rejects.toBeInstanceOf(
        UnknownKeyError
      )
      await expect(keys.moveAlias('qa', unknown)).rejects.toBeInstanceOf(
        UnknownKeyError
      )
      expect(await keys.resolveAlias('qa')).toBeUndefined()
    })
  })
}
