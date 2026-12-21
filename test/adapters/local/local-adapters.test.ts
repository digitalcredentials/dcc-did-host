import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DirectoryKeys,
  DirectoryPublishedFiles,
  JsonFileKeyRecord,
  MemoryKeyRecord,
  MemoryKeyRecordStore,
  NoopCache
} from '../../../src/adapters/local/index.js'
import { cacheSuite } from '../../ports/cache.suite.js'
import { keyRecordSuite } from '../../ports/key-record.suite.js'
import { keysSuite } from '../../ports/keys.suite.js'
import { publishedFilesSuite } from '../../ports/published-files.suite.js'

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'dcc-did-host-'))
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

publishedFilesSuite('DirectoryPublishedFiles', async () => {
  const { dir, cleanup } = await tempDir()
  const open = () => new DirectoryPublishedFiles(join(dir, 'site'))
  return { port: open(), reopen: open, cleanup }
})

keyRecordSuite('MemoryKeyRecord', async () => {
  const store = new MemoryKeyRecordStore()
  const open = () => new MemoryKeyRecord(store)
  return { port: open(), reopen: open }
})

keyRecordSuite('JsonFileKeyRecord', async () => {
  const { dir, cleanup } = await tempDir()
  const open = () => new JsonFileKeyRecord(join(dir, 'keys.json'))
  return { port: open(), reopen: open, cleanup }
})

cacheSuite('NoopCache', async () => new NoopCache())

keysSuite('DirectoryKeys', async () => {
  const { dir, cleanup } = await tempDir()
  const open = () => new DirectoryKeys(join(dir, 'keys'))
  return { port: open(), reopen: open, cleanup }
})

describe('DirectoryPublishedFiles on disk', () => {
  it('writes plain files a static server can serve', async () => {
    const { dir, cleanup } = await tempDir()
    try {
      const files = new DirectoryPublishedFiles(dir)
      await files.put('u/qa/did.jsonl', 'entry\n', {
        contentType: 'text/jsonl',
        expectedVersion: null
      })
      expect(await readFile(join(dir, 'u', 'qa', 'did.jsonl'), 'utf8')).toBe(
        'entry\n'
      )
    } finally {
      await cleanup()
    }
  })
})

describe('JsonFileKeyRecord on disk', () => {
  it('is shared by every instance on the same file', async () => {
    const { dir, cleanup } = await tempDir()
    try {
      const file = join(dir, 'keys.json')
      const entry = { did: 'did:web:example.edu', subject: 'x', keys: [] }
      const version = await new JsonFileKeyRecord(file).put(entry, null)
      expect(await new JsonFileKeyRecord(file).get(entry.did)).toEqual({
        value: entry,
        version
      })
    } finally {
      await cleanup()
    }
  })
})

describe('DirectoryKeys on disk', () => {
  it('keeps tags, public keys and aliases in index.json', async () => {
    const { dir, cleanup } = await tempDir()
    try {
      const keys = new DirectoryKeys(dir)
      const update = await keys.createKey({ role: 'update' })
      const signing = await keys.createKey({ role: 'signing', signerTag: 'qa' })
      const did = 'did:webvh:QmSCID:id.localhost:u:qa'
      await keys.tagKey(update.ref, did)
      await keys.tagKey(signing.ref, did)
      await keys.moveAlias('qa', signing.ref)
      const index = await new DirectoryKeys(dir).readIndex()
      expect(index).toEqual({
        keys: {
          [update.ref]: {
            role: 'update',
            did,
            publicKey: Buffer.from(update.publicKey).toString('base64url')
          },
          [signing.ref]: {
            role: 'signing',
            signerTag: 'qa',
            did,
            publicKey: Buffer.from(signing.publicKey).toString('base64url')
          }
        },
        aliases: { qa: signing.ref }
      })
    } finally {
      await cleanup()
    }
  })

  it('writes private keys readable by the owner only, and removes them on deletion', async () => {
    const { dir, cleanup } = await tempDir()
    try {
      const keys = new DirectoryKeys(dir)
      const key = await keys.createKey({ role: 'update' })
      const file = join(dir, 'private', `${key.ref}.pem`)
      expect((await stat(file)).mode & 0o777).toBe(0o600)
      expect(await readFile(file, 'utf8')).toMatch(
        /^-----BEGIN PRIVATE KEY-----/
      )
      await keys.scheduleDeletion(key.ref)
      expect(await readdir(join(dir, 'private'))).toEqual([])
      expect((await keys.readIndex()).keys[key.ref]).toMatchObject({
        deletionScheduled: true
      })
      expect(await keys.getPublicKey(key.ref)).toEqual(key.publicKey)
    } finally {
      await cleanup()
    }
  })

  it('refuses a second DID tag on a key, as IAM does in AWS', async () => {
    const { dir, cleanup } = await tempDir()
    try {
      const keys = new DirectoryKeys(dir)
      const key = await keys.createKey({ role: 'update' })
      const did = 'did:webvh:QmSCID:id.localhost:u:qa'
      await keys.tagKey(key.ref, did)
      await expect(keys.tagKey(key.ref, did)).rejects.toThrow(/already tagged/)
      await expect(
        keys.tagKey(key.ref, 'did:webvh:QmOther:id.localhost:u:qa')
      ).rejects.toThrow(/already tagged/)
      expect((await keys.readIndex()).keys[key.ref]!.did).toBe(did)
    } finally {
      await cleanup()
    }
  })

  it('refuses an alias that is not one lowercase segment', async () => {
    const { dir, cleanup } = await tempDir()
    try {
      const keys = new DirectoryKeys(dir)
      const key = await keys.createKey({ role: 'signing', signerTag: 'qa' })
      await expect(keys.moveAlias('../qa', key.ref)).rejects.toThrow(/alias/)
      await expect(keys.resolveAlias('QA')).rejects.toThrow(/alias/)
    } finally {
      await cleanup()
    }
  })
})
