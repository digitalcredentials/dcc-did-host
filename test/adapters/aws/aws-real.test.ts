/**
 * The shared port suites against real AWS, when `DCC_DID_HOST_AWS_TEST=1`.
 * Credentials and Region come from the usual AWS chain (`AWS_PROFILE`,
 * `AWS_REGION`). Each suite runs only when what it needs is named:
 *
 * - KMS: `DCC_DID_HOST_TEST_ROLE_ARN`, the IAM role the tests run as (for
 *   SSO, the role's ARN with its path, not the assumed-role session's).
 *   Every key's policy names it as both the writer and the signer role,
 *   so the suite can sign with update and signing keys. Aliases go under a
 *   fresh `${DCC_DID_HOST_TEST_ALIAS_PREFIX}r<random>/` (default prefix
 *   `alias/dcc-did-host/test/`). Each test's aliases are deleted and its
 *   keys scheduled for deletion (7 days) afterwards.
 * - S3: `DCC_DID_HOST_TEST_BUCKET`, an empty bucket used for nothing else.
 * - DynamoDB: `DCC_DID_HOST_TEST_TABLE`, an empty table (partition key `pk`,
 *   a string) used for nothing else.
 * - CloudFront: `DCC_DID_HOST_TEST_DISTRIBUTION_ID`.
 *
 * The S3 and DynamoDB suites refuse to start on a bucket or table that holds
 * anything, and empty it after each test.
 */
import { randomBytes } from 'node:crypto'
import { CloudFrontClient } from '@aws-sdk/client-cloudfront'
import {
  DeleteItemCommand,
  DynamoDBClient,
  ScanCommand
} from '@aws-sdk/client-dynamodb'
import { DeleteAliasCommand, KMSClient } from '@aws-sdk/client-kms'
import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client
} from '@aws-sdk/client-s3'
import { describe, it } from 'vitest'
import {
  CloudFrontCache,
  DynamoDbKeyRecord,
  KmsKeys,
  S3PublishedFiles
} from '../../../src/adapters/aws/index.js'
import type { CreatedKey, CreateKeyRequest } from '../../../src/core/ports.js'
import { cacheSuite } from '../../ports/cache.suite.js'
import { keyRecordSuite } from '../../ports/key-record.suite.js'
import { keysSuite } from '../../ports/keys.suite.js'
import { publishedFilesSuite } from '../../ports/published-files.suite.js'

const env = process.env
const REAL = env.DCC_DID_HOST_AWS_TEST === '1'
const BUCKET = env.DCC_DID_HOST_TEST_BUCKET
const TABLE = env.DCC_DID_HOST_TEST_TABLE
const DISTRIBUTION = env.DCC_DID_HOST_TEST_DISTRIBUTION_ID
const ROLE = env.DCC_DID_HOST_TEST_ROLE_ARN
const ALIAS_PREFIX =
  env.DCC_DID_HOST_TEST_ALIAS_PREFIX ?? 'alias/dcc-did-host/test/'

describe.skipIf(REAL)('AWS adapters against real AWS', () => {
  it.skip('run with DCC_DID_HOST_AWS_TEST=1 (see this file)', () => {})
})

if (REAL && ROLE !== undefined) {
  const kms = new KMSClient({})

  keysSuite('KmsKeys (real KMS)', async () => {
    const aliasPrefix = `${ALIAS_PREFIX}r${randomBytes(6).toString('hex')}/`
    const created: string[] = []
    /** KmsKeys that remembers the keys it makes, to clean them up. */
    class TrackedKmsKeys extends KmsKeys {
      override async createKey(request: CreateKeyRequest): Promise<CreatedKey> {
        const key = await super.createKey(request)
        created.push(key.ref)
        return key
      }
    }
    const open = () =>
      new TrackedKmsKeys({
        client: kms,
        aliasPrefix,
        writerRoleArn: ROLE,
        signerRoles: { qa: ROLE, test: ROLE },
        deletionWindowDays: 7
      })
    const port = open()
    return {
      port,
      reopen: open,
      cleanup: async () => {
        for (const name of ['qa', 'test']) {
          await kms
            .send(
              new DeleteAliasCommand({ AliasName: `${aliasPrefix}${name}` })
            )
            .catch(ignore('NotFoundException'))
        }
        for (const ref of created) await port.scheduleDeletion(ref)
      }
    }
  })
}

if (REAL) {
  if (BUCKET !== undefined) {
    const s3 = new S3Client({})
    publishedFilesSuite('S3PublishedFiles (real S3)', async () => {
      await emptyBucket(s3, BUCKET, { refuseIfNotEmpty: true })
      const open = () => new S3PublishedFiles({ client: s3, bucket: BUCKET })
      return {
        port: open(),
        reopen: open,
        cleanup: () => emptyBucket(s3, BUCKET, { refuseIfNotEmpty: false })
      }
    })
  }

  if (TABLE !== undefined) {
    const dynamoDb = new DynamoDBClient({})
    keyRecordSuite('DynamoDbKeyRecord (real DynamoDB)', async () => {
      await emptyTable(dynamoDb, TABLE, { refuseIfNotEmpty: true })
      const open = () =>
        new DynamoDbKeyRecord({ client: dynamoDb, tableName: TABLE })
      return {
        port: open(),
        reopen: open,
        cleanup: () => emptyTable(dynamoDb, TABLE, { refuseIfNotEmpty: false })
      }
    })
  }

  if (DISTRIBUTION !== undefined) {
    const cloudFront = new CloudFrontClient({})
    cacheSuite(
      'CloudFrontCache (real CloudFront)',
      async () =>
        new CloudFrontCache({
          client: cloudFront,
          distributionId: DISTRIBUTION
        })
    )
  }
}

function ignore(name: string) {
  return (error: unknown) => {
    if (!(error instanceof Error) || error.name !== name) throw error
  }
}

async function emptyBucket(
  s3: S3Client,
  bucket: string,
  { refuseIfNotEmpty }: { refuseIfNotEmpty: boolean }
): Promise<void> {
  for (;;) {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1000 })
    )
    const keys = (page.Contents ?? []).flatMap((o) => (o.Key ? [o.Key] : []))
    if (keys.length === 0) return
    if (refuseIfNotEmpty) {
      throw new Error(
        `Test bucket ${bucket} is not empty; use an empty bucket kept for these tests`
      )
    }
    await s3.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true }
      })
    )
  }
}

async function emptyTable(
  dynamoDb: DynamoDBClient,
  table: string,
  { refuseIfNotEmpty }: { refuseIfNotEmpty: boolean }
): Promise<void> {
  for (;;) {
    const page = await dynamoDb.send(
      new ScanCommand({
        TableName: table,
        ConsistentRead: true,
        ProjectionExpression: 'pk'
      })
    )
    const items = page.Items ?? []
    if (items.length === 0) return
    if (refuseIfNotEmpty) {
      throw new Error(
        `Test table ${table} is not empty; use an empty table kept for these tests`
      )
    }
    for (const item of items) {
      await dynamoDb.send(
        new DeleteItemCommand({ TableName: table, Key: { pk: item.pk! } })
      )
    }
  }
}
