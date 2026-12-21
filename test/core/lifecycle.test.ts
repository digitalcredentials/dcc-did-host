import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveDIDFromLog } from '@interop/did-method-webvh'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DirectoryKeys,
  DirectoryPublishedFiles,
  MemoryKeyRecord
} from '../../src/adapters/local/index.js'
import { UnknownKeyError } from '../../src/core/errors.js'
import { dueWork, type LifecyclePolicy } from '../../src/core/lifecycle.js'
import type {
  CachePort,
  KeyRecordEntry,
  KeyRecordPort,
  KeysPort,
  PublishedFilesPort
} from '../../src/core/ports.js'
import {
  ReconcileError,
  Reconciler,
  type SubjectOutcome
} from '../../src/core/reconcile.js'
import type { Subject, SubjectsFile } from '../../src/core/subjects.js'
import {
  deriveDidWebDocument,
  parseLog,
  serializeDocument
} from '../../src/core/webvh.js'

const HOST = 'id.localhost'
const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** Well in the past: a resolver refuses entries from the future. */
const T0 = new Date('2026-01-05T00:00:00Z')
const at = (ms: number) => new Date(T0.getTime() + ms)

/** Staging's settings: 7-day rotation, tenants' old keys kept 30 days. */
const POLICY: LifecyclePolicy = {
  rotationDays: 7,
  retentionDays: { tenant: 30, registry: 'forever' },
  aliasDelaySeconds: 300,
  deletionDelaySeconds: 24 * 60 * 60
}
const ROTATE = 7 * DAY
const ALIAS = 5 * MINUTE
const DELETE = DAY

function subject(name: string, extra: Partial<Subject> = {}): Subject {
  return {
    name,
    kind: 'tenant',
    rotate: 'scheduled',
    signerTag: name,
    ...extra
  }
}

class RecordingCache implements CachePort {
  readonly invalidated: string[][] = []
  async invalidate(paths: readonly string[]): Promise<void> {
    this.invalidated.push([...paths])
  }
}

interface Ports {
  keys: KeysPort
  files: PublishedFilesPort
  keyRecord: KeyRecordPort
  cache: CachePort
}

/** Calls that change something, or that a run could die in. */
const CALLS: Record<keyof Ports, string[]> = {
  keys: ['createKey', 'tagKey', 'sign', 'moveAlias', 'scheduleDeletion'],
  files: ['put'],
  keyRecord: ['put'],
  cache: ['invalidate']
}

/**
 * The ports, each counting the calls in `CALLS` on one shared counter, and
 * the `crashAt`-th such call throwing instead of running.
 */
function counted(ports: Ports, crashAt?: number) {
  const counter = { calls: [] as string[] }
  const wrap = <T extends object>(name: keyof Ports, target: T): T =>
    new Proxy(target, {
      get(object, property, receiver) {
        const value = Reflect.get(object, property, receiver)
        if (typeof value !== 'function') return value
        if (!CALLS[name].includes(String(property))) return value.bind(object)
        return async (...args: unknown[]) => {
          counter.calls.push(`${name}.${String(property)}`)
          if (counter.calls.length === crashAt) {
            throw new Error(`crash in ${name}.${String(property)}`)
          }
          return value.apply(object, args)
        }
      }
    })
  return {
    counter,
    ports: {
      keys: wrap('keys', ports.keys),
      files: wrap('files', ports.files),
      keyRecord: wrap('keyRecord', ports.keyRecord),
      cache: wrap('cache', ports.cache)
    }
  }
}

describe('the key lifecycle', () => {
  let dir: string
  let keys: DirectoryKeys
  let files: DirectoryPublishedFiles
  let keyRecord: MemoryKeyRecord
  let cache: RecordingCache

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dcc-did-host-lifecycle-'))
    keys = new DirectoryKeys(join(dir, 'keys'))
    files = new DirectoryPublishedFiles(join(dir, 'site'))
    keyRecord = new MemoryKeyRecord()
    cache = new RecordingCache()
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  function run(
    subjects: Subject[],
    now: Date,
    ports: Partial<Ports> = {},
    policy: Partial<LifecyclePolicy> = POLICY
  ) {
    return new Reconciler({
      host: HOST,
      subjects: { subjects } satisfies SubjectsFile,
      keys,
      files,
      keyRecord,
      cache,
      lifecycle: policy,
      ...ports
    }).reconcile({ now })
  }

  async function one(
    subjects: Subject[],
    now: Date,
    ports: Partial<Ports> = {}
  ): Promise<SubjectOutcome> {
    const result = await run(subjects, now, ports)
    return result.subjects[0]!
  }

  async function record(name: string): Promise<KeyRecordEntry> {
    const entries = (await keyRecord.list()).filter(
      (e) => e.value.subject === name
    )
    expect(entries).toHaveLength(1)
    return entries[0]!.value
  }

  /**
   * The subject's published log, verified by the library's own resolver,
   * and its `did.json`, checked against the derivation.
   */
  async function published(name: string) {
    const log = parseLog((await files.get(`u/${name}/did.jsonl`))!.value)
    const { did, doc, meta } = await resolveDIDFromLog(log, {
      network: 'none'
    })
    expect(meta.error).toBeUndefined()
    expect(meta.deactivated).toBe(false)
    expect((await files.get(`u/${name}/did.json`))!.value).toBe(
      serializeDocument(await deriveDidWebDocument(log))
    )
    return {
      did,
      log,
      doc: doc!,
      updateKeys: meta.updateKeys,
      listed: doc!.verificationMethod!.map((vm) => vm.publicKeyMultibase),
      asserted: doc!.assertionMethod
    }
  }

  const signingKeys = (entry: KeyRecordEntry) =>
    entry.keys.filter((k) => k.role === 'signing')
  const keyOf = (entry: KeyRecordEntry, status: string, role = 'signing') =>
    entry.keys.find((k) => k.role === role && k.status === status)

  describe('scheduled rotation', () => {
    it('publishes a new key, then moves the alias, then deletes the old private key', async () => {
      const qa = [subject('qa')]
      await run(qa, T0)
      const minted = await record('qa')
      const first = keyOf(minted, 'current')!

      expect((await one(qa, at(ROTATE - SECOND))).action).toBe('unchanged')

      // Due: a new key is made and published, the alias stays.
      const started = await one(qa, at(ROTATE))
      expect(started).toMatchObject({
        action: 'updated',
        steps: ['key-created', 'log-updated']
      })
      let entry = await record('qa')
      const second = keyOf(entry, 'pending')!
      expect(second).toMatchObject({
        published: at(ROTATE).toISOString(),
        verificationMethodId: `${minted.did}#${second.publicKeyMultibase}`
      })
      let log = await published('qa')
      expect(log.log).toHaveLength(2)
      expect(log.log[1]!.versionTime).toBe(
        at(ROTATE).toISOString().replace('.000', '')
      )
      expect(log.listed).toEqual([
        first.publicKeyMultibase,
        second.publicKeyMultibase
      ])
      expect(log.asserted).toEqual([
        first.verificationMethodId,
        second.verificationMethodId
      ])
      expect(await keys.resolveAlias('qa')).toBe(first.ref)
      expect(cache.invalidated.at(-1)).toEqual([
        'u/qa/did.jsonl',
        'u/qa/did.json'
      ])
      const index = await keys.readIndex()
      expect(index.keys[second.ref]).toMatchObject({
        role: 'signing',
        signerTag: 'qa',
        did: minted.did
      })

      // Not until the ttl has passed.
      expect((await one(qa, at(ROTATE + ALIAS - SECOND))).action).toBe(
        'unchanged'
      )
      expect(await one(qa, at(ROTATE + ALIAS))).toMatchObject({
        action: 'updated',
        steps: ['alias-moved']
      })
      entry = await record('qa')
      expect(keyOf(entry, 'current')!.ref).toBe(second.ref)
      expect(entry.keys.find((k) => k.ref === first.ref)).toMatchObject({
        status: 'retired',
        retired: at(ROTATE + ALIAS).toISOString()
      })
      expect(await keys.resolveAlias('qa')).toBe(second.ref)
      // The old key still signs, for signers yet to see the alias move.
      await keys.sign(first.ref, new Uint8Array(64))

      expect((await one(qa, at(ROTATE + ALIAS + DELETE - SECOND))).action).toBe(
        'unchanged'
      )
      expect(await one(qa, at(ROTATE + ALIAS + DELETE))).toMatchObject({
        action: 'updated',
        steps: ['deletion-scheduled']
      })
      await expect(keys.sign(first.ref, new Uint8Array(64))).rejects.toThrow(
        UnknownKeyError
      )
      // The old public key stays listed, as staging keeps it 30 days.
      log = await published('qa')
      expect(log.log).toHaveLength(2)
      expect(log.listed).toHaveLength(2)
    })

    it('removes a tenant key past retention, and keeps a registry key for ever', async () => {
      const subjects = [
        subject('qa'),
        subject('registry-orgs', {
          kind: 'registry',
          signerTag: 'registry-members'
        })
      ]
      await run(subjects, T0)
      await run(subjects, at(ROTATE))
      await run(subjects, at(ROTATE + ALIAS))
      await run(subjects, at(ROTATE + ALIAS + DELETE))
      const retired = at(ROTATE + ALIAS).getTime() - T0.getTime()

      await run(subjects, at(retired + 30 * DAY - SECOND))
      expect((await published('qa')).listed).toHaveLength(3)

      // At 30 days the key leaves qa's document, in the same entry as the
      // next rotation's new key (both are due).
      const result = await run(subjects, at(retired + 30 * DAY))
      expect(result.subjects[0]).toMatchObject({ steps: ['log-updated'] })
      const qa = await record('qa')
      const gone = qa.keys.find((k) => k.removed !== undefined)!
      expect(gone.removed).toBe(at(retired + 30 * DAY).toISOString())
      expect((await published('qa')).listed).not.toContain(
        gone.publicKeyMultibase
      )

      const registry = await published('registry-orgs')
      expect(registry.listed).toEqual(
        signingKeys(await record('registry-orgs')).map(
          (k) => k.publicKeyMultibase
        )
      )
    })

    it('never rotates an on-demand subject on schedule', async () => {
      const root = [
        subject('registry', { kind: 'registry', rotate: 'on-demand' })
      ]
      await run(root, T0)
      expect((await one(root, at(400 * DAY))).action).toBe('unchanged')
      expect((await published('registry')).log).toHaveLength(1)
    })

    it('rotates a key recorded before the record held public keys or times', async () => {
      const qa = [subject('qa')]
      await run(qa, T0)
      const [stored] = await keyRecord.list()
      await keyRecord.put(
        {
          ...stored!.value,
          keys: stored!.value.keys.map(
            ({ ref, role, status, verificationMethodId }) => ({
              ref,
              role,
              status,
              ...(verificationMethodId ? { verificationMethodId } : {})
            })
          )
        },
        stored!.version
      )
      expect((await one(qa, at(ROTATE))).steps).toEqual([
        'key-created',
        'log-updated'
      ])
      await one(qa, at(ROTATE + ALIAS))
      expect((await published('qa')).log).toHaveLength(2)
    })
  })

  describe('compromise', () => {
    it('replaces a compromised signing key in one entry and moves the alias at once', async () => {
      await run([subject('qa')], T0)
      const minted = await record('qa')
      const suspect = keyOf(minted, 'current')!
      const marked = [
        subject('qa', { compromised: [suspect.verificationMethodId!] })
      ]

      expect(await one(marked, at(HOUR))).toMatchObject({
        action: 'updated',
        steps: [
          'compromise-marked',
          'key-created',
          'log-updated',
          'alias-moved',
          'deletion-scheduled'
        ]
      })
      const entry = await record('qa')
      const replacement = keyOf(entry, 'current')!
      expect(entry.keys.find((k) => k.ref === suspect.ref)).toMatchObject({
        status: 'retired',
        compromised: at(HOUR).toISOString(),
        removed: at(HOUR).toISOString(),
        deletionScheduled: at(HOUR).toISOString()
      })
      const log = await published('qa')
      expect(log.log).toHaveLength(2)
      expect(log.listed).toEqual([replacement.publicKeyMultibase])
      expect(log.asserted).toEqual([replacement.verificationMethodId])
      expect(await keys.resolveAlias('qa')).toBe(replacement.ref)
      await expect(keys.sign(suspect.ref, new Uint8Array(64))).rejects.toThrow()

      // The mark stays in the file; later runs do nothing more about it.
      expect((await one(marked, at(2 * HOUR))).action).toBe('unchanged')
    })

    it("accepts the did:web twin's verification-method id", async () => {
      await run([subject('qa')], T0)
      const suspect = keyOf(await record('qa'), 'current')!
      const twin = `did:web:${HOST}:u:qa#${suspect.publicKeyMultibase}`
      await one([subject('qa', { compromised: [twin] })], at(HOUR))
      expect((await published('qa')).listed).not.toContain(
        suspect.publicKeyMultibase
      )
    })

    it('removes a compromised old key that is still listed', async () => {
      const qa = [subject('qa')]
      await run(qa, T0)
      await run(qa, at(ROTATE))
      await run(qa, at(ROTATE + ALIAS))
      const old = keyOf(await record('qa'), 'retired')!
      const marked = [subject('qa', { compromised: [old.publicKeyMultibase!] })]
      expect(await one(marked, at(ROTATE + ALIAS + HOUR))).toMatchObject({
        steps: ['compromise-marked', 'log-updated', 'deletion-scheduled']
      })
      const log = await published('qa')
      expect(log.log).toHaveLength(3)
      expect(log.listed).toEqual([
        keyOf(await record('qa'), 'current')!.publicKeyMultibase
      ])
    })

    it('replaces a compromised pending key before the alias reaches it', async () => {
      const qa = [subject('qa')]
      await run(qa, T0)
      await run(qa, at(ROTATE))
      const first = keyOf(await record('qa'), 'current')!
      const pending = keyOf(await record('qa'), 'pending')!
      const marked = [
        subject('qa', { compromised: [pending.verificationMethodId!] })
      ]
      expect(await one(marked, at(ROTATE + MINUTE))).toMatchObject({
        steps: [
          'compromise-marked',
          'key-created',
          'log-updated',
          'deletion-scheduled'
        ]
      })
      const entry = await record('qa')
      const next = keyOf(entry, 'pending')!
      expect(next.ref).not.toBe(pending.ref)
      expect((await published('qa')).listed).toEqual([
        first.publicKeyMultibase,
        next.publicKeyMultibase
      ])
      // The alias waits for the new key's own delay.
      expect(await keys.resolveAlias('qa')).toBe(first.ref)
      await one(marked, at(ROTATE + MINUTE + ALIAS))
      expect(await keys.resolveAlias('qa')).toBe(next.ref)
    })

    it('names a new update key in an entry signed by the old one', async () => {
      await run([subject('qa')], T0)
      const minted = await record('qa')
      const oldUpdate = keyOf(minted, 'current', 'update')!
      const marked = [
        subject('qa', { compromised: [oldUpdate.publicKeyMultibase!] })
      ]
      expect(await one(marked, at(HOUR))).toMatchObject({
        steps: [
          'compromise-marked',
          'key-created',
          'log-updated',
          'deletion-scheduled'
        ]
      })
      const entry = await record('qa')
      const newUpdate = keyOf(entry, 'current', 'update')!
      expect(newUpdate.ref).not.toBe(oldUpdate.ref)
      const log = await published('qa')
      expect(log.log).toHaveLength(2)
      expect(log.updateKeys).toEqual([newUpdate.publicKeyMultibase])
      expect(log.log[1]!.parameters.updateKeys).toEqual([
        newUpdate.publicKeyMultibase
      ])
      expect(log.log[1]!.proof![0]!.verificationMethod).toContain(
        oldUpdate.publicKeyMultibase
      )
      expect(entry.keys.find((k) => k.ref === oldUpdate.ref)).toMatchObject({
        status: 'retired',
        deletionScheduled: at(HOUR).toISOString()
      })
      // The signing key is untouched, and the next rotation is signed by
      // the new update key.
      expect(log.listed).toHaveLength(1)
      await one(marked, at(ROTATE))
      const rotated = await published('qa')
      expect(rotated.log).toHaveLength(3)
      expect(rotated.log[2]!.proof![0]!.verificationMethod).toContain(
        newUpdate.publicKeyMultibase
      )
    })

    it('replaces a pending update key the log already trusts when it alone is marked', async () => {
      await run([subject('qa')], T0)
      const first = keyOf(await record('qa'), 'current', 'update')!
      const marked = [
        subject('qa', { compromised: [first.publicKeyMultibase!] })
      ]
      // The run dies once the log names the new update key, before the
      // record says so.
      const crashAfterLog: CachePort = {
        invalidate: async () => {
          throw new Error('crash before invalidating')
        }
      }
      await expect(
        run(marked, at(HOUR), { cache: crashAfterLog })
      ).rejects.toBeInstanceOf(ReconcileError)
      const second = keyOf(await record('qa'), 'pending', 'update')!
      expect((await published('qa')).updateKeys).toEqual([
        second.publicKeyMultibase
      ])

      // Runs never get here, since the old key's mark stays in the record
      // and makes a replacement; a record that lost it (restored, or edited
      // by hand) does, and only the new key is marked.
      const [stored] = await keyRecord.list()
      await keyRecord.put(
        {
          ...stored!.value,
          keys: stored!.value.keys.map(({ compromised: _, ...key }) => key)
        },
        stored!.version
      )
      const before = cache.invalidated.length
      const both = [
        subject('qa', { compromised: [second.publicKeyMultibase!] })
      ]
      expect(await one(both, at(2 * HOUR))).toMatchObject({
        action: 'updated',
        steps: [
          'compromise-marked',
          'key-created',
          'log-updated',
          'deletion-scheduled'
        ]
      })
      const entry = await record('qa')
      const third = keyOf(entry, 'current', 'update')!
      expect([first.ref, second.ref]).not.toContain(third.ref)
      const log = await published('qa')
      expect(log.log).toHaveLength(3)
      expect(log.updateKeys).toEqual([third.publicKeyMultibase])
      expect(log.log[2]!.proof![0]!.verificationMethod).toContain(
        second.publicKeyMultibase
      )
      for (const old of [first, second]) {
        expect(entry.keys.find((k) => k.ref === old.ref)).toMatchObject({
          status: 'retired',
          deletionScheduled: at(2 * HOUR).toISOString()
        })
      }
      expect(entry.keys.find((k) => k.ref === second.ref)!.compromised).toBe(
        at(2 * HOUR).toISOString()
      )
      // The log the dead run published is invalidated before the record
      // catches up, and again once this run's entry is out.
      expect(cache.invalidated.slice(before)).toEqual([
        ['u/qa/did.jsonl', 'u/qa/did.json'],
        ['u/qa/did.jsonl', 'u/qa/did.json']
      ])
      // The log can still be written: the next rotation is signed by the
      // third key.
      await one(both, at(ROTATE))
      const rotated = await published('qa')
      expect(rotated.log).toHaveLength(4)
      expect(rotated.log[3]!.proof![0]!.verificationMethod).toContain(
        third.publicKeyMultibase
      )
    })

    it('fails the subject for a mark that names no key of it', async () => {
      await run([subject('qa')], T0)
      const error = await run(
        [subject('qa', { compromised: ['z6MkNotAKeyOfThisDid'] })],
        at(HOUR)
      ).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ReconcileError)
      expect((error as ReconcileError).message).toMatch(
        /compromised names z6MkNotAKeyOfThisDid, which is not a key of did:webvh:/
      )
      const other = `did:web:${HOST}:u:test#${
        keyOf(await record('qa'), 'current')!.publicKeyMultibase
      }`
      await expect(
        run([subject('qa', { compromised: [other] })], at(HOUR))
      ).rejects.toThrow(/which is not a key of/)
    })
  })

  describe('retirement', () => {
    it('deletes the signing key, keeps its public key and update key, and freezes the log', async () => {
      const qa = [subject('qa')]
      await run(qa, T0)
      const before = await published('qa')
      const minted = await record('qa')
      const retired = [subject('qa', { retired: true })]

      expect(await one(retired, at(HOUR))).toMatchObject({
        action: 'updated',
        steps: ['retired', 'deletion-scheduled']
      })
      const entry = await record('qa')
      expect(entry.retired).toBe(at(HOUR).toISOString())
      const signing = keyOf(entry, 'retired')!
      expect(signing.deletionScheduled).toBe(at(HOUR).toISOString())
      expect(keyOf(entry, 'current', 'update')!.deletionScheduled).toBe(
        undefined
      )
      await expect(keys.sign(signing.ref, new Uint8Array(64))).rejects.toThrow()
      await keys.sign(
        keyOf(minted, 'current', 'update')!.ref,
        new Uint8Array(64)
      )
      const after = await published('qa')
      expect(after.log).toEqual(before.log)
      expect(after.log.some((e) => e.parameters.deactivated)).toBe(false)

      // Nothing more: no rotation, no retention, no alias repair.
      expect((await one(retired, at(400 * DAY))).action).toBe('unchanged')
      expect((await published('qa')).log).toEqual(before.log)
    })

    it('still removes a key found compromised after retirement', async () => {
      await run([subject('qa')], T0)
      await run([subject('qa', { retired: true })], at(HOUR))
      const signing = keyOf(await record('qa'), 'retired')!
      expect(
        await one(
          [
            subject('qa', {
              retired: true,
              compromised: [signing.verificationMethodId!]
            })
          ],
          at(DAY)
        )
      ).toMatchObject({ steps: ['compromise-marked', 'log-updated'] })
      const log = await published('qa')
      expect(log.log).toHaveLength(2)
      expect(log.listed).toEqual([])
    })
  })

  describe('the signing alias', () => {
    it('is put back when deleted', async () => {
      await run([subject('qa')], T0)
      const index = JSON.parse(
        await readFile(join(dir, 'keys', 'index.json'), 'utf8')
      )
      delete index.aliases.qa
      await writeFile(join(dir, 'keys', 'index.json'), JSON.stringify(index))
      expect(await one([subject('qa')], at(HOUR))).toMatchObject({
        action: 'updated',
        steps: ['alias-repaired']
      })
      expect(await keys.resolveAlias('qa')).toBe(
        keyOf(await record('qa'), 'current')!.ref
      )
    })

    it('is put back when it points at another key', async () => {
      await run([subject('qa')], T0)
      const entry = await record('qa')
      await keys.moveAlias('qa', keyOf(entry, 'current', 'update')!.ref)
      expect((await one([subject('qa')], at(HOUR))).steps).toEqual([
        'alias-repaired'
      ])
      expect(await keys.resolveAlias('qa')).toBe(keyOf(entry, 'current')!.ref)
    })
  })

  describe('a run that dies between any two steps is finished by the next', () => {
    interface Scenario {
      /** Brings the state to just before the step; returns the step's run. */
      setup(): Promise<{ subjects: Subject[]; now: Date }>
    }
    const qa = [subject('qa')]
    const scenarios: Record<string, Scenario> = {
      'starting a rotation': {
        async setup() {
          await run(qa, T0)
          return { subjects: qa, now: at(ROTATE) }
        }
      },
      'moving the alias': {
        async setup() {
          await run(qa, T0)
          await run(qa, at(ROTATE))
          return { subjects: qa, now: at(ROTATE + ALIAS) }
        }
      },
      'deleting the old private key': {
        async setup() {
          await run(qa, T0)
          await run(qa, at(ROTATE))
          await run(qa, at(ROTATE + ALIAS))
          return { subjects: qa, now: at(ROTATE + ALIAS + DELETE) }
        }
      },
      'removing an old public key': {
        async setup() {
          const registry = (rotate: 'on-demand' | 'scheduled') => [
            subject('qa', { rotate })
          ]
          await run(registry('scheduled'), T0)
          await run(registry('scheduled'), at(ROTATE))
          await run(registry('scheduled'), at(ROTATE + ALIAS))
          await run(registry('scheduled'), at(ROTATE + ALIAS + DELETE))
          // on-demand, so retention is the only thing due.
          return {
            subjects: registry('on-demand'),
            now: at(ROTATE + ALIAS + 30 * DAY)
          }
        }
      },
      'replacing a compromised signing key': {
        async setup() {
          await run(qa, T0)
          const suspect = keyOf(await record('qa'), 'current')!
          return {
            subjects: [
              subject('qa', { compromised: [suspect.verificationMethodId!] })
            ],
            now: at(HOUR)
          }
        }
      },
      'replacing a compromised update key': {
        async setup() {
          await run(qa, T0)
          const suspect = keyOf(await record('qa'), 'current', 'update')!
          return {
            subjects: [
              subject('qa', { compromised: [suspect.publicKeyMultibase!] })
            ],
            now: at(HOUR)
          }
        }
      },
      'replacing both keys at once': {
        async setup() {
          await run(qa, T0)
          const entry = await record('qa')
          return {
            subjects: [
              subject('qa', {
                compromised: [
                  keyOf(entry, 'current')!.verificationMethodId!,
                  keyOf(entry, 'current', 'update')!.publicKeyMultibase!
                ]
              })
            ],
            now: at(HOUR)
          }
        }
      },
      'retiring the subject': {
        async setup() {
          await run(qa, T0)
          return {
            subjects: [subject('qa', { retired: true })],
            now: at(HOUR)
          }
        }
      }
    }

    /** What a run leaves, with key refs replaced by their place in the record. */
    async function state() {
      const entry = await record('qa')
      const place = (multikey: string | undefined) =>
        entry.keys.findIndex((k) => k.publicKeyMultibase === multikey)
      const log = await published('qa')
      const index = await keys.readIndex()
      return {
        entries: log.log.length,
        times: log.log.map((e) => e.versionTime),
        listed: log.listed.map(place),
        updateKeys: log.updateKeys.map(place),
        retired: entry.retired,
        keys: entry.keys.map(
          ({
            ref,
            publicKeyMultibase: _,
            verificationMethodId: __,
            ...key
          }) => ({
            ...key,
            privateDeleted: index.keys[ref]?.deletionScheduled === true
          })
        ),
        alias: entry.keys.findIndex((k) => k.ref === index.aliases['qa'])
      }
    }

    for (const [name, scenario] of Object.entries(scenarios)) {
      it(`while ${name}`, async () => {
        const { subjects, now } = await scenario.setup()
        const fresh = async () => {
          await rm(join(dir), { recursive: true, force: true })
          keys = new DirectoryKeys(join(dir, 'keys'))
          files = new DirectoryPublishedFiles(join(dir, 'site'))
          keyRecord = new MemoryKeyRecord()
          cache = new RecordingCache()
          return scenario.setup()
        }

        // A clean run, to know its calls and what it leaves.
        const clean = counted({ keys, files, keyRecord, cache })
        const done = cache.invalidated.length
        await run(subjects, now, clean.ports)
        const calls = clean.counter.calls
        const expected = await state()
        const invalidated = new Set(cache.invalidated.slice(done).flat())
        expect(calls.length).toBeGreaterThan(0)

        for (let crashAt = 1; crashAt <= calls.length; crashAt += 1) {
          const again = await fresh()
          const before = cache.invalidated.length
          const broken = counted({ keys, files, keyRecord, cache }, crashAt)
          await expect(
            run(again.subjects, again.now, broken.ports),
            `crash at ${crashAt}: ${calls[crashAt - 1]}`
          ).rejects.toBeInstanceOf(ReconcileError)
          await run(again.subjects, again.now)
          expect(
            await state(),
            `after a crash at ${crashAt}: ${calls[crashAt - 1]}`
          ).toEqual(expected)
          expect(
            new Set(cache.invalidated.slice(before).flat()),
            `invalidated after a crash at ${crashAt}`
          ).toEqual(invalidated)

          // And then nothing is left to do.
          const settled = await state()
          const quiet = await run(again.subjects, again.now)
          expect(quiet.subjects[0]!.action).toBe('unchanged')
          expect(await state()).toEqual(settled)
        }
      })
    }
  })
})

describe('dueWork', () => {
  const did = 'did:webvh:QmSCID:id.localhost:u:qa'
  const minted = (extra: Partial<KeyRecordEntry> = {}): KeyRecordEntry => ({
    did,
    subject: 'qa',
    created: T0.toISOString(),
    keys: [
      {
        ref: 'u1',
        role: 'update',
        status: 'current',
        publicKeyMultibase: 'z6MkUpdate1'
      },
      {
        ref: 's1',
        role: 'signing',
        status: 'current',
        verificationMethodId: `${did}#z6MkSigning1`
      }
    ],
    ...extra
  })

  it('is a mint for a subject with no DID, and nothing for a retired one', () => {
    expect(dueWork(subject('qa'), [], POLICY, T0)).toEqual([{ action: 'mint' }])
    expect(dueWork(subject('qa', { retired: true }), [], POLICY, T0)).toEqual(
      []
    )
    expect(
      dueWork(subject('qa'), [minted({ minting: true })], POLICY, at(HOUR))
    ).toEqual([{ action: 'mint', since: T0.toISOString() }])
  })

  it('is a rotation once the key has been current for rotationDays', () => {
    expect(dueWork(subject('qa'), [minted()], POLICY, at(ROTATE - 1))).toEqual(
      []
    )
    expect(dueWork(subject('qa'), [minted()], POLICY, at(ROTATE))).toEqual([
      { action: 'rotate', since: at(ROTATE).toISOString() }
    ])
    expect(
      dueWork(
        subject('qa', { rotate: 'on-demand' }),
        [minted()],
        POLICY,
        at(ROTATE)
      )
    ).toEqual([])
  })

  it('is a retirement or a compromise the record has not acted on', () => {
    expect(
      dueWork(subject('qa', { retired: true }), [minted()], POLICY, at(HOUR))
    ).toEqual([{ action: 'retire' }])
    expect(
      dueWork(
        subject('qa', { compromised: [`${did}#z6MkSigning1`] }),
        [minted()],
        POLICY,
        at(HOUR)
      )
    ).toEqual([{ action: 'compromise' }])
    const acted = minted()
    acted.keys[1]!.compromised = at(HOUR).toISOString()
    expect(
      dueWork(
        subject('qa', { compromised: ['z6MkSigning1'] }),
        [acted],
        POLICY,
        at(HOUR)
      ).map((w) => w.action)
    ).not.toContain('compromise')
  })

  it('is the alias, the deletion and the removal, each after its wait', () => {
    const entry = minted({
      keys: [
        ...minted().keys.map((k) =>
          k.role === 'signing'
            ? {
                ...k,
                status: 'retired' as const,
                retired: T0.toISOString(),
                deletionScheduled: at(DAY).toISOString()
              }
            : k
        ),
        {
          ref: 's2',
          role: 'signing',
          status: 'pending',
          publicKeyMultibase: 'z6MkSigning2',
          published: T0.toISOString()
        },
        {
          ref: 's3',
          role: 'signing',
          status: 'current',
          publicKeyMultibase: 'z6MkSigning3',
          activated: T0.toISOString()
        }
      ]
    })
    delete entry.keys[1]!.deletionScheduled
    expect(dueWork(subject('qa'), [entry], POLICY, at(ALIAS - 1))).toEqual([])
    expect(
      dueWork(subject('qa'), [entry], POLICY, at(DAY)).map((w) => w.action)
    ).toEqual(['move-alias', 'delete-key'])
    entry.keys[1]!.deletionScheduled = at(DAY).toISOString()
    expect(
      dueWork(subject('qa'), [entry], POLICY, at(30 * DAY))
    ).toContainEqual({
      action: 'remove-key',
      since: at(30 * DAY).toISOString()
    })
    expect(
      dueWork(
        subject('qa', { kind: 'registry' }),
        [entry],
        POLICY,
        at(300 * DAY)
      ).map((w) => w.action)
    ).not.toContain('remove-key')
  })
})
