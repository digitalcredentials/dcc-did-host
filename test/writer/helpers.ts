import { createHash } from 'node:crypto'
import { vi } from 'vitest'
import { MemoryKeyRecord } from '../../src/adapters/local/index.js'
import type { ReconcileResult } from '../../src/core/reconcile.js'
import {
  parseSubjectsFile,
  type SubjectsFile
} from '../../src/core/subjects.js'
import {
  createHandler,
  type InvocationContext,
  type WriterAws,
  type WriterDeps
} from '../../src/writer/handler.js'
import { createLogger } from '../../src/writer/logger.js'
import type {
  DueSince,
  DueTimesPort,
  LeasePort
} from '../../src/writer/ports.js'
import type { ReconcilerLike } from '../../src/writer/run.js'
import { readSettings } from '../../src/writer/settings.js'

export const ROLE = (name: string) =>
  `arn:aws:iam::111122223333:role/dcc-workload/${name}`

export const ENV: Record<string, string> = {
  ENVIRONMENT: 'test',
  ID_HOST: 'id.test.dccommons.org',
  BUCKET_NAME: 'dcc-test-dcc-did-host-111122223333',
  KEY_RECORD_TABLE_NAME: 'dcc-test-dcc-did-host-key-record',
  DISTRIBUTION_ID_PARAMETER: '/dcc/test/dcc-did-host/distribution-id',
  KMS_ALIAS_PREFIX: 'alias/dcc-did-host/test/',
  WRITER_ROLE_ARN: ROLE('writer'),
  SIGNER_ROLES: JSON.stringify({
    qa: ROLE('qa-signer'),
    test: ROLE('test-signer')
  }),
  ROTATION_DAYS: '7',
  OLD_KEY_RETENTION_DAYS_TENANT: '30',
  OLD_KEY_RETENTION_DAYS_REGISTRY: 'forever',
  BUILD_REPO: 'dcc-did-host',
  BUILD_SHA: 'a'.repeat(40)
}

export const SUBJECTS: SubjectsFile = parseSubjectsFile({
  subjects: [
    { name: 'qa', kind: 'tenant', rotate: 'scheduled', signerTag: 'qa' },
    { name: 'test', kind: 'tenant', rotate: 'scheduled', signerTag: 'test' }
  ]
})

export const SUBJECTS_SHA = createHash('sha256')
  .update('subjects')
  .digest('hex')
export const SUBJECTS_PATH = 'dcc-platform/subjects.json'

export const NOW = new Date('2026-12-18T12:00:00.000Z')

/** A lease in memory with a clock: held until it expires or is released. */
export class MemoryLease implements LeasePort {
  holder: { owner: string; expiresAt: number } | undefined
  readonly acquired: string[] = []
  readonly released: string[] = []

  async tryAcquire(owner: string, now: Date, expiresAt: Date) {
    if (this.holder !== undefined && this.holder.expiresAt >= now.getTime()) {
      return false
    }
    this.holder = { owner, expiresAt: expiresAt.getTime() }
    this.acquired.push(owner)
    return true
  }

  async release(owner: string) {
    this.released.push(owner)
    if (this.holder?.owner === owner) this.holder = undefined
  }
}

export class MemoryDueTimes implements DueTimesPort {
  since: DueSince = {}
  writes = 0

  async read() {
    return { ...this.since }
  }

  async write(since: DueSince) {
    this.writes += 1
    this.since = { ...since }
  }
}

export function context(
  remainingMs = 300_000,
  awsRequestId = 'request-1'
): InvocationContext & { remaining: number } {
  const state = {
    remaining: remainingMs,
    awsRequestId,
    getRemainingTimeInMillis: () => state.remaining
  }
  return state
}

export function okResult(
  names: string[] = SUBJECTS.subjects.map((s) => s.name)
): ReconcileResult {
  return {
    subjects: names.map((name) => ({ name, action: 'minted' as const }))
  }
}

export interface Setup {
  handler: ReturnType<typeof createHandler>
  deps: WriterDeps
  aws: WriterAws
  lease: MemoryLease
  due: MemoryDueTimes
  keyRecord: MemoryKeyRecord
  reconcile: ReturnType<typeof vi.fn<ReconcilerLike['reconcile']>>
  respond: ReturnType<
    typeof vi.fn<(url: string, body: string) => Promise<void>>
  >
  sleep: ReturnType<typeof vi.fn<(ms: number) => Promise<void>>>
  readSubjects: ReturnType<typeof vi.fn<WriterDeps['readSubjects']>>
  health: {
    keyRecordTable: ReturnType<typeof vi.fn>
    bucket: ReturnType<typeof vi.fn>
  }
  clock: { now: Date }
  lines(): Record<string, unknown>[]
  events(): string[]
}

/** The writer over mocked adapters: nothing here touches AWS. */
export function setup(
  options: {
    env?: Record<string, string | undefined>
    subjects?: SubjectsFile
    reconcile?: ReconcilerLike['reconcile']
  } = {}
): Setup {
  const written: string[] = []
  const clock = { now: NOW }
  const lease = new MemoryLease()
  const due = new MemoryDueTimes()
  const keyRecord = new MemoryKeyRecord()
  const reconcile = vi.fn<ReconcilerLike['reconcile']>(
    options.reconcile ?? (async () => okResult())
  )
  const respond = vi.fn<(url: string, body: string) => Promise<void>>(
    async () => undefined
  )
  const sleep = vi.fn<(ms: number) => Promise<void>>(async () => undefined)
  const readSubjects = vi.fn<WriterDeps['readSubjects']>(
    async () => options.subjects ?? SUBJECTS
  )
  const health = {
    keyRecordTable: vi.fn(async () => undefined),
    bucket: vi.fn(async () => undefined)
  }
  const aws: WriterAws = {
    lease,
    dueTimes: due,
    keyRecord,
    health,
    reconciler: async () => ({ reconcile })
  }
  const deps: WriterDeps = {
    settings: readSettings(options.env ?? ENV),
    log: createLogger({
      write: (line) => written.push(line),
      now: () => clock.now
    }),
    now: () => clock.now,
    sleep,
    readSubjects,
    respond,
    aws: () => aws
  }
  return {
    handler: createHandler(deps),
    deps,
    aws,
    lease,
    due,
    keyRecord,
    reconcile,
    respond,
    sleep,
    readSubjects,
    health,
    clock,
    lines: () =>
      written.map((line) => JSON.parse(line) as Record<string, unknown>),
    events: () =>
      written.map((line) => (JSON.parse(line) as { event: string }).event)
  }
}

export function customResourceEvent(
  requestType: 'Create' | 'Update' | 'Delete',
  properties: Record<string, unknown> = {
    SubjectsFile: SUBJECTS_PATH,
    SubjectsSha256: SUBJECTS_SHA,
    BuildSha: 'a'.repeat(40)
  }
) {
  return {
    RequestType: requestType,
    ResponseURL:
      'https://cloudformation-custom-resource-response.example/signed',
    StackId: 'arn:aws:cloudformation:us-east-1:111122223333:stack/s/1',
    RequestId: 'cfn-request-1',
    LogicalResourceId: 'Reconcile',
    ...(requestType === 'Create'
      ? {}
      : { PhysicalResourceId: 'reconcile-Reconcile' }),
    ResourceProperties: { ServiceToken: 'arn', ...properties }
  }
}

export const scheduleEvent = {
  kind: 'schedule',
  subjectsFile: SUBJECTS_PATH,
  subjectsSha256: SUBJECTS_SHA
}

/** What CloudFormation was told: the one response body. */
export function sentResponse(s: Setup) {
  expectOne(s.respond.mock.calls.length)
  return JSON.parse(s.respond.mock.calls[0]![1]) as {
    Status: string
    Reason: string
    PhysicalResourceId: string
    Data?: Record<string, string>
  }
}

function expectOne(count: number) {
  if (count !== 1)
    throw new Error(`expected one response to CloudFormation, got ${count}`)
}
