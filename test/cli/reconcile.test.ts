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
})
