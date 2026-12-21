import { CloudFrontClient } from '@aws-sdk/client-cloudfront'
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb'
import { KMSClient } from '@aws-sdk/client-kms'
import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3'
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm'
import { fileURLToPath } from 'node:url'
import {
  CloudFrontCache,
  DynamoDbDueTimes,
  DynamoDbKeyRecord,
  DynamoDbLease,
  KmsKeys,
  S3PublishedFiles
} from '../adapters/aws/index.js'
import { Reconciler } from '../core/reconcile.js'
import { putResponse } from './custom-resource.js'
import { createHandler, type WriterAws } from './handler.js'
import { createLogger } from './logger.js'
import { lifecycleSettings, readSettings, type Settings } from './settings.js'
import { readSubjectsFile } from './subjects-file.js'

/**
 * The build's root. The bundle is `<root>/lambda/index.mjs`, and the deploy
 * puts the subjects file at `<root>/dcc-platform/subjects.json`; Lambda's
 * `LAMBDA_TASK_ROOT` is the same directory.
 */
const BUILD_ROOT = fileURLToPath(new URL('..', import.meta.url))

const log = createLogger()

function aws(settings: Settings): WriterAws {
  const dynamoDb = new DynamoDBClient({})
  const keyRecord = new DynamoDbKeyRecord({
    client: dynamoDb,
    tableName: settings.keyRecordTableName
  })
  const s3 = new S3Client({})
  const ssm = new SSMClient({})
  let distributionId: string | undefined

  return {
    lease: new DynamoDbLease({
      client: dynamoDb,
      tableName: settings.keyRecordTableName
    }),
    dueTimes: new DynamoDbDueTimes({
      client: dynamoDb,
      tableName: settings.keyRecordTableName
    }),
    keyRecord,
    health: {
      // Reads an item that is not there: it proves the table is readable
      // and returns no data.
      keyRecordTable: async () => {
        await dynamoDb.send(
          new GetItemCommand({
            TableName: settings.keyRecordTableName,
            Key: { pk: { S: 'health#ready' } }
          })
        )
      },
      bucket: async () => {
        await s3.send(new HeadBucketCommand({ Bucket: settings.bucketName }))
      }
    },
    reconciler: async (subjects) => {
      // The distribution depends on this function's URL, so its id reaches
      // the function through SSM, not an environment variable.
      distributionId ??= await readDistributionId(
        ssm,
        settings.distributionIdParameter
      )
      return new Reconciler({
        host: settings.idHost,
        subjects,
        keys: new KmsKeys({
          client: new KMSClient({}),
          aliasPrefix: settings.kmsAliasPrefix,
          writerRoleArn: settings.writerRoleArn,
          signerRoles: settings.signerRoles
        }),
        files: new S3PublishedFiles({
          client: s3,
          bucket: settings.bucketName
        }),
        cache: new CloudFrontCache({
          client: new CloudFrontClient({}),
          distributionId
        }),
        keyRecord,
        lifecycle: lifecycleSettings(settings)
      })
    }
  }
}

async function readDistributionId(
  ssm: SSMClient,
  parameter: string
): Promise<string> {
  const { Parameter } = await ssm.send(
    new GetParameterCommand({ Name: parameter })
  )
  const id = Parameter?.Value
  if (id === undefined || !/^[A-Z0-9]+$/.test(id)) {
    throw new Error(
      'the distribution id parameter does not hold a distribution id'
    )
  }
  return id
}

/** `lambda/index.handler`: the writer's one entry point. */
export const handler = createHandler({
  settings: readSettings(process.env),
  log,
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  readSubjects: (path, sha256) => readSubjectsFile(BUILD_ROOT, path, sha256),
  respond: putResponse,
  aws
})
