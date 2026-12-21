import {
  CloudFrontClient,
  CreateInvalidationCommand
} from '@aws-sdk/client-cloudfront'
import { DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb'
import {
  CreateAliasCommand,
  CreateKeyCommand,
  GetPublicKeyCommand,
  KMSClient,
  ScheduleKeyDeletionCommand,
  SignCommand,
  TagResourceCommand,
  UpdateAliasCommand
} from '@aws-sdk/client-kms'
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CloudFrontCache,
  DynamoDbKeyRecord,
  keyPolicy,
  KmsKeys,
  S3PublishedFiles
} from '../../../src/adapters/aws/index.js'
import { UnknownKeyError } from '../../../src/core/errors.js'
import type { KeyRecordEntry } from '../../../src/core/ports.js'
import { Reconciler } from '../../../src/core/reconcile.js'
import { parseLog, resolveLog } from '../../../src/core/webvh.js'
import { cacheSuite } from '../../ports/cache.suite.js'
import { keyRecordSuite } from '../../ports/key-record.suite.js'
import { keysSuite } from '../../ports/keys.suite.js'
import { publishedFilesSuite } from '../../ports/published-files.suite.js'
import { fakeCloudFront, fakeDynamoDb, fakeKms, fakeS3 } from './fakes.js'

const BUCKET = 'dcc-test-dcc-did-host-111122223333'
const TABLE = 'dcc-test-dcc-did-host-key-record'
const DISTRIBUTION = 'E2EXAMPLE'
const ALIAS_PREFIX = 'alias/dcc-did-host/test/'

const s3Files = () =>
  new S3PublishedFiles({ client: new S3Client({}), bucket: BUCKET })
const dynamoDbRecord = () =>
  new DynamoDbKeyRecord({ client: new DynamoDBClient({}), tableName: TABLE })
const cloudFrontCache = () =>
  new CloudFrontCache({
    client: new CloudFrontClient({}),
    distributionId: DISTRIBUTION
  })
const WRITER = 'arn:aws:iam::111122223333:role/dcc-test-dcc-did-host-writer'
const QA_SIGNER = 'arn:aws:iam::111122223333:role/dcc-test-exchange-qa-signer'
const TEST_SIGNER =
  'arn:aws:iam::111122223333:role/dcc-test-exchange-test-signer'
const SIGNER_ROLES = { qa: QA_SIGNER, test: TEST_SIGNER }
const kmsKeys = () =>
  new KmsKeys({
    client: new KMSClient({}),
    aliasPrefix: ALIAS_PREFIX,
    writerRoleArn: WRITER,
    signerRoles: SIGNER_ROLES
  })

publishedFilesSuite('S3PublishedFiles (mocked S3)', async () => {
  const { mock } = fakeS3()
  return {
    port: s3Files(),
    reopen: s3Files,
    cleanup: async () => mock.restore()
  }
})

keyRecordSuite('DynamoDbKeyRecord (mocked DynamoDB)', async () => {
  const { mock } = fakeDynamoDb()
  return {
    port: dynamoDbRecord(),
    reopen: dynamoDbRecord,
    cleanup: async () => mock.restore()
  }
})

describe('CloudFrontCache (mocked CloudFront)', () => {
  let fake: ReturnType<typeof fakeCloudFront>
  beforeEach(() => {
    fake = fakeCloudFront()
  })
  afterEach(() => {
    fake.mock.restore()
  })

  cacheSuite('CloudFrontCache (mocked CloudFront)', async () =>
    cloudFrontCache()
  )

  it('makes one invalidation of exactly the paths given', async () => {
    await cloudFrontCache().invalidate(['u/qa/did.jsonl', 'u/qa/did.json'])
    const calls = fake.mock.commandCalls(CreateInvalidationCommand)
    expect(calls).toHaveLength(1)
    const input = calls[0]!.args[0].input
    expect(input.DistributionId).toBe(DISTRIBUTION)
    expect(input.InvalidationBatch?.Paths).toEqual({
      Quantity: 2,
      Items: ['/u/qa/did.jsonl', '/u/qa/did.json']
    })
    expect(input.InvalidationBatch?.CallerReference).toMatch(/\S/)
  })

  it('makes none for no paths, and none for a path it refuses', async () => {
    await cloudFrontCache().invalidate([])
    await expect(
      cloudFrontCache().invalidate(['u/qa/did.json', 'u/../x'])
    ).rejects.toThrow()
    expect(fake.mock.commandCalls(CreateInvalidationCommand)).toHaveLength(0)
  })

  it('never sends a wildcard, and encodes what a URL path must', async () => {
    await cloudFrontCache().invalidate([
      'u/*/did.json',
      'u/a b/did.json',
      'u/a b/did.json'
    ])
    expect(
      fake.mock.commandCalls(CreateInvalidationCommand)[0]!.args[0].input
        .InvalidationBatch?.Paths?.Items
    ).toEqual(['/u/%2A/did.json', '/u/a%20b/did.json'])
  })
})

keysSuite('KmsKeys (mocked KMS)', async () => {
  const { mock } = fakeKms()
  return {
    port: kmsKeys(),
    reopen: kmsKeys,
    cleanup: async () => mock.restore()
  }
})

describe('S3PublishedFiles object settings', () => {
  let fake: ReturnType<typeof fakeS3>
  beforeEach(() => {
    fake = fakeS3()
  })
  afterEach(() => {
    fake.mock.restore()
  })

  it('writes the media type, Cache-Control and the condition', async () => {
    const files = s3Files()
    const v1 = await files.put('u/qa/did.json', '{}', {
      contentType: 'application/did+json',
      expectedVersion: null
    })
    await files.put('u/qa/did.json', '{"a":1}', {
      contentType: 'application/did+json',
      expectedVersion: v1
    })
    const inputs = fake.mock
      .commandCalls(PutObjectCommand)
      .map((call) => call.args[0].input)
    expect(inputs[0]).toMatchObject({
      Bucket: BUCKET,
      Key: 'u/qa/did.json',
      ContentType: 'application/did+json',
      CacheControl: 'max-age=300',
      IfNoneMatch: '*'
    })
    expect(inputs[0]).not.toHaveProperty('IfMatch')
    expect(inputs[1]).toMatchObject({ IfMatch: v1 })
    expect(inputs[1]).not.toHaveProperty('IfNoneMatch')
    expect(fake.objects.get('u/qa/did.json')).toMatchObject({
      contentType: 'application/did+json',
      cacheControl: 'max-age=300'
    })
  })

  it('takes another Cache-Control', async () => {
    await new S3PublishedFiles({
      client: new S3Client({}),
      bucket: BUCKET,
      cacheControl: 'max-age=60'
    }).put('u/qa/did.jsonl', 'x', {
      contentType: 'text/jsonl',
      expectedVersion: null
    })
    expect(fake.objects.get('u/qa/did.jsonl')?.cacheControl).toBe('max-age=60')
  })
})

describe('DynamoDbKeyRecord items', () => {
  let fake: ReturnType<typeof fakeDynamoDb>
  beforeEach(() => {
    fake = fakeDynamoDb()
  })
  afterEach(() => {
    fake.mock.restore()
  })

  const minting: KeyRecordEntry = {
    did: 'did:webvh:QmSCID:id.staging.dccommons.org:u:qa',
    subject: 'qa',
    keys: [
      {
        ref: 'arn:aws:kms:us-east-1:111122223333:key/u',
        role: 'update',
        status: 'current'
      }
    ],
    created: '2026-12-17T12:00:00Z',
    minting: true
  }

  it('stores an entry by DID, with its type and a numeric version', async () => {
    const version = await dynamoDbRecord().put(minting, null)
    expect(version).toBe('1')
    const item = fake.items.get(minting.did)!
    expect(item.pk).toEqual({ S: minting.did })
    expect(item.type).toEqual({ S: 'key-record' })
    expect(item.version).toEqual({ N: '1' })
    expect(item.entry?.M?.minting).toEqual({ BOOL: true })
    const input = fake.mock.commandCalls(PutItemCommand)[0]!.args[0].input
    expect(input.ConditionExpression).toBe('attribute_not_exists(pk)')
  })

  it('round-trips created and minting, and their absence', async () => {
    const record = dynamoDbRecord()
    const v1 = await record.put(minting, null)
    expect((await record.get(minting.did))?.value).toEqual(minting)
    const { minting: _done, ...finished } = minting
    await record.put(finished, v1)
    const read = await record.get(minting.did)
    expect(read?.value).toEqual(finished)
    expect(read?.value).not.toHaveProperty('minting')
  })

  it('lists key records only, not other rows in the table', async () => {
    fake.items.set('lease', { pk: { S: 'lease' }, holder: { S: 'run-1' } })
    await dynamoDbRecord().put(minting, null)
    expect((await dynamoDbRecord().list()).map((e) => e.value.did)).toEqual([
      minting.did
    ])
  })

  it('refuses to overwrite another kind of row', async () => {
    fake.items.set('lease', { pk: { S: 'lease' }, holder: { S: 'run-1' } })
    await expect(
      dynamoDbRecord().put({ did: 'lease', subject: 'x', keys: [] }, null)
    ).rejects.toThrow(/Version conflict/)
  })
})

describe('KmsKeys calls', () => {
  let fake: ReturnType<typeof fakeKms>
  beforeEach(() => {
    fake = fakeKms()
  })
  afterEach(() => {
    fake.mock.restore()
  })

  it('makes Ed25519 signing keys of KMS origin, tagged with role and signer', async () => {
    const keys = kmsKeys()
    const update = await keys.createKey({ role: 'update' })
    const signing = await keys.createKey({ role: 'signing', signerTag: 'qa' })
    const inputs = fake.mock
      .commandCalls(CreateKeyCommand)
      .map((call) => call.args[0].input)
    for (const input of inputs) {
      expect(input).toMatchObject({
        KeySpec: 'ECC_NIST_EDWARDS25519',
        KeyUsage: 'SIGN_VERIFY',
        Origin: 'AWS_KMS'
      })
      expect(input).not.toHaveProperty('BypassPolicyLockoutSafetyCheck')
    }
    expect(Object.fromEntries(fake.keys.get(update.ref)!.tags)).toEqual({
      'dcc:role': 'update'
    })
    expect(Object.fromEntries(fake.keys.get(signing.ref)!.tags)).toEqual({
      'dcc:role': 'signing',
      'dcc:signer': 'qa'
    })
    expect(update.ref).toMatch(/^arn:aws:kms:/)
  })

  it('states key spec, usage and origin, as the writer role requires', async () => {
    const keys = kmsKeys()
    await keys.createKey({ role: 'update' })
    await keys.createKey({ role: 'signing', signerTag: 'qa' })
    for (const call of fake.mock.commandCalls(CreateKeyCommand)) {
      const input = call.args[0].input
      expect(input.KeySpec).toBe('ECC_NIST_EDWARDS25519')
      expect(input.KeyUsage).toBe('SIGN_VERIFY')
      expect(input.Origin).toBe('AWS_KMS')
      expect(input.BypassPolicyLockoutSafetyCheck).not.toBe(true)
    }
  })

  it('has a fake that refuses what the writer role may not create', async () => {
    const client = new KMSClient({})
    const allowed = {
      KeySpec: 'ECC_NIST_EDWARDS25519',
      KeyUsage: 'SIGN_VERIFY',
      Origin: 'AWS_KMS'
    } as const
    for (const input of [
      { KeySpec: allowed.KeySpec, KeyUsage: allowed.KeyUsage },
      { KeyUsage: allowed.KeyUsage, Origin: allowed.Origin },
      { KeySpec: allowed.KeySpec, Origin: allowed.Origin },
      { ...allowed, BypassPolicyLockoutSafetyCheck: true }
    ]) {
      await expect(
        client.send(new CreateKeyCommand(input))
      ).rejects.toMatchObject({ name: 'AccessDeniedException' })
    }
    expect(
      (await client.send(new CreateKeyCommand(allowed))).KeyMetadata?.Arn
    ).toMatch(/^arn:aws:kms:/)
  })

  it('tags a key with its DID', async () => {
    const keys = kmsKeys()
    const key = await keys.createKey({ role: 'update' })
    await keys.tagKey(key.ref, 'did:webvh:QmSCID:id.localhost:u:qa')
    expect(fake.keys.get(key.ref)!.tags.get('dcc:did')).toBe(
      'did:webvh:QmSCID:id.localhost:u:qa'
    )
  })

  it('is refused a second DID tag, as the writer role is', async () => {
    const keys = kmsKeys()
    const key = await keys.createKey({ role: 'update' })
    await keys.tagKey(key.ref, 'did:webvh:QmSCID:id.localhost:u:qa')
    for (const did of [
      'did:webvh:QmSCID:id.localhost:u:qa',
      'did:webvh:QmOther:id.localhost:u:test'
    ]) {
      await expect(keys.tagKey(key.ref, did)).rejects.toMatchObject({
        name: 'AccessDeniedException'
      })
    }
    expect(fake.keys.get(key.ref)!.tags.get('dcc:did')).toBe(
      'did:webvh:QmSCID:id.localhost:u:qa'
    )
    expect(fake.mock.commandCalls(TagResourceCommand)).toHaveLength(3)
  })

  it('signs pure Ed25519 over the raw message', async () => {
    const keys = kmsKeys()
    const key = await keys.createKey({ role: 'update' })
    await keys.sign(key.ref, new Uint8Array(64))
    expect(fake.mock.commandCalls(SignCommand)[0]!.args[0].input).toMatchObject(
      {
        KeyId: key.ref,
        MessageType: 'RAW',
        SigningAlgorithm: 'ED25519_SHA_512'
      }
    )
  })

  it('names aliases under the prefix', async () => {
    const keys = kmsKeys()
    const key = await keys.createKey({ role: 'signing', signerTag: 'qa' })
    await keys.moveAlias('qa', key.ref)
    expect([...fake.aliases]).toEqual([['alias/dcc-did-host/test/qa', key.ref]])
    await expect(keys.moveAlias('Q/A', key.ref)).rejects.toThrow(/alias/)
    await expect(keys.resolveAlias('../qa')).rejects.toThrow(/alias/)
  })

  it('moves an alias another writer created first', async () => {
    const keys = kmsKeys()
    const first = await keys.createKey({ role: 'signing', signerTag: 'qa' })
    const second = await keys.createKey({ role: 'signing', signerTag: 'qa' })
    // The alias appears between this writer's UpdateAlias and CreateAlias.
    let raced = false
    fake.mock.on(UpdateAliasCommand).callsFake(({ AliasName, TargetKeyId }) => {
      if (!raced) {
        raced = true
        fake.aliases.set(AliasName, first.ref)
        throw Object.assign(new Error('Alias is not found.'), {
          name: 'NotFoundException'
        })
      }
      fake.aliases.set(AliasName, TargetKeyId)
      return {}
    })
    await keys.moveAlias('qa', second.ref)
    expect(fake.aliases.get('alias/dcc-did-host/test/qa')).toBe(second.ref)
    expect(fake.mock.commandCalls(CreateAliasCommand)).toHaveLength(1)
  })

  it('schedules deletion with the configured window', async () => {
    const keys = new KmsKeys({
      client: new KMSClient({}),
      aliasPrefix: ALIAS_PREFIX,
      writerRoleArn: WRITER,
      signerRoles: SIGNER_ROLES,
      deletionWindowDays: 7
    })
    const key = await keys.createKey({ role: 'signing', signerTag: 'qa' })
    await keys.scheduleDeletion(key.ref)
    expect(
      fake.mock.commandCalls(ScheduleKeyDeletionCommand)[0]!.args[0].input
        .PendingWindowInDays
    ).toBe(7)
    expect(fake.keys.get(key.ref)!.state).toBe('PendingDeletion')
  })

  it('refuses a bad alias prefix, deletion window or role', () => {
    const good = {
      client: new KMSClient({}),
      aliasPrefix: ALIAS_PREFIX,
      writerRoleArn: WRITER,
      signerRoles: SIGNER_ROLES
    }
    expect(() => new KmsKeys(good)).not.toThrow()
    for (const bad of [
      { aliasPrefix: 'alias/dcc-did-host/test' },
      { aliasPrefix: 'dcc-did-host/test/' },
      { deletionWindowDays: 6 },
      { writerRoleArn: 'arn:aws:iam::111122223333:user/someone' },
      { writerRoleArn: 'dcc-test-dcc-did-host-writer' },
      { signerRoles: { qa: 'arn:aws:iam::111122223333:root' } }
    ]) {
      expect(() => new KmsKeys({ ...good, ...bad })).toThrow()
    }
  })

  it('waits for a key it has just made to become visible', async () => {
    const keys = kmsKeys()
    fake.notYetVisible.add('GetPublicKey')
    const key = await keys.createKey({ role: 'update' })
    expect(key.publicKey).toHaveLength(32)
    expect(fake.mock.commandCalls(GetPublicKeyCommand)).toHaveLength(2)

    fake.notYetVisible.add('TagResource')
    await keys.tagKey(key.ref, 'did:webvh:QmSCID:id.localhost:u:qa')
    expect(fake.mock.commandCalls(TagResourceCommand)).toHaveLength(2)
    expect(fake.keys.get(key.ref)!.tags.get('dcc:did')).toBe(
      'did:webvh:QmSCID:id.localhost:u:qa'
    )
  })

  it('does not wait for a key it did not make', async () => {
    const made = await kmsKeys().createKey({ role: 'update' })
    const calls = fake.mock.commandCalls(GetPublicKeyCommand).length
    fake.notYetVisible.add('GetPublicKey')
    await expect(kmsKeys().getPublicKey(made.ref)).rejects.toBeInstanceOf(
      UnknownKeyError
    )
    expect(fake.mock.commandCalls(GetPublicKeyCommand)).toHaveLength(calls + 1)
  })

  it("refuses a signer role outside the writer role's account", async () => {
    const client = new KMSClient({})
    for (const elsewhere of [
      'arn:aws:iam::999988887777:role/dcc-test-exchange-qa-signer',
      'arn:aws-us-gov:iam::111122223333:role/dcc-test-exchange-qa-signer'
    ]) {
      expect(
        () =>
          new KmsKeys({
            client,
            aliasPrefix: ALIAS_PREFIX,
            writerRoleArn: WRITER,
            signerRoles: { ...SIGNER_ROLES, qa: elsewhere }
          })
      ).toThrow(/Signer role for "qa"/)
      expect(() =>
        keyPolicy({
          role: 'signing',
          writerRoleArn: WRITER,
          signerRoleArn: elsewhere
        })
      ).toThrow(/not in the writer's account/)
    }
    expect(fake.mock.commandCalls(CreateKeyCommand)).toHaveLength(0)
  })

  it('makes no signing key for a signer tag with no signer role', async () => {
    const keys = kmsKeys()
    await expect(
      keys.createKey({ role: 'signing', signerTag: 'registry-members' })
    ).rejects.toThrow(/No signer role for signer tag "registry-members"/)
    await expect(keys.createKey({ role: 'signing' })).rejects.toThrow(
      /signer tag/
    )
    expect(fake.mock.commandCalls(CreateKeyCommand)).toHaveLength(0)
  })
})

describe('KMS key policies', () => {
  let fake: ReturnType<typeof fakeKms>
  beforeEach(() => {
    fake = fakeKms()
  })
  afterEach(() => {
    fake.mock.restore()
  })

  const ACCOUNT = {
    Sid: 'AccountAdministersKeyButDoesNotSign',
    Effect: 'Allow',
    Principal: { AWS: 'arn:aws:iam::111122223333:root' },
    Action: [
      'kms:DescribeKey',
      'kms:GetPublicKey',
      'kms:GetKeyPolicy',
      'kms:PutKeyPolicy',
      'kms:ListResourceTags',
      'kms:TagResource',
      'kms:UntagResource',
      'kms:UpdateKeyDescription',
      'kms:ListGrants',
      'kms:RevokeGrant',
      'kms:ScheduleKeyDeletion',
      'kms:CancelKeyDeletion'
    ],
    Resource: '*'
  }

  it('makes an update key that only the writer signs with', async () => {
    const key = await kmsKeys().createKey({ role: 'update' })
    expect(fake.keys.get(key.ref)!.policy).toEqual({
      Version: '2012-10-17',
      Id: 'dcc-did-host-update-key',
      Statement: [
        ACCOUNT,
        {
          Sid: 'WriterManagesKey',
          Effect: 'Allow',
          Principal: { AWS: WRITER },
          Action: [
            'kms:DescribeKey',
            'kms:GetPublicKey',
            'kms:PutKeyPolicy',
            'kms:ScheduleKeyDeletion',
            'kms:Sign'
          ],
          Resource: '*'
        }
      ]
    })
  })

  it("makes a signing key that only its subject's signer role signs with", async () => {
    const key = await kmsKeys().createKey({ role: 'signing', signerTag: 'qa' })
    expect(fake.keys.get(key.ref)!.policy).toEqual({
      Version: '2012-10-17',
      Id: 'dcc-did-host-signing-key',
      Statement: [
        ACCOUNT,
        {
          Sid: 'WriterManagesKey',
          Effect: 'Allow',
          Principal: { AWS: WRITER },
          Action: [
            'kms:DescribeKey',
            'kms:GetPublicKey',
            'kms:PutKeyPolicy',
            'kms:ScheduleKeyDeletion',
            'kms:CreateAlias',
            'kms:UpdateAlias',
            'kms:DeleteAlias'
          ],
          Resource: '*'
        },
        {
          Sid: 'SignerSigns',
          Effect: 'Allow',
          Principal: { AWS: QA_SIGNER },
          Action: ['kms:Sign', 'kms:GetPublicKey', 'kms:DescribeKey'],
          Resource: '*'
        }
      ]
    })
  })

  it('lets the account and the writer change a key policy, and no signer', () => {
    for (const request of [
      { role: 'update' as const, writerRoleArn: WRITER },
      {
        role: 'signing' as const,
        writerRoleArn: WRITER,
        signerRoleArn: QA_SIGNER
      }
    ]) {
      expect(
        keyPolicy(request)
          .Statement.filter((statement) =>
            statement.Action.includes('kms:PutKeyPolicy')
          )
          .map((statement) => statement.Principal.AWS)
      ).toEqual(['arn:aws:iam::111122223333:root', WRITER])
    }
  })

  it('lets exactly one principal sign, and nobody grant', () => {
    for (const request of [
      { role: 'update' as const, writerRoleArn: WRITER },
      {
        role: 'signing' as const,
        writerRoleArn: WRITER,
        signerRoleArn: TEST_SIGNER
      }
    ]) {
      const statements = keyPolicy(request).Statement
      expect(
        statements
          .filter((statement) => statement.Action.includes('kms:Sign'))
          .map((statement) => statement.Principal.AWS)
      ).toEqual([request.role === 'update' ? WRITER : TEST_SIGNER])
      for (const statement of statements) {
        expect(statement.Effect).toBe('Allow')
        expect(statement.Action.some((action) => action.includes('*'))).toBe(
          false
        )
        expect(statement.Action).not.toContain('kms:CreateGrant')
      }
    }
  })

  it('takes the account and partition from the writer role', () => {
    const policy = keyPolicy({
      role: 'update',
      writerRoleArn:
        'arn:aws-us-gov:iam::444455556666:role/path/dcc-prod-dcc-did-host-writer'
    })
    expect(policy.Statement[0]!.Principal.AWS).toBe(
      'arn:aws-us-gov:iam::444455556666:root'
    )
  })

  it('refuses a signing key without its signer role, and an update key with one', () => {
    expect(() =>
      keyPolicy({ role: 'signing', writerRoleArn: WRITER })
    ).toThrow()
    expect(() =>
      keyPolicy({
        role: 'update',
        writerRoleArn: WRITER,
        signerRoleArn: QA_SIGNER
      })
    ).toThrow()
  })
})

describe('reconcile over the AWS adapters (mocked AWS)', () => {
  let fakes: { mock: { restore: () => void } }[]
  beforeEach(() => {
    fakes = [fakeS3(), fakeDynamoDb(), fakeCloudFront(), fakeKms()]
  })
  afterEach(() => {
    for (const fake of fakes) fake.mock.restore()
  })

  it('mints, publishes, invalidates and aliases each subject', async () => {
    const files = s3Files()
    const keys = kmsKeys()
    const reconciler = new Reconciler({
      host: 'id.staging.dccommons.org',
      subjects: {
        subjects: [
          { name: 'qa', kind: 'tenant', rotate: 'scheduled', signerTag: 'qa' }
        ]
      },
      keys,
      files,
      cache: cloudFrontCache(),
      keyRecord: dynamoDbRecord()
    })
    const result = await reconciler.reconcile({
      now: new Date('2026-12-17T12:00:00Z')
    })
    const [qa] = result.subjects
    expect(qa?.action).toBe('minted')
    const log = (await files.get('u/qa/did.jsonl'))!.value
    expect((await resolveLog(parseLog(log))).did).toBe(qa?.did)
    const record = (await dynamoDbRecord().get(qa!.did!))!.value
    const signing = record.keys.find((key) => key.role === 'signing')!
    expect(await keys.resolveAlias('qa')).toBe(signing.ref)

    const kms = fakes[3] as ReturnType<typeof fakeKms>
    for (const key of record.keys) {
      expect(kms.keys.get(key.ref)!.tags.get('dcc:did')).toBe(qa!.did)
    }
    const cloudFront = fakes[2] as ReturnType<typeof fakeCloudFront>
    expect(
      cloudFront.mock
        .commandCalls(CreateInvalidationCommand)
        .flatMap((call) => call.args[0].input.InvalidationBatch?.Paths?.Items)
    ).toEqual(expect.arrayContaining(['/u/qa/did.jsonl', '/u/qa/did.json']))

    const again = await reconciler.reconcile({
      now: new Date('2026-12-17T13:00:00Z')
    })
    expect(again.subjects[0]?.action).toBe('unchanged')
  })

  it('rotates, acts on a compromised key and retires a subject', async () => {
    const files = s3Files()
    const keys = kmsKeys()
    const qa = {
      name: 'qa',
      kind: 'tenant' as const,
      rotate: 'scheduled' as const,
      signerTag: 'qa'
    }
    const run = (
      subjects: (typeof qa & Record<string, unknown>)[],
      hours: number
    ) =>
      new Reconciler({
        host: 'id.staging.dccommons.org',
        subjects: { subjects },
        keys,
        files,
        cache: cloudFrontCache(),
        keyRecord: dynamoDbRecord(),
        lifecycle: {
          rotationDays: 7,
          retentionDays: { tenant: 30, registry: 'forever' }
        }
      }).reconcile({
        // In the past: a resolver refuses log entries from the future.
        now: new Date(Date.parse('2026-01-05T00:00:00Z') + hours * 3600_000)
      })
    const kms = fakes[3] as ReturnType<typeof fakeKms>
    const recorded = async () => {
      const [entry] = await dynamoDbRecord().list()
      return entry!.value
    }
    const current = async () =>
      (await recorded()).keys.find(
        (k) => k.role === 'signing' && k.status === 'current'
      )!

    await run([qa], 0)
    const first = await current()
    await run([qa], 7 * 24)
    await run([qa], 7 * 24 + 1)
    const second = await current()
    expect(second.ref).not.toBe(first.ref)
    expect(await keys.resolveAlias('qa')).toBe(second.ref)
    expect(kms.keys.get(second.ref)!.tags.get('dcc:did')).toBe(
      (await recorded()).did
    )
    expect(kms.keys.get(second.ref)!.tags.get('dcc:signer')).toBe('qa')
    await run([qa], 8 * 24 + 1)
    expect(kms.keys.get(first.ref)!.state).toBe('PendingDeletion')

    // A compromised update key, after its predecessor signing key's
    // private key is gone: the record's public keys are enough.
    const update = (await recorded()).keys.find((k) => k.role === 'update')!
    const result = await run(
      [
        {
          ...qa,
          compromised: [
            update.publicKeyMultibase!,
            second.verificationMethodId!
          ]
        }
      ],
      9 * 24
    )
    expect(result.subjects[0]!.steps).toEqual([
      'compromise-marked',
      'key-created',
      'log-updated',
      'alias-moved',
      'deletion-scheduled'
    ])
    const third = await current()
    expect(await keys.resolveAlias('qa')).toBe(third.ref)
    expect(kms.keys.get(second.ref)!.state).toBe('PendingDeletion')
    expect(kms.keys.get(update.ref)!.state).toBe('PendingDeletion')
    const log = parseLog((await files.get('u/qa/did.jsonl'))!.value)
    const resolved = await resolveLog(log)
    expect(log).toHaveLength(3)
    expect(resolved.doc.verificationMethod!.map((vm) => vm.id)).toEqual([
      first.verificationMethodId,
      third.verificationMethodId
    ])

    // Retired: its signing key goes, its update key stays.
    await run([{ ...qa, retired: true }], 10 * 24)
    expect(kms.keys.get(third.ref)!.state).toBe('PendingDeletion')
    const newUpdate = (await recorded()).keys.find(
      (k) => k.role === 'update' && k.status === 'current'
    )!
    expect(kms.keys.get(newUpdate.ref)!.state).toBe('Enabled')
    expect(parseLog((await files.get('u/qa/did.jsonl'))!.value)).toEqual(log)
  })
})
