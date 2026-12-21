import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { assertHost, hostedLocation } from '../../src/core/dids.js'
import { ed25519Multikey, ed25519PublicKey } from '../../src/core/multikey.js'
import {
  createGenesis,
  deriveDidWebDocument,
  isoSeconds,
  parseLog,
  resolveLog,
  serializeLog,
  type ExternalEd25519Key
} from '../../src/core/webvh.js'

function memoryKey(): ExternalEd25519Key {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    publicKey: new Uint8Array(
      Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url')
    ),
    sign: async (message) => new Uint8Array(sign(null, message, privateKey))
  }
}

const TIME = new Date('2026-12-17T12:00:00.789Z')

describe('hostedLocation', () => {
  it('names both DIDs and both files at u/<name>/', () => {
    expect(hostedLocation('id.staging.dccommons.org', 'qa')).toEqual({
      didWeb: 'did:web:id.staging.dccommons.org:u:qa',
      didWebvhTemplate: 'did:webvh:{SCID}:id.staging.dccommons.org:u:qa',
      logPath: 'u/qa/did.jsonl',
      documentPath: 'u/qa/did.json'
    })
  })

  it('percent-encodes a port', () => {
    expect(hostedLocation('id.localhost:8787', 'qa').didWeb).toBe(
      'did:web:id.localhost%3A8787:u:qa'
    )
  })

  it.each([
    '',
    'ID.localhost',
    'id.localhost/x',
    'https://id.localhost',
    'id..localhost',
    '-id.localhost',
    'id.localhost:0',
    'id.localhost:99999',
    'id.localhost:80:80'
  ])('refuses the host %j', (host) => {
    expect(() => assertHost(host)).toThrow(/host/)
  })

  it('refuses a name that is not one lowercase segment', () => {
    expect(() => hostedLocation('id.localhost', 'a/b')).toThrow(/name/)
  })
})

describe('Multikey', () => {
  it('round-trips an Ed25519 public key as z6Mk…', () => {
    const { publicKey } = memoryKey()
    const multikey = ed25519Multikey(publicKey)
    expect(multikey).toMatch(/^z6Mk/)
    expect(ed25519PublicKey(multikey)).toEqual(publicKey)
  })

  it('refuses a key that is not 32 bytes', () => {
    expect(() => ed25519Multikey(new Uint8Array(31))).toThrow(/32 bytes/)
  })
})

describe('createGenesis', () => {
  it('writes the first entry the plan asks for', async () => {
    const update = memoryKey()
    const signing = memoryKey()
    const genesis = await createGenesis({
      host: 'id.staging.dccommons.org',
      name: 'qa',
      updateKey: update,
      signingPublicKey: signing.publicKey,
      versionTime: TIME,
      ttl: 300
    })
    const [entry] = genesis.log
    const scid = entry!.parameters.scid!
    const did = `did:webvh:${scid}:id.staging.dccommons.org:u:qa`
    const signingKey = ed25519Multikey(signing.publicKey)
    expect(genesis.did).toBe(did)
    expect(genesis.didWeb).toBe('did:web:id.staging.dccommons.org:u:qa')
    expect(genesis.verificationMethodId).toBe(`${did}#${signingKey}`)
    expect(genesis.log).toHaveLength(1)
    expect(entry!.versionId).toMatch(/^1-Qm/)
    expect(entry!.versionTime).toBe('2026-12-17T12:00:00Z')
    expect(entry!.parameters).toEqual({
      method: 'did:webvh:1.0',
      scid,
      updateKeys: [ed25519Multikey(update.publicKey)],
      portable: true,
      ttl: 300
    })
    expect(entry!.state).toEqual({
      '@context': [
        'https://www.w3.org/ns/did/v1',
        'https://w3id.org/security/multikey/v1'
      ],
      id: did,
      alsoKnownAs: ['did:web:id.staging.dccommons.org:u:qa'],
      verificationMethod: [
        {
          id: `${did}#${signingKey}`,
          type: 'Multikey',
          controller: did,
          publicKeyMultibase: signingKey
        }
      ],
      assertionMethod: [`${did}#${signingKey}`]
    })
    expect(entry!.proof).toHaveLength(1)
    expect(entry!.proof![0]).toMatchObject({
      type: 'DataIntegrityProof',
      cryptosuite: 'eddsa-jcs-2022',
      proofPurpose: 'assertionMethod',
      created: '2026-12-17T12:00:00Z',
      verificationMethod: `did:key:${ed25519Multikey(update.publicKey)}#${ed25519Multikey(update.publicKey)}`
    })
  })

  it('gives the same DID when built again from the same inputs', async () => {
    const update = memoryKey()
    const signing = memoryKey()
    const input = {
      host: 'id.localhost:8787',
      name: 'qa',
      updateKey: update,
      signingPublicKey: signing.publicKey,
      versionTime: TIME,
      ttl: 300
    }
    const first = await createGenesis(input)
    const again = await createGenesis(input)
    expect(again.did).toBe(first.did)
    expect(serializeLog(again.log)).toBe(serializeLog(first.log))
    const later = await createGenesis({
      ...input,
      versionTime: new Date(TIME.getTime() + 1000)
    })
    expect(later.did).not.toBe(first.did)
  })

  it('refuses a key that does not sign as its public key says', async () => {
    const update = memoryKey()
    await expect(
      createGenesis({
        host: 'id.localhost',
        name: 'qa',
        updateKey: { ...update, publicKey: memoryKey().publicKey },
        signingPublicKey: memoryKey().publicKey,
        versionTime: TIME,
        ttl: 300
      })
    ).rejects.toThrow()
  })
})

describe('the derived did:web document', () => {
  it('is the log state with did:webvh:<SCID>: rewritten and the two DIDs linked', async () => {
    const genesis = await createGenesis({
      host: 'id.localhost:8787',
      name: 'qa',
      updateKey: memoryKey(),
      signingPublicKey: memoryKey().publicKey,
      versionTime: TIME,
      ttl: 300
    })
    const log = parseLog(serializeLog(genesis.log))
    const { doc } = await resolveLog(log)
    const document = await deriveDidWebDocument(log)
    const scid = genesis.log[0]!.parameters.scid!
    const rewritten = JSON.parse(
      JSON.stringify(doc).replaceAll(`did:webvh:${scid}:`, 'did:web:')
    )
    expect(document).toEqual({ ...rewritten, alsoKnownAs: [genesis.did] })
    expect(document.id).toBe(genesis.didWeb)
    expect(doc.alsoKnownAs).toEqual([genesis.didWeb])
    expect(document).not.toHaveProperty('proof')
  })
})

describe('isoSeconds', () => {
  it('drops fractions of a second', () => {
    expect(isoSeconds(TIME)).toBe('2026-12-17T12:00:00Z')
  })

  it('refuses an invalid date', () => {
    expect(() => isoSeconds(new Date('nope'))).toThrow()
  })
})
