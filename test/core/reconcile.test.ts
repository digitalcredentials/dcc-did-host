import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DirectoryKeys,
  DirectoryPublishedFiles,
  MemoryKeyRecord
} from '../../src/adapters/local/index.js'
import { ed25519Multikey } from '../../src/core/multikey.js'
import type {
  CachePort,
  KeyRecordPort,
  KeysPort,
  PublishedFilesPort
} from '../../src/core/ports.js'
import {
  DOCUMENT_CONTENT_TYPE,
  LOG_CONTENT_TYPE,
  ReconcileError,
  Reconciler,
  type ReconcilerOptions
} from '../../src/core/reconcile.js'
import type { Subject, SubjectsFile } from '../../src/core/subjects.js'
import {
  deriveDidWebDocument,
  parseLog,
  resolveLog,
  serializeDocument
} from '../../src/core/webvh.js'

const HOST = 'id.localhost'
const NOW = new Date('2026-12-17T12:00:00Z')
const LATER = new Date('2026-12-17T13:00:00Z')

function subject(name: string, extra: Partial<Subject> = {}): Subject {
  return {
    name,
    kind: 'tenant',
    rotate: 'scheduled',
    signerTag: name,
    ...extra
  }
}

const QA_AND_TEST: SubjectsFile = {
  subjects: [subject('qa'), subject('test')]
}

class RecordingCache implements CachePort {
  readonly invalidated: string[][] = []
  async invalidate(paths: readonly string[]): Promise<void> {
    this.invalidated.push([...paths])
  }
}

/** Records the content type of every put. */
class TypedFiles implements PublishedFilesPort {
  readonly types = new Map<string, string>()
  constructor(readonly inner: DirectoryPublishedFiles) {}
  get(path: string) {
    return this.inner.get(path)
  }
  async put(
    path: string,
    body: string,
    options: Parameters<PublishedFilesPort['put']>[2]
  ) {
    const version = await this.inner.put(path, body, options)
    this.types.set(path, options.contentType)
    return version
  }
  list(prefix?: string) {
    return this.inner.list(prefix)
  }
}

/** `target`, except that the `nth` call to `method` throws. */
function crashOn<T extends object>(
  target: T,
  method: keyof T & string,
  nth = 1
): T {
  let calls = 0
  return new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver)
      if (property !== method || typeof value !== 'function') {
        return typeof value === 'function' ? value.bind(object) : value
      }
      return async (...args: unknown[]) => {
        calls += 1
        if (calls === nth) throw new Error(`crash in ${method}`)
        return value.apply(object, args)
      }
    }
  })
}

describe('Reconciler', () => {
  let dir: string
  let keys: DirectoryKeys
  let files: DirectoryPublishedFiles
  let keyRecord: MemoryKeyRecord
  let cache: RecordingCache

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dcc-did-host-reconcile-'))
    keys = new DirectoryKeys(join(dir, 'keys'))
    files = new DirectoryPublishedFiles(join(dir, 'site'))
    keyRecord = new MemoryKeyRecord()
    cache = new RecordingCache()
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  function reconciler(
    subjects: SubjectsFile,
    ports: Partial<{
      keys: KeysPort
      files: PublishedFilesPort
      keyRecord: KeyRecordPort
      cache: CachePort
    }> = {},
    options: Partial<ReconcilerOptions> = {}
  ): Reconciler {
    return new Reconciler({
      host: HOST,
      subjects,
      keys,
      files,
      keyRecord,
      cache,
      ...ports,
      ...options
    })
  }

  /** Everything a run could change, to compare two moments. */
  async function snapshot() {
    const paths = await files.list()
    return {
      files: await Promise.all(paths.map(async (p) => [p, await files.get(p)])),
      record: await keyRecord.list(),
      keys: await keys.readIndex()
    }
  }

  /** Check one subject's published DID against its key record entry. */
  async function expectMinted(name: string) {
    const [entry, ...others] = (await keyRecord.list()).filter(
      (e) => e.value.subject === name
    )
    expect(others).toEqual([])
    const { did, keys: recordKeys, minting } = entry!.value
    expect(minting).toBeUndefined()
    const log = parseLog((await files.get(`u/${name}/did.jsonl`))!.value)
    const resolved = await resolveLog(log)
    expect(resolved.did).toBe(did)
    expect((await files.get(`u/${name}/did.json`))!.value).toBe(
      serializeDocument(await deriveDidWebDocument(log))
    )

    const update = recordKeys.find((k) => k.role === 'update')!
    const signing = recordKeys.find((k) => k.role === 'signing')!
    expect(recordKeys).toHaveLength(2)
    expect(update.status).toBe('current')
    expect(signing).toMatchObject({
      status: 'current',
      verificationMethodId: resolved.doc.assertionMethod![0]
    })
    expect(log[0]!.parameters.updateKeys).toEqual([
      ed25519Multikey(await keys.getPublicKey(update.ref))
    ])
    const index = await keys.readIndex()
    expect(index.keys[update.ref]).toMatchObject({ role: 'update', did })
    expect(index.keys[signing.ref]).toMatchObject({
      role: 'signing',
      signerTag: name,
      did
    })
    expect(await keys.resolveAlias(name)).toBe(signing.ref)
    return { did, log }
  }

  it('mints every subject with no DID yet', async () => {
    const typed = new TypedFiles(files)
    const result = await reconciler(QA_AND_TEST, { files: typed }).reconcile({
      now: NOW
    })
    const qa = await expectMinted('qa')
    const test = await expectMinted('test')
    expect(result.subjects).toEqual([
      {
        name: 'qa',
        action: 'minted',
        did: qa.did,
        didWeb: 'did:web:id.localhost:u:qa'
      },
      {
        name: 'test',
        action: 'minted',
        did: test.did,
        didWeb: 'did:web:id.localhost:u:test'
      }
    ])
    expect(qa.log[0]!.versionTime).toBe('2026-12-17T12:00:00Z')
    expect(qa.log[0]!.parameters.ttl).toBe(300)
    expect(cache.invalidated).toEqual([
      ['u/qa/did.jsonl', 'u/qa/did.json'],
      ['u/test/did.jsonl', 'u/test/did.json']
    ])
    expect(typed.types.get('u/qa/did.jsonl')).toBe(LOG_CONTENT_TYPE)
    expect(typed.types.get('u/qa/did.json')).toBe(DOCUMENT_CONTENT_TYPE)
  })

  it('writes the ttl it is given', async () => {
    await reconciler(QA_AND_TEST, {}, { ttl: 60 }).reconcile({ now: NOW })
    const { log } = await expectMinted('qa')
    expect(log[0]!.parameters.ttl).toBe(60)
  })

  it('changes nothing on a second run', async () => {
    await reconciler(QA_AND_TEST).reconcile({ now: NOW })
    const before = await snapshot()
    const invalidations = cache.invalidated.length
    const result = await reconciler(QA_AND_TEST).reconcile({ now: LATER })
    expect(result.subjects.map((s) => s.action)).toEqual([
      'unchanged',
      'unchanged'
    ])
    expect(await snapshot()).toEqual(before)
    expect(cache.invalidated).toHaveLength(invalidations)
  })

  it('never touches a subject missing from the file', async () => {
    await reconciler(QA_AND_TEST).reconcile({ now: NOW })
    const before = await snapshot()
    const result = await reconciler({ subjects: [subject('qa')] }).reconcile({
      now: LATER
    })
    expect(result.subjects.map((s) => s.name)).toEqual(['qa'])
    expect(await snapshot()).toEqual(before)
  })

  it('mints a subject added later and leaves the others alone', async () => {
    await reconciler({ subjects: [subject('qa')] }).reconcile({ now: NOW })
    const qaBefore = await files.get('u/qa/did.jsonl')
    const result = await reconciler(QA_AND_TEST).reconcile({ now: LATER })
    expect(result.subjects.map((s) => s.action)).toEqual([
      'unchanged',
      'minted'
    ])
    expect(await files.get('u/qa/did.jsonl')).toEqual(qaBefore)
    await expectMinted('test')
  })

  it('mints no DID for a retired subject that never had one', async () => {
    const result = await reconciler({
      subjects: [subject('old', { retired: true })]
    }).reconcile({ now: NOW })
    expect(result.subjects).toEqual([{ name: 'old', action: 'not-minted' }])
    expect(await snapshot()).toEqual({
      files: [],
      record: [],
      keys: { keys: {}, aliases: {} }
    })
  })

  it('does not mint again for a name the key record already holds', async () => {
    await reconciler({ subjects: [subject('qa')] }).reconcile({ now: NOW })
    const before = await snapshot()
    const result = await reconciler({
      subjects: [subject('qa', { retired: true })]
    }).reconcile({ now: LATER })
    expect(result.subjects[0]!.action).toBe('unchanged')
    expect(await snapshot()).toEqual(before)
  })

  describe('a run that dies is finished by the next', () => {
    const resumed: [string, () => Partial<Record<string, unknown>>][] = [
      ['tagging the update key', () => ({ keys: crashOn(keys, 'tagKey') })],
      ['tagging the signing key', () => ({ keys: crashOn(keys, 'tagKey', 2) })],
      ['putting the log', () => ({ files: crashOn(files, 'put') })],
      ['putting did.json', () => ({ files: crashOn(files, 'put', 2) })],
      ['invalidating', () => ({ cache: crashOn(cache, 'invalidate') })],
      ['moving the alias', () => ({ keys: crashOn(keys, 'moveAlias') })],
      [
        'clearing the minting mark',
        () => ({ keyRecord: crashOn(keyRecord, 'put', 2) })
      ]
    ]

    it.each(resumed)('after %s', async (_step, broken) => {
      await expect(
        reconciler({ subjects: [subject('qa')] }, broken()).reconcile({
          now: NOW
        })
      ).rejects.toBeInstanceOf(ReconcileError)
      const [pending] = await keyRecord.list()
      expect(pending!.value.minting).toEqual({
        versionTime: '2026-12-17T12:00:00Z'
      })

      const result = await reconciler({ subjects: [subject('qa')] }).reconcile({
        now: LATER
      })
      expect(result.subjects[0]).toMatchObject({
        action: 'resumed',
        did: pending!.value.did
      })
      const { did, log } = await expectMinted('qa')
      expect(did).toBe(pending!.value.did)
      expect(log[0]!.versionTime).toBe('2026-12-17T12:00:00Z')
      expect(cache.invalidated.at(-1)).toEqual([
        'u/qa/did.jsonl',
        'u/qa/did.json'
      ])

      const settled = await snapshot()
      await reconciler({ subjects: [subject('qa')] }).reconcile({ now: LATER })
      expect(await snapshot()).toEqual(settled)
    })

    it.each([
      ['signing the first entry', () => ({ keys: crashOn(keys, 'sign') })],
      [
        'writing the key record',
        () => ({ keyRecord: crashOn(keyRecord, 'put') })
      ]
    ] as [string, () => Partial<Record<string, unknown>>][])(
      'after %s, with new keys',
      async (_step, broken) => {
        await expect(
          reconciler({ subjects: [subject('qa')] }, broken()).reconcile({
            now: NOW
          })
        ).rejects.toBeInstanceOf(ReconcileError)
        expect(await keyRecord.list()).toEqual([])
        expect(await files.list()).toEqual([])

        const result = await reconciler({
          subjects: [subject('qa')]
        }).reconcile({ now: LATER })
        expect(result.subjects[0]!.action).toBe('minted')
        await expectMinted('qa')
      }
    )
  })

  it('refuses to finish a mint after the host changed', async () => {
    await expect(
      reconciler(
        { subjects: [subject('qa')] },
        { files: crashOn(files, 'put') }
      ).reconcile({ now: NOW })
    ).rejects.toBeInstanceOf(ReconcileError)
    await expect(
      reconciler(
        { subjects: [subject('qa')] },
        {},
        { host: 'id.example.org' }
      ).reconcile({ now: LATER })
    ).rejects.toThrow(/has the host changed/)
    expect(await files.list()).toEqual([])
  })

  it('refuses a path that already holds another DID, and mints the rest', async () => {
    await reconciler({ subjects: [subject('qa')] }).reconcile({ now: NOW })
    const foreign = (await files.get('u/qa/did.jsonl'))!.value
    const otherRecord = new MemoryKeyRecord()
    await files.put('u/test/did.jsonl', foreign, {
      expectedVersion: null,
      contentType: LOG_CONTENT_TYPE
    })

    const error = await reconciler(QA_AND_TEST, {
      keyRecord: otherRecord
    })
      .reconcile({ now: LATER })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ReconcileError)
    const failed = error as ReconcileError
    expect(failed.failures.map((f) => f.name)).toEqual(['qa', 'test'])
    expect(String(failed.message)).toMatch(/already holds the log of/)
    expect(await files.get('u/test/did.jsonl')).toMatchObject({
      value: foreign
    })
  })

  it('reports a failing subject and still reconciles the others', async () => {
    await files.put('u/qa/did.jsonl', 'not a log\n', {
      expectedVersion: null,
      contentType: LOG_CONTENT_TYPE
    })
    const error = await reconciler(QA_AND_TEST)
      .reconcile({ now: NOW })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ReconcileError)
    expect((error as ReconcileError).failures.map((f) => f.name)).toEqual([
      'qa'
    ])
    expect((error as ReconcileError).result.subjects).toMatchObject([
      { name: 'test', action: 'minted' }
    ])
    await expectMinted('test')
  })

  it('refuses an invalid host', () => {
    expect(() => reconciler(QA_AND_TEST, {}, { host: 'ID.localhost' })).toThrow(
      /host/
    )
  })
})
