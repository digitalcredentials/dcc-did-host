import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DirectoryKeys,
  DirectoryPublishedFiles,
  MemoryKeyRecord,
  NoopCache
} from '../../src/adapters/local/index.js'
import { Reconciler } from '../../src/core/reconcile.js'
import { createHandler } from '../../src/writer/handler.js'
import { createLogger } from '../../src/writer/logger.js'
import { readSettings } from '../../src/writer/settings.js'
import {
  context,
  customResourceEvent,
  ENV,
  MemoryDueTimes,
  MemoryLease,
  NOW,
  scheduleEvent,
  SUBJECTS
} from './helpers.js'

/** The writer around the real core, with local adapters standing in for AWS. */
describe('the writer around the core', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dcc-did-host-writer-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  function writer() {
    const keyRecord = new MemoryKeyRecord()
    const lease = new MemoryLease()
    const responses: string[] = []
    const handler = createHandler({
      settings: readSettings(ENV),
      log: createLogger({ write: () => undefined }),
      now: () => NOW,
      sleep: async () => undefined,
      readSubjects: async () => SUBJECTS,
      respond: async (_url, body) => {
        responses.push(body)
      },
      aws: (settings) => ({
        lease,
        dueTimes: new MemoryDueTimes(),
        keyRecord,
        health: {
          keyRecordTable: async () => undefined,
          bucket: async () => undefined
        },
        reconciler: async (subjects) =>
          new Reconciler({
            host: settings.idHost,
            subjects,
            keys: new DirectoryKeys(join(dir, 'keys')),
            files: new DirectoryPublishedFiles(join(dir, 'site')),
            cache: new NoopCache(),
            keyRecord
          })
      })
    })
    return { handler, keyRecord, lease, responses }
  }

  it('mints on the deploy, and the hourly run after it changes nothing', async () => {
    const w = writer()
    await w.handler(customResourceEvent('Create'), context())
    expect(JSON.parse(w.responses[0]!).Status).toBe('SUCCESS')
    const log = await readFile(
      join(dir, 'site', 'u', 'qa', 'did.jsonl'),
      'utf8'
    )
    expect(log).toContain('did:webvh:')
    expect(
      (await w.keyRecord.list()).map((e) => e.value.subject).sort()
    ).toEqual(['qa', 'test'])

    const result = await w.handler(scheduleEvent, context(300_000, 'request-2'))
    expect(result).toMatchObject({ status: 'reconciled' })
    const actions = (
      result as { result: { subjects: { action: string }[] } }
    ).result.subjects.map((s) => s.action)
    expect(actions).toEqual(['unchanged', 'unchanged'])
    expect(w.lease.holder).toBeUndefined()
    expect(
      await readFile(join(dir, 'site', 'u', 'qa', 'did.jsonl'), 'utf8')
    ).toBe(log)
  })
})
