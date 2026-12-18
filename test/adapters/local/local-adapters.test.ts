import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DirectoryPublishedFiles,
  JsonFileKeyRecord,
  MemoryKeyRecord,
  NoopCache
} from '../../../src/adapters/local/index.js'
import { cacheSuite } from '../../ports/cache.suite.js'
import { keyRecordSuite } from '../../ports/key-record.suite.js'
import { publishedFilesSuite } from '../../ports/published-files.suite.js'

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'dcc-did-host-'))
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

publishedFilesSuite('DirectoryPublishedFiles', async () => {
  const { dir, cleanup } = await tempDir()
  return { port: new DirectoryPublishedFiles(join(dir, 'site')), cleanup }
})

keyRecordSuite('MemoryKeyRecord', async () => ({ port: new MemoryKeyRecord() }))

keyRecordSuite('JsonFileKeyRecord', async () => {
  const { dir, cleanup } = await tempDir()
  return { port: new JsonFileKeyRecord(join(dir, 'keys.json')), cleanup }
})

cacheSuite('NoopCache', async () => new NoopCache())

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
