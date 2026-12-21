import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseSubjectsFile } from '../../src/core/subjects.js'
import {
  dueKey,
  dueTimes,
  oldestDue,
  parseDueKey,
  pendingWork
} from '../../src/writer/due.js'
import { lifecyclePolicy } from '../../src/core/lifecycle.js'
import { createLogger, describeError } from '../../src/writer/logger.js'
import { readSettings, SETTING_NAMES } from '../../src/writer/settings.js'
import {
  readSubjectsFile,
  SubjectsFileRefusedError
} from '../../src/writer/subjects-file.js'
import { ENV, ROLE } from './helpers.js'

describe('settings', () => {
  it('reads every setting', () => {
    const result = readSettings(ENV)
    expect(result).toEqual({
      ok: true,
      settings: {
        environment: 'test',
        idHost: 'id.test.dccommons.org',
        bucketName: ENV.BUCKET_NAME,
        keyRecordTableName: ENV.KEY_RECORD_TABLE_NAME,
        distributionIdParameter: '/dcc/test/dcc-did-host/distribution-id',
        kmsAliasPrefix: 'alias/dcc-did-host/test/',
        writerRoleArn: ROLE('writer'),
        signerRoles: { qa: ROLE('qa-signer'), test: ROLE('test-signer') },
        rotationDays: 7,
        oldKeyRetentionDays: { tenant: 30, registry: 'forever' },
        build: { repo: 'dcc-did-host', sha: 'a'.repeat(40) }
      }
    })
  })

  it('takes an empty SIGNER_ROLES', () => {
    expect(readSettings({ ...ENV, SIGNER_ROLES: '{}' })).toMatchObject({
      ok: true
    })
  })

  it('refuses a signer role in another account than the writer’s', () => {
    const result = readSettings({
      ...ENV,
      SIGNER_ROLES: JSON.stringify({ qa: 'arn:aws:iam::999999999999:role/qa' })
    })
    expect(result).toEqual({
      ok: false,
      problems: [
        {
          name: 'SIGNER_ROLES',
          problem: "has a role outside WRITER_ROLE_ARN's account"
        }
      ]
    })
  })

  it('has no defaults: each setting missing is reported by name', () => {
    for (const name of SETTING_NAMES) {
      const result = readSettings({ ...ENV, [name]: undefined })
      expect(result).toEqual({
        ok: false,
        problems: [{ name, problem: 'is not set' }]
      })
      expect(readSettings({ ...ENV, [name]: '' })).toMatchObject({ ok: false })
    }
  })

  it('reports every problem at once, and never throws', () => {
    const result = readSettings({})
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.problems.map((p) => p.name)).toEqual([...SETTING_NAMES])
    }
  })

  it.each([
    ['ENVIRONMENT', 'Staging'],
    ['ID_HOST', 'https://id.example.org'],
    ['DISTRIBUTION_ID_PARAMETER', 'dcc/no-slash'],
    ['KMS_ALIAS_PREFIX', 'alias/dcc-did-host/test'],
    ['WRITER_ROLE_ARN', 'arn:aws:iam::123:user/x'],
    ['SIGNER_ROLES', '[]'],
    ['SIGNER_ROLES', '{"Upper":"arn:aws:iam::111122223333:role/x"}'],
    ['SIGNER_ROLES', '{"qa":"nope"}'],
    ['SIGNER_ROLES', 'not json'],
    ['ROTATION_DAYS', '0'],
    ['ROTATION_DAYS', '1.5'],
    ['OLD_KEY_RETENTION_DAYS_TENANT', 'never'],
    ['OLD_KEY_RETENTION_DAYS_REGISTRY', '-1'],
    // Registry DIDs keep old public keys for ever in every environment.
    ['OLD_KEY_RETENTION_DAYS_REGISTRY', '30'],
    ['BUILD_SHA', 'abc123']
  ])('refuses %s = %s', (name, value) => {
    const result = readSettings({ ...ENV, [name]: value })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.problems.map((p) => p.name)).toEqual([name])
      expect(JSON.stringify(result.problems)).not.toContain(
        value === '' ? '\0' : value
      )
    }
  })
})

describe('the due times', () => {
  const subjects = parseSubjectsFile({
    subjects: [
      { name: 'a', kind: 'tenant', rotate: 'scheduled', signerTag: 'a' },
      { name: 'b', kind: 'tenant', rotate: 'scheduled', signerTag: 'b' },
      {
        name: 'c',
        kind: 'tenant',
        rotate: 'scheduled',
        signerTag: 'c',
        retired: true
      },
      { name: 'd', kind: 'tenant', rotate: 'scheduled', signerTag: 'd' }
    ]
  })

  const policy = lifecyclePolicy({ rotationDays: 7 }, 300)

  it('finds the mints still due', () => {
    expect(
      pendingWork(
        subjects,
        [
          { did: 'did:1', subject: 'a', keys: [] },
          {
            did: 'did:2',
            subject: 'b',
            keys: [],
            minting: true,
            created: '2026-12-01T00:00:00Z'
          }
        ],
        policy,
        new Date('2026-12-18T00:00:00Z')
      )
    ).toEqual([{ key: 'b', since: '2026-12-01T00:00:00Z' }, { key: 'd' }])
  })

  it('finds lifecycle work still due, keyed by subject and action', () => {
    expect(
      pendingWork(
        subjects,
        [
          {
            did: 'did:1',
            subject: 'a',
            created: '2026-12-01T00:00:00Z',
            keys: [
              {
                ref: 's1',
                role: 'signing',
                status: 'current',
                verificationMethodId: 'did:1#z6Mk1'
              }
            ]
          },
          { did: 'did:3', subject: 'c', keys: [] },
          { did: 'did:4', subject: 'd', keys: [] }
        ],
        policy,
        new Date('2026-12-18T00:00:00Z')
      )
    ).toEqual([
      { key: 'a:rotate', since: '2026-12-08T00:00:00.000Z' },
      { key: 'b' },
      { key: 'c:retire' }
    ])
    expect(dueKey('qa', 'mint')).toBe('qa')
    expect(parseDueKey('qa')).toEqual({ subject: 'qa', action: 'mint' })
    expect(parseDueKey('qa:move-alias')).toEqual({
      subject: 'qa',
      action: 'move-alias'
    })
  })

  it('counts work due for several keys from the earliest of them', () => {
    const retired = (ref: string, at: string) => ({
      ref,
      role: 'signing' as const,
      status: 'retired' as const,
      verificationMethodId: `did:1#z6Mk${ref}`,
      retired: at
    })
    expect(
      pendingWork(
        { subjects: [subjects.subjects[0]!] },
        [
          {
            did: 'did:1',
            subject: 'a',
            created: '2026-12-10T00:00:00Z',
            keys: [
              retired('s2', '2026-12-12T00:00:00.000Z'),
              retired('s1', '2026-12-11T00:00:00.000Z'),
              {
                ref: 's3',
                role: 'signing',
                status: 'current',
                verificationMethodId: 'did:1#z6Mks3',
                activated: '2026-12-12T00:00:00.000Z'
              }
            ]
          }
        ],
        policy,
        new Date('2026-12-18T00:00:00Z')
      )
    ).toEqual([{ key: 'a:delete-key', since: '2026-12-12T00:00:00.000Z' }])
  })

  it('keeps the earliest time known for a subject, and drops the rest', () => {
    const now = new Date('2026-12-18T00:00:00Z')
    expect(
      dueTimes(
        { a: '2026-12-17T00:00:00Z', gone: '2026-12-01T00:00:00Z' },
        [
          { key: 'a' },
          { key: 'b', since: '2026-12-16T00:00:00Z' },
          { key: 'c' }
        ],
        now
      )
    ).toEqual({
      a: '2026-12-17T00:00:00Z',
      b: '2026-12-16T00:00:00Z',
      c: now.toISOString()
    })
  })

  it('names the oldest', () => {
    const now = new Date('2026-12-18T00:00:00Z')
    expect(oldestDue({}, now)).toBeUndefined()
    expect(
      oldestDue({ a: '2026-12-17T00:00:00Z', b: '2026-12-16T00:00:00Z' }, now)
    ).toEqual({ key: 'b', seconds: 2 * 86400 })
  })
})

describe('the logger', () => {
  const at = new Date('2026-12-18T12:00:00.000Z')

  it('writes one JSON line with timestamp, level, event and fields', () => {
    const lines: string[] = []
    const log = createLogger({ write: (l) => lines.push(l), now: () => at })
    log.warn('SOMETHING_ODD', { count: 2 })
    expect(JSON.parse(lines[0]!)).toEqual({
      timestamp: '2026-12-18T12:00:00.000Z',
      level: 'WARN',
      event: 'SOMETHING_ODD',
      count: 2
    })
  })

  it('does not let a field overwrite the fixed keys', () => {
    const lines: string[] = []
    const log = createLogger({ write: (l) => lines.push(l), now: () => at })
    log.info('REAL', { event: 'FAKE', level: 'DEBUG' })
    expect(JSON.parse(lines[0]!)).toMatchObject({
      event: 'REAL',
      level: 'INFO'
    })
  })

  it('replaces address-shaped text and logs errors by name and message only', () => {
    const lines: string[] = []
    const log = createLogger({ write: (l) => lines.push(l), now: () => at })
    const error = Object.assign(new Error('could not mail pat@example.org'), {
      secretField: 'do-not-log'
    })
    log.error('FAILED', describeError(error))
    expect(lines[0]).not.toContain('pat@example.org')
    expect(lines[0]).not.toContain('do-not-log')
    expect(JSON.parse(lines[0]!)).toMatchObject({
      errorName: 'Error',
      errorMessage: 'could not mail [an address]'
    })
  })
})

describe('reading the subjects file shipped in the build', () => {
  let root: string
  const body = JSON.stringify({
    subjects: [
      { name: 'qa', kind: 'tenant', rotate: 'scheduled', signerTag: 'qa' }
    ]
  })
  const sha = createHash('sha256').update(body).digest('hex')

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dcc-did-host-build-'))
    await mkdir(join(root, 'dcc-platform'))
    await writeFile(join(root, 'dcc-platform', 'subjects.json'), body)
    await writeFile(join(root, 'outside.json'), body)
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('reads a file whose hash matches', async () => {
    expect(
      (await readSubjectsFile(root, 'dcc-platform/subjects.json', sha)).subjects
    ).toHaveLength(1)
  })

  it('refuses a file whose hash differs from the event’s', async () => {
    await expect(
      readSubjectsFile(root, 'dcc-platform/subjects.json', 'b'.repeat(64))
    ).rejects.toThrow(/has SHA-256 .* not the b{64} the deploy named/)
  })

  it('refuses a malformed hash, a missing file and a path outside the build', async () => {
    await expect(
      readSubjectsFile(root, 'dcc-platform/subjects.json', 'ABC')
    ).rejects.toBeInstanceOf(SubjectsFileRefusedError)
    await expect(
      readSubjectsFile(root, 'dcc-platform/none.json', sha)
    ).rejects.toThrow(/no subjects file/)
    await expect(
      readSubjectsFile(join(root, 'dcc-platform'), '../outside.json', sha)
    ).rejects.toThrow(/inside the build/)
    await expect(readSubjectsFile(root, '/etc/passwd', sha)).rejects.toThrow(
      /inside the build/
    )
  })

  it('refuses a file that is not a valid subjects file', async () => {
    const bad = '{"subjects":[{"name":"Qa"}]}'
    await writeFile(join(root, 'dcc-platform', 'subjects.json'), bad)
    await expect(
      readSubjectsFile(
        root,
        'dcc-platform/subjects.json',
        createHash('sha256').update(bad).digest('hex')
      )
    ).rejects.toThrow(/Invalid subjects file/)
  })
})
