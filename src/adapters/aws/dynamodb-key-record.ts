import {
  GetItemCommand,
  PutItemCommand,
  ScanCommand,
  type AttributeValue,
  type DynamoDBClient
} from '@aws-sdk/client-dynamodb'
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb'
import { VersionConflictError } from '../../core/errors.js'
import type {
  KeyRecordEntry,
  KeyRecordPort,
  Versioned
} from '../../core/ports.js'
import { errorName } from './errors.js'

export interface DynamoDbKeyRecordOptions {
  client: DynamoDBClient
  tableName: string
}

/** The `type` of a key-record item; other rows (a lease) share the table. */
const KEY_RECORD = 'key-record'

/**
 * The key record as items in a DynamoDB table whose partition key is `pk`
 * (a string) and which has no sort key. One item per DID:
 *
 * - `pk`: the DID;
 * - `type`: `key-record`, so other rows in the table are left alone;
 * - `version`: a number, 1 on create and one more on each write;
 * - `entry`: the entry as a map, readable in the console.
 *
 * Every write is a `PutItem` conditioned on the version the caller read (or
 * on no item at all), so a write that lost a race changes nothing.
 */
export class DynamoDbKeyRecord implements KeyRecordPort {
  readonly #client: DynamoDBClient
  readonly #tableName: string

  constructor(options: DynamoDbKeyRecordOptions) {
    this.#client = options.client
    this.#tableName = options.tableName
  }

  async get(did: string): Promise<Versioned<KeyRecordEntry> | undefined> {
    const { Item } = await this.#client.send(
      new GetItemCommand({
        TableName: this.#tableName,
        Key: { pk: { S: did } },
        ConsistentRead: true
      })
    )
    return Item === undefined ? undefined : fromItem(Item)
  }

  async put(
    entry: KeyRecordEntry,
    expectedVersion: string | null
  ): Promise<string> {
    if (entry.did.length === 0) {
      throw new Error('Key record entry has an empty did')
    }
    if (expectedVersion !== null && !/^[1-9][0-9]*$/.test(expectedVersion)) {
      // No item can carry this version, so the write could only lose.
      const actual = await this.get(entry.did)
      throw new VersionConflictError(
        entry.did,
        expectedVersion,
        actual?.version ?? null
      )
    }
    const version =
      expectedVersion === null ? 1 : Number.parseInt(expectedVersion, 10) + 1
    try {
      await this.#client.send(
        new PutItemCommand({
          TableName: this.#tableName,
          Item: {
            pk: { S: entry.did },
            type: { S: KEY_RECORD },
            version: { N: String(version) },
            entry: {
              M: marshall(entry, {
                removeUndefinedValues: true,
                convertClassInstanceToMap: false
              })
            }
          },
          ...(expectedVersion === null
            ? { ConditionExpression: 'attribute_not_exists(pk)' }
            : {
                ConditionExpression: '#type = :type AND #version = :expected',
                ExpressionAttributeNames: {
                  '#type': 'type',
                  '#version': 'version'
                },
                ExpressionAttributeValues: {
                  ':type': { S: KEY_RECORD },
                  ':expected': { N: expectedVersion }
                }
              }),
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD'
        })
      )
    } catch (error) {
      if (errorName(error) === 'ConditionalCheckFailedException') {
        const old = (error as { Item?: Record<string, AttributeValue> }).Item
        throw new VersionConflictError(
          entry.did,
          expectedVersion,
          old?.version?.N ?? null
        )
      }
      throw error
    }
    return String(version)
  }

  async list(): Promise<Versioned<KeyRecordEntry>[]> {
    const entries: Versioned<KeyRecordEntry>[] = []
    let start: Record<string, AttributeValue> | undefined
    do {
      const page = await this.#client.send(
        new ScanCommand({
          TableName: this.#tableName,
          ConsistentRead: true,
          FilterExpression: '#type = :type',
          ExpressionAttributeNames: { '#type': 'type' },
          ExpressionAttributeValues: { ':type': { S: KEY_RECORD } },
          ...(start === undefined ? {} : { ExclusiveStartKey: start })
        })
      )
      for (const item of page.Items ?? []) entries.push(fromItem(item))
      start = page.LastEvaluatedKey
    } while (start !== undefined)
    return entries.sort((a, b) =>
      a.value.did < b.value.did ? -1 : a.value.did > b.value.did ? 1 : 0
    )
  }
}

function fromItem(
  item: Record<string, AttributeValue>
): Versioned<KeyRecordEntry> {
  const did = item.pk?.S
  const version = item.version?.N
  const entry = item.entry?.M
  if (item.type?.S !== KEY_RECORD || !did || !version || !entry) {
    throw new Error(
      `Key record item ${JSON.stringify(did)} is not a key record entry`
    )
  }
  return { value: unmarshall(entry) as KeyRecordEntry, version }
}
