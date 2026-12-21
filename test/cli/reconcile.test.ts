import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import {
  generateParallelDidWeb,
  readLogFromString,
  resolveDIDFromLog
} from '@interop/did-method-webvh'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KEY_RECORD_FILE, runReconcileCli } from '../../src/cli/reconcile.js'
import type { KeyRecordEntry } from '../../src/core/ports.js'

const FIXTURE = join(import.meta.dirname, '..', 'fixtures', 'subjects.json')
const NAMES = ['qa', 'test', 'registry']

describe('npm run reconcile', () => {
  let dir: string
  let out: string
  let keys: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dcc-did-host-cli-'))
    out = join(dir, 'site')
    keys = join(dir, 'keys')
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function run(...argv: string[]) {
    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runReconcileCli(argv, {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line)
    })
    return { code, stdout, stderr }
  }

  function args(host = 'id.localhost', subjects = FIXTURE) {
    return [
      '--subjects',
      subjects,
      '--out',
      out,
      '--keys',
      keys,
      '--host',
      host
    ]
  }

  /** Every file under `root` with its content. */
  async function tree(root: string): Promise<Record<string, string>> {
    const files: Record<string, string> = {}
    for (const entry of await readdir(root, {
      recursive: true,
      withFileTypes: true
    })) {
      if (!entry.isFile()) continue
      const full = join(entry.parentPath, entry.name)
      files[relative(root, full)] = await readFile(full, 'utf8')
    }
    return files
  }

  it('mints the fixture subjects into a folder, and a second run changes nothing', async () => {
    const first = await run(...args())
    expect(first.stderr).toEqual([])
    expect(first.code).toBe(0)
    expect(first.stdout).toHaveLength(NAMES.length)

    for (const [i, name] of NAMES.entries()) {
      const log = readLogFromString(
        await readFile(join(out, 'u', name, 'did.jsonl'), 'utf8')
      )
      const { did, doc, meta } = await resolveDIDFromLog(log, {
        network: 'none'
      })
      expect(meta.error).toBeUndefined()
      expect(did).toMatch(
        new RegExp(`^did:webvh:[^:]+:id\\.localhost:u:${name}$`)
      )
      expect(meta.portable).toBe(true)
      expect(meta.ttl).toBe(300)
      expect(meta.witness).toBeUndefined()
      expect(meta.nextKeyHashes).toEqual([])

      const didWeb = `did:web:id.localhost:u:${name}`
      const document = JSON.parse(
        await readFile(join(out, 'u', name, 'did.json'), 'utf8')
      )
      expect(document).toEqual(generateParallelDidWeb(did, doc!))
      expect(document.id).toBe(didWeb)
      expect(document.alsoKnownAs).toEqual([did])
      expect(doc!.alsoKnownAs).toEqual([didWeb])
      expect(first.stdout[i]).toBe(`minted ${name} ${did} ${didWeb}`)
    }

    const record = JSON.parse(
      await readFile(join(keys, KEY_RECORD_FILE), 'utf8')
    ) as Record<string, { value: KeyRecordEntry }>
    expect(
      Object.values(record)
        .map((e) => e.value.subject)
        .sort()
    ).toEqual([...NAMES].sort())

    const before = { site: await tree(out), keys: await tree(keys) }
    const second = await run(...args())
    expect(second.code).toBe(0)
    expect(second.stdout.map((line) => line.split(' ').slice(0, 2))).toEqual(
      NAMES.map((name) => ['unchanged', name])
    )
    expect({ site: await tree(out), keys: await tree(keys) }).toEqual(before)
  })

  it('publishes the same files again when --out is wiped and --keys kept', async () => {
    expect((await run(...args())).code).toBe(0)
    const before = { site: await tree(out), keys: await tree(keys) }
    await rm(out, { recursive: true })
    const again = await run(...args())
    expect(again.code).toBe(0)
    expect(again.stdout.map((line) => line.split(' ').slice(0, 2))).toEqual(
      NAMES.map((name) => ['republished', name])
    )
    expect({ site: await tree(out), keys: await tree(keys) }).toEqual(before)
  })

  it('exits 1 when the keys were minted under another host', async () => {
    expect((await run(...args())).code).toBe(0)
    const { code, stderr } = await run(...args('id.example.org'))
    expect(code).toBe(1)
    expect(stderr.join('\n')).toMatch(/has the host changed\?/)
  })

  it('mints under a host with a port', async () => {
    const { code, stdout } = await run(...args('id.localhost:8787'))
    expect(code).toBe(0)
    expect(stdout[0]).toMatch(
      /^minted qa did:webvh:[^:]+:id\.localhost%3A8787:u:qa did:web:id\.localhost%3A8787:u:qa$/
    )
  })

  it('prints usage and exits 2 when an option is missing or unknown', async () => {
    for (const argv of [
      ['--subjects', FIXTURE],
      [...args(), '--nope']
    ]) {
      const { code, stderr } = await run(...argv)
      expect(code).toBe(2)
      expect(stderr.join('\n')).toMatch(/Usage: npm run reconcile/)
    }
    const help = await run('--help')
    expect(help.code).toBe(0)
    expect(help.stdout.join('\n')).toMatch(/--host <host>/)
  })

  it('exits 1 on an invalid subjects file and writes nothing', async () => {
    const bad = join(dir, 'bad.json')
    await writeFile(bad, JSON.stringify({ subjects: [{ name: 'QA' }] }))
    const { code, stderr } = await run(...args('id.localhost', bad))
    expect(code).toBe(1)
    expect(stderr.join('\n')).toMatch(/Invalid subjects file/)
    await expect(readdir(out)).rejects.toThrow()
  })

  it('exits 1 on an invalid host', async () => {
    const { code, stderr } = await run(...args('https://id.localhost'))
    expect(code).toBe(1)
    expect(stderr.join('\n')).toMatch(/Invalid host/)
  })

  it('exits 2 on a lifecycle option that is not a number of days', async () => {
    for (const bad of [
      ['--rotation-days', '0'],
      ['--retention-tenant', 'soon']
    ]) {
      const { code, stderr } = await run(...args(), ...bad)
      expect(code).toBe(2)
      expect(stderr.join('\n')).toMatch(/must be a positive whole number/)
    }
    // Registry DIDs keep old public keys for ever: there is no such option.
    const registry = await run(...args(), '--retention-registry', '30')
    expect(registry.code).toBe(2)
    expect(registry.stderr.join('\n')).toMatch(/retention-registry/)
  })

  /**
   * The whole lifecycle, from the command line with a fake clock: mint,
   * rotate twice, compromise a key, retire a subject. After every run each
   * log verifies with the library and each did.json is its derivation.
   */
  describe('the key lifecycle with a fake clock', () => {
    const DAY = 86_400_000
    // In the past: a resolver refuses log entries from the future.
    const T0 = Date.parse('2026-01-05T00:00:00Z')

    async function runAt(ms: number, subjects: unknown, ...extra: string[]) {
      const file = join(dir, 'subjects.json')
      await writeFile(file, JSON.stringify(subjects))
      const stdout: string[] = []
      const stderr: string[] = []
      const code = await runReconcileCli(
        [
          ...args('id.localhost', file),
          '--rotation-days',
          '7',
          '--retention-tenant',
          '30',
          ...extra
        ],
        {
          stdout: (line) => stdout.push(line),
          stderr: (line) => stderr.push(line),
          now: () => new Date(T0 + ms)
        }
      )
      expect(stderr).toEqual([])
      expect(code).toBe(0)
      for (const name of NAMES) await verified(name)
      return stdout
    }

    async function verified(name: string) {
      const log = readLogFromString(
        await readFile(join(out, 'u', name, 'did.jsonl'), 'utf8')
      )
      const { did, doc, meta } = await resolveDIDFromLog(log, {
        network: 'none'
      })
      expect(meta.error, name).toBeUndefined()
      expect(meta.deactivated).toBe(false)
      expect(
        JSON.parse(await readFile(join(out, 'u', name, 'did.json'), 'utf8'))
      ).toEqual(generateParallelDidWeb(did, doc!))
      return {
        entries: log.length,
        keys: doc!.verificationMethod!.map((vm) => vm.id),
        updateKeys: meta.updateKeys
      }
    }

    async function recorded(name: string) {
      const record = JSON.parse(
        await readFile(join(keys, KEY_RECORD_FILE), 'utf8')
      ) as Record<string, { value: KeyRecordEntry }>
      return Object.values(record).find((e) => e.value.subject === name)!.value
    }

    const line = (stdout: string[], name: string) =>
      stdout.find((l) => l.split(' ')[1] === name)!

    it('mints, rotates twice, acts on a compromised key and retires a subject', async () => {
      const fixture = JSON.parse(await readFile(FIXTURE, 'utf8')) as {
        subjects: Record<string, unknown>[]
      }

      // Mint.
      await runAt(0, fixture)

      // Two rotations of the scheduled tenants: publish, move the alias an
      // hour later, delete the old private key a day after that.
      for (const week of [1, 2]) {
        const start = week * 7 * DAY + (week - 1) * 2 * 3_600_000
        const published = await runAt(start, fixture)
        expect(line(published, 'qa')).toMatch(
          /^updated qa .* \(key-created, log-updated\)$/
        )
        expect(line(published, 'registry')).toMatch(/^unchanged registry/)
        expect(line(await runAt(start + 3_600_000, fixture), 'qa')).toMatch(
          /\(alias-moved\)$/
        )
        expect(
          line(await runAt(start + 3_600_000 + DAY, fixture), 'qa')
        ).toMatch(/\(deletion-scheduled\)$/)
      }
      expect(await verified('qa')).toMatchObject({ entries: 3 })
      expect((await verified('qa')).keys).toHaveLength(3)
      expect(await verified('registry')).toMatchObject({ entries: 1 })

      // Compromise test's current signing key.
      const test = await recorded('test')
      const suspect = test.keys.find(
        (k) => k.role === 'signing' && k.status === 'current'
      )!
      const compromised = {
        subjects: fixture.subjects.map((s) =>
          s.name === 'test'
            ? { ...s, compromised: [suspect.verificationMethodId] }
            : s
        )
      }
      const marked = await runAt(20 * DAY, compromised)
      expect(line(marked, 'test')).toMatch(
        /\(compromise-marked, key-created, log-updated, alias-moved, deletion-scheduled\)$/
      )
      const afterCompromise = await verified('test')
      expect(afterCompromise.entries).toBe(4)
      expect(afterCompromise.keys).not.toContain(suspect.verificationMethodId)

      // Retire qa: its log is kept as it was, and never deactivated.
      const before = await verified('qa')
      const retired = {
        subjects: compromised.subjects.map((s) =>
          s.name === 'qa' ? { ...s, retired: true } : s
        )
      }
      expect(line(await runAt(21 * DAY, retired), 'qa')).toMatch(
        /\(retired, deletion-scheduled\)$/
      )
      expect(await verified('qa')).toEqual(before)
      expect(
        (await recorded('qa')).keys.filter(
          (k) => k.role === 'signing' && k.deletionScheduled === undefined
        )
      ).toEqual([])

      // Past 30 days' retention test's two rotated-out keys leave its log,
      // in the entry that also adds its next rotation's key; retired qa's
      // log stays as it was.
      const later = await runAt(50 * DAY, retired)
      expect(line(later, 'qa')).toMatch(/^unchanged qa/)
      expect(await verified('qa')).toEqual(before)
      const testNow = await recorded('test')
      expect(
        testNow.keys.filter((k) => k.role === 'signing' && k.removed)
      ).toHaveLength(3)
      expect((await verified('test')).keys).toEqual(
        testNow.keys
          .filter(
            (k) =>
              k.role === 'signing' &&
              (k.status === 'current' || k.status === 'pending')
          )
          .map((k) => k.verificationMethodId)
      )

      // And then nothing is due.
      const quiet = await runAt(50 * DAY, retired)
      expect(quiet.map((l) => l.split(' ')[0])).toEqual([
        'unchanged',
        'unchanged',
        'unchanged'
      ])
    })
  })
})
