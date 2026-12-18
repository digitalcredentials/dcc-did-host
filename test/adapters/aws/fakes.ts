/**
 * In-memory stand-ins for the AWS services the AWS adapters call, wired in
 * with aws-sdk-client-mock so the shared port suites run without AWS. Each
 * fake keeps state and answers as the service does for the calls and
 * failures the adapters rely on: conditional writes that lose, missing
 * objects, items and keys, alias races and keys pending deletion. Pages are
 * kept small so the adapters' paging is exercised.
 */
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import {
  CloudFrontClient,
  CreateInvalidationCommand
} from '@aws-sdk/client-cloudfront'
import {
  ConditionalCheckFailedException,
  DeleteItemCommand,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  ScanCommand,
  type AttributeValue
} from '@aws-sdk/client-dynamodb'
import {
  AlreadyExistsException,
  CreateAliasCommand,
  CreateKeyCommand,
  DescribeKeyCommand,
  GetPublicKeyCommand,
  KMSClient,
  KMSInvalidStateException,
  NotFoundException,
  ScheduleKeyDeletionCommand,
  SignCommand,
  TagResourceCommand,
  UpdateAliasCommand
} from '@aws-sdk/client-kms'
import {
  GetObjectCommand,
  ListObjectsV2Command,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  type GetObjectCommandOutput
} from '@aws-sdk/client-s3'
import { mockClient } from 'aws-sdk-client-mock'

const PAGE_SIZE = 2
const $metadata = {}

// ---------------------------------------------------------------------------
// S3

export interface FakeObject {
  body: string
  etag: string
  contentType: string | undefined
  cacheControl: string | undefined
}

/** One bucket: every S3Client made while it is installed talks to it. */
export function fakeS3() {
  const objects = new Map<string, FakeObject>()
  const mock = mockClient(S3Client)

  mock.on(GetObjectCommand).callsFake(({ Key }: { Key: string }) => {
    const object = objects.get(Key)
    if (object === undefined) {
      throw new NoSuchKey({
        message: 'The specified key does not exist.',
        $metadata: { httpStatusCode: 404 }
      })
    }
    const Body = {
      transformToString: async () => object.body
    } as unknown as GetObjectCommandOutput['Body']
    return { Body, ETag: object.etag, ContentType: object.contentType }
  })

  mock.on(PutObjectCommand).callsFake((input) => {
    const { Key, Body, IfMatch, IfNoneMatch, ContentType, CacheControl } =
      input as {
        Key: string
        Body: string
        IfMatch?: string
        IfNoneMatch?: string
        ContentType?: string
        CacheControl?: string
      }
    const current = objects.get(Key)
    if (IfNoneMatch === '*' && current !== undefined) {
      throw preconditionFailed()
    }
    if (IfMatch !== undefined) {
      if (current === undefined) {
        throw new NoSuchKey({
          message: 'The specified key does not exist.',
          $metadata: { httpStatusCode: 404 }
        })
      }
      if (current.etag !== IfMatch) throw preconditionFailed()
    }
    const etag = `"${createHash('md5').update(Body).digest('hex')}"`
    objects.set(Key, {
      body: Body,
      etag,
      contentType: ContentType,
      cacheControl: CacheControl
    })
    return { ETag: etag }
  })

  mock.on(ListObjectsV2Command).callsFake((input) => {
    const { Prefix = '', ContinuationToken } = input as {
      Prefix?: string
      ContinuationToken?: string
    }
    const keys = [...objects.keys()]
      .filter((key) => key.startsWith(Prefix))
      .sort()
      .filter(
        (key) => ContinuationToken === undefined || key > ContinuationToken
      )
    const page = keys.slice(0, PAGE_SIZE)
    const truncated = keys.length > PAGE_SIZE
    return {
      Contents: page.map((Key) => ({ Key })),
      IsTruncated: truncated,
      ...(truncated ? { NextContinuationToken: page.at(-1) } : {})
    }
  })

  return { mock, objects }
}

function preconditionFailed() {
  return new S3ServiceException({
    name: 'PreconditionFailed',
    $fault: 'client',
    message: 'At least one of the pre-conditions you specified did not hold',
    $metadata: { httpStatusCode: 412 }
  })
}

// ---------------------------------------------------------------------------
// DynamoDB

type Item = Record<string, AttributeValue>

/** One table with partition key `pk` and no sort key. */
export function fakeDynamoDb() {
  const items = new Map<string, Item>()
  const mock = mockClient(DynamoDBClient)

  mock.on(GetItemCommand).callsFake(({ Key }: { Key: Item }) => {
    const item = items.get(Key.pk!.S!)
    return item === undefined ? {} : { Item: structuredClone(item) }
  })

  mock.on(PutItemCommand).callsFake((input) => {
    const {
      Item,
      ConditionExpression,
      ExpressionAttributeNames,
      ExpressionAttributeValues,
      ReturnValuesOnConditionCheckFailure
    } = input as {
      Item: Item
      ConditionExpression?: string
      ExpressionAttributeNames?: Record<string, string>
      ExpressionAttributeValues?: Item
      ReturnValuesOnConditionCheckFailure?: string
    }
    const pk = Item.pk!.S!
    const old = items.get(pk)
    if (
      ConditionExpression !== undefined &&
      !holds(
        ConditionExpression,
        old,
        ExpressionAttributeNames,
        ExpressionAttributeValues
      )
    ) {
      throw new ConditionalCheckFailedException({
        message: 'The conditional request failed',
        $metadata,
        ...(ReturnValuesOnConditionCheckFailure === 'ALL_OLD' && old
          ? { Item: structuredClone(old) }
          : {})
      })
    }
    items.set(pk, structuredClone(Item))
    return {}
  })

  mock.on(DeleteItemCommand).callsFake((input) => {
    const {
      Key,
      ConditionExpression,
      ExpressionAttributeNames,
      ExpressionAttributeValues
    } = input as {
      Key: Item
      ConditionExpression?: string
      ExpressionAttributeNames?: Record<string, string>
      ExpressionAttributeValues?: Item
    }
    const pk = Key.pk!.S!
    const old = items.get(pk)
    if (
      ConditionExpression !== undefined &&
      !holds(
        ConditionExpression,
        old,
        ExpressionAttributeNames,
        ExpressionAttributeValues
      )
    ) {
      throw new ConditionalCheckFailedException({
        message: 'The conditional request failed',
        $metadata
      })
    }
    items.delete(pk)
    return {}
  })

  mock.on(ScanCommand).callsFake((input) => {
    const {
      FilterExpression,
      ExpressionAttributeNames,
      ExpressionAttributeValues,
      ExclusiveStartKey
    } = input as {
      FilterExpression?: string
      ExpressionAttributeNames?: Record<string, string>
      ExpressionAttributeValues?: Item
      ExclusiveStartKey?: Item
    }
    // Scan reads in its own order, not sorted; pages count items read.
    const all = [...items.entries()]
    const from =
      ExclusiveStartKey === undefined
        ? 0
        : all.findIndex(([pk]) => pk === ExclusiveStartKey.pk!.S) + 1
    const read = all.slice(from, from + PAGE_SIZE)
    const more = from + PAGE_SIZE < all.length
    return {
      Items: read
        .map(([, item]) => item)
        .filter(
          (item) =>
            FilterExpression === undefined ||
            holds(
              FilterExpression,
              item,
              ExpressionAttributeNames,
              ExpressionAttributeValues
            )
        )
        .map((item) => structuredClone(item)),
      ...(more ? { LastEvaluatedKey: { pk: read.at(-1)![1].pk! } } : {})
    }
  })

  return { mock, items }
}

/**
 * The condition and filter expressions the adapters use, and no others:
 * `attribute_not_exists(<name>)`, `<name> = <value>` and `<name> < <value>`
 * (numbers), joined by `AND`, and those groups joined by `OR`.
 */
function holds(
  expression: string,
  item: Item | undefined,
  names: Record<string, string> = {},
  values: Item = {}
): boolean {
  return expression
    .split(' OR ')
    .some((group) => group.split(' AND ').every(clauseHolds))

  function clauseHolds(clause: string): boolean {
    const notExists = /^attribute_not_exists\((#?\w+)\)$/.exec(clause)
    if (notExists) return item?.[name(notExists[1]!)] === undefined
    const equals = /^(#?\w+) = (:\w+)$/.exec(clause)
    if (equals) {
      const actual = item?.[name(equals[1]!)]
      const expected = values[equals[2]!]
      return (
        actual !== undefined &&
        expected !== undefined &&
        JSON.stringify(actual) === JSON.stringify(expected)
      )
    }
    const less = /^(#?\w+) < (:\w+)$/.exec(clause)
    if (less) {
      const actual = item?.[name(less[1]!)]?.N
      const limit = values[less[2]!]?.N
      return (
        actual !== undefined &&
        limit !== undefined &&
        Number(actual) < Number(limit)
      )
    }
    throw new Error(
      `The fake table does not understand ${JSON.stringify(clause)}`
    )
  }

  function name(token: string): string {
    return token.startsWith('#') ? names[token]! : token
  }
}

// ---------------------------------------------------------------------------
// CloudFront

/** Records every invalidation made. */
export function fakeCloudFront() {
  const mock = mockClient(CloudFrontClient)
  mock.on(CreateInvalidationCommand).callsFake(() => ({
    Invalidation: { Id: randomUUID(), Status: 'InProgress' }
  }))
  return { mock }
}

// ---------------------------------------------------------------------------
// KMS

export interface FakeKey {
  arn: string
  keySpec: string
  keyUsage: string
  privateKey: KeyObject
  publicKeyDer: Buffer
  tags: Map<string, string>
  /** The key policy it was made with, parsed; KMS's default if none. */
  policy: unknown
  state: 'Enabled' | 'PendingDeletion'
  pendingWindowInDays?: number
}

const ACCOUNT_ARN = 'arn:aws:kms:us-east-1:111122223333'

function accessDenied(action: string) {
  return Object.assign(
    new Error(`User is not authorized to perform: ${action}`),
    { name: 'AccessDeniedException', $metadata: { httpStatusCode: 400 } }
  )
}

/** One account and Region's keys and aliases. */
export function fakeKms() {
  const keys = new Map<string, FakeKey>()
  const aliases = new Map<string, string>()
  const mock = mockClient(KMSClient)
  /**
   * Calls that, for the next key asked about, answer not found once, as KMS
   * may for a key it has only just made.
   */
  const notYetVisible = new Set<'GetPublicKey' | 'TagResource'>()

  function visible(call: 'GetPublicKey' | 'TagResource', keyId: string) {
    if (notYetVisible.delete(call)) {
      throw new NotFoundException({
        message: `Key '${keyId}' does not exist`,
        $metadata
      })
    }
  }

  /** A key by key ARN, key id, alias name or alias ARN. */
  function find(keyId: string): FakeKey {
    const aliasName = keyId.startsWith(`${ACCOUNT_ARN}:alias/`)
      ? keyId.slice(`${ACCOUNT_ARN}:`.length)
      : keyId
    const arn = aliasName.startsWith('alias/')
      ? aliases.get(aliasName)
      : keyId.startsWith('arn:')
        ? keyId
        : `${ACCOUNT_ARN}:key/${keyId}`
    const key = arn === undefined ? undefined : keys.get(arn)
    if (key === undefined) {
      throw new NotFoundException({
        message: `Key '${keyId}' does not exist`,
        $metadata
      })
    }
    return key
  }

  function usable(key: FakeKey): FakeKey {
    if (key.state !== 'Enabled') {
      throw new KMSInvalidStateException({
        message: `${key.arn} is pending deletion.`,
        $metadata
      })
    }
    return key
  }

  function metadata(key: FakeKey) {
    return {
      Arn: key.arn,
      KeyId: key.arn.split('/').at(-1),
      KeyState: key.state,
      KeySpec: key.keySpec,
      KeyUsage: key.keyUsage
    }
  }

  mock.on(CreateKeyCommand).callsFake((input) => {
    const {
      KeySpec,
      KeyUsage,
      Origin,
      BypassPolicyLockoutSafetyCheck,
      Policy,
      Tags = []
    } = input as {
      KeySpec?: string
      KeyUsage?: string
      Origin?: string
      BypassPolicyLockoutSafetyCheck?: boolean
      Policy?: string
      Tags?: { TagKey: string; TagValue: string }[]
    }
    // As the writer's IAM policy allows it: the key spec, usage and origin
    // stated in the request, never left to KMS's defaults, and never
    // bypassing the key-policy lockout check.
    if (
      KeySpec !== 'ECC_NIST_EDWARDS25519' ||
      KeyUsage !== 'SIGN_VERIFY' ||
      Origin !== 'AWS_KMS' ||
      BypassPolicyLockoutSafetyCheck === true
    ) {
      throw accessDenied(
        `kms:CreateKey with KeySpec ${KeySpec}, KeyUsage ${KeyUsage}, Origin ${Origin}, BypassPolicyLockoutSafetyCheck ${BypassPolicyLockoutSafetyCheck}`
      )
    }
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const key: FakeKey = {
      arn: `${ACCOUNT_ARN}:key/${randomUUID()}`,
      keySpec: KeySpec,
      keyUsage: KeyUsage,
      privateKey,
      publicKeyDer: publicKey.export({ format: 'der', type: 'spki' }),
      tags: new Map(Tags.map((tag) => [tag.TagKey, tag.TagValue])),
      policy: Policy === undefined ? 'default' : JSON.parse(Policy),
      state: 'Enabled'
    }
    keys.set(key.arn, key)
    return { KeyMetadata: metadata(key) }
  })

  mock.on(DescribeKeyCommand).callsFake(({ KeyId }: { KeyId: string }) => ({
    KeyMetadata: metadata(find(KeyId))
  }))

  mock.on(GetPublicKeyCommand).callsFake(({ KeyId }: { KeyId: string }) => {
    visible('GetPublicKey', KeyId)
    const key = usable(find(KeyId))
    return {
      KeyId: key.arn,
      KeySpec: key.keySpec,
      KeyUsage: key.keyUsage,
      PublicKey: new Uint8Array(key.publicKeyDer),
      SigningAlgorithms: ['ED25519_SHA_512', 'ED25519_PH_SHA_512']
    }
  })

  mock.on(SignCommand).callsFake((input) => {
    const { KeyId, Message, MessageType, SigningAlgorithm } = input as {
      KeyId: string
      Message: Uint8Array
      MessageType?: string
      SigningAlgorithm: string
    }
    if (SigningAlgorithm !== 'ED25519_SHA_512' || MessageType !== 'RAW') {
      throw new Error(
        `The fake signs only ED25519_SHA_512 over RAW messages, not ${SigningAlgorithm}/${MessageType}`
      )
    }
    const key = usable(find(KeyId))
    return {
      KeyId: key.arn,
      Signature: new Uint8Array(sign(null, Message, key.privateKey)),
      SigningAlgorithm
    }
  })

  mock.on(TagResourceCommand).callsFake((input) => {
    const { KeyId, Tags } = input as {
      KeyId: string
      Tags: { TagKey: string; TagValue: string }[]
    }
    visible('TagResource', KeyId)
    const key = find(KeyId)
    for (const tag of Tags) key.tags.set(tag.TagKey, tag.TagValue)
    return {}
  })

  mock.on(CreateAliasCommand).callsFake((input) => {
    const { AliasName, TargetKeyId } = input as {
      AliasName: string
      TargetKeyId: string
    }
    if (aliases.has(AliasName)) {
      throw new AlreadyExistsException({
        message: `Alias ${AliasName} already exists`,
        $metadata
      })
    }
    aliases.set(AliasName, find(TargetKeyId).arn)
    return {}
  })

  mock.on(UpdateAliasCommand).callsFake((input) => {
    const { AliasName, TargetKeyId } = input as {
      AliasName: string
      TargetKeyId: string
    }
    if (!aliases.has(AliasName)) {
      throw new NotFoundException({
        message: `Alias ${AliasName} is not found.`,
        $metadata
      })
    }
    aliases.set(AliasName, find(TargetKeyId).arn)
    return {}
  })

  mock.on(ScheduleKeyDeletionCommand).callsFake((input) => {
    const { KeyId, PendingWindowInDays } = input as {
      KeyId: string
      PendingWindowInDays?: number
    }
    const key = usable(find(KeyId))
    key.state = 'PendingDeletion'
    key.pendingWindowInDays = PendingWindowInDays ?? 30
    return { KeyId: key.arn, KeyState: key.state }
  })

  return { mock, keys, aliases, notYetVisible }
}
