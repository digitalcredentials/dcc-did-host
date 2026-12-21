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
import { lifecycleSettings, readSettings } from '../../src/writer/settings.js'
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

  function writer(clock = { now: NOW }) {
    const keyRecord = new MemoryKeyRecord()
    const keys = new DirectoryKeys(join(dir, 'keys'))
    const lease = new MemoryLease()
    const responses: string[] = []
    const handler = createHandler({
      settings: readSettings(ENV),
      log: createLogger({ write: () => undefined }),
      now: () => clock.now,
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
            keys,
            files: new DirectoryPublishedFiles(join(dir, 'site')),
            cache: new NoopCache(),
            keyRecord,
            lifecycle: lifecycleSettings(settings)
          })
      })
    })
    return { handler, keyRecord, keys, lease, responses }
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

  it('rotates on the hourly schedule, by the settings ROTATION_DAYS names', async () => {
    // In the past: a resolver refuses log entries from the future.
    const start = new Date('2026-01-05T00:00:00Z')
    const clock = { now: start }
    const w = writer(clock)
    await w.handler(customResourceEvent('Create'), context())
    const hourly = async (hours: number, id: string) => {
      clock.now = new Date(start.getTime() + hours * 3600_000)
      const result = await w.handler(scheduleEvent, context(300_000, id))
      return (
        result as {
          result: { subjects: { action: string; steps?: string[] }[] }
        }
      ).result.subjects[0]!
    }
    // ROTATION_DAYS is 7 in the test settings.
    expect((await hourly(7 * 24 - 1, 'r1')).action).toBe('unchanged')
    expect((await hourly(7 * 24, 'r2')).steps).toEqual([
      'key-created',
      'log-updated'
    ])
    expect((await hourly(7 * 24 + 1, 'r3')).steps).toEqual(['alias-moved'])
    expect((await hourly(8 * 24 + 1, 'r4')).steps).toEqual([
      'deletion-scheduled'
    ])
    const qa = (await w.keyRecord.list()).find((e) => e.value.subject === 'qa')!
    expect(await w.keys.resolveAlias('qa')).toBe(
      qa.value.keys.find((k) => k.role === 'signing' && k.status === 'current')!
        .ref
    )
    const log = await readFile(
      join(dir, 'site', 'u', 'qa', 'did.jsonl'),
      'utf8'
    )
    expect(log.trim().split('\n')).toHaveLength(2)
  })
})
