import {
  GetItemCommand,
  PutItemCommand,
  type DynamoDBClient
} from '@aws-sdk/client-dynamodb'
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb'
import type { DueSince, DueTimesPort, LeasePort } from '../../writer/ports.js'
import { errorName } from './errors.js'

export interface DynamoDbRunStateOptions {
  client: DynamoDBClient
  /** The key record's table. */
  tableName: string
}

/**
 * The partition keys of the writer's own rows in the key record's table.
 * Neither is a DID, and neither has `type: key-record`, so the key record
 * adapter never reads them as entries.
 */
export const LEASE_ROW = 'lease#reconcile'
export const DUE_ROW = 'state#due-since'

/**
 * The reconcile lease: one item, written only if there is none or the
 * stored lease has expired, and expired only by its owner. Times are epoch
 * milliseconds.
 */
export class DynamoDbLease implements LeasePort {
  readonly #client: DynamoDBClient
  readonly #tableName: string

  constructor(options: DynamoDbRunStateOptions) {
    this.#client = options.client
    this.#tableName = options.tableName
  }

  async tryAcquire(
    owner: string,
    now: Date,
    expiresAt: Date
  ): Promise<boolean> {
    try {
      await this.#client.send(
        new PutItemCommand({
          TableName: this.#tableName,
          Item: {
            pk: { S: LEASE_ROW },
            owner: { S: owner },
            acquiredAt: { N: String(now.getTime()) },
            expiresAt: { N: String(expiresAt.getTime()) }
          },
          ConditionExpression: 'attribute_not_exists(pk) OR #expiresAt < :now',
          ExpressionAttributeNames: { '#expiresAt': 'expiresAt' },
          ExpressionAttributeValues: { ':now': { N: String(now.getTime()) } }
        })
      )
      return true
    } catch (error) {
      if (errorName(error) === 'ConditionalCheckFailedException') return false
      throw error
    }
  }

  /**
   * The writer's role may not delete from the table, so releasing writes
   * the lease again, as expired, if `owner` still holds it.
   */
  async release(owner: string): Promise<void> {
    try {
      await this.#client.send(
        new PutItemCommand({
          TableName: this.#tableName,
          Item: {
            pk: { S: LEASE_ROW },
            owner: { S: owner },
            expiresAt: { N: '0' }
          },
          ConditionExpression: '#owner = :owner',
          ExpressionAttributeNames: { '#owner': 'owner' },
          ExpressionAttributeValues: { ':owner': { S: owner } }
        })
      )
    } catch (error) {
      // The lease expired and someone else took it, or it is gone.
      if (errorName(error) !== 'ConditionalCheckFailedException') throw error
    }
  }
}

/**
 * Since when each subject's mint has been due: one item, `since`, a map of
 * subject name to ISO time. Only the lease holder writes it.
 */
export class DynamoDbDueTimes implements DueTimesPort {
  readonly #client: DynamoDBClient
  readonly #tableName: string

  constructor(options: DynamoDbRunStateOptions) {
    this.#client = options.client
    this.#tableName = options.tableName
  }

  async read(): Promise<DueSince> {
    const { Item } = await this.#client.send(
      new GetItemCommand({
        TableName: this.#tableName,
        Key: { pk: { S: DUE_ROW } },
        ConsistentRead: true
      })
    )
    const since = Item?.since?.M
    return since === undefined ? {} : (unmarshall(since) as DueSince)
  }

  async write(since: DueSince): Promise<void> {
    await this.#client.send(
      new PutItemCommand({
        TableName: this.#tableName,
        Item: {
          pk: { S: DUE_ROW },
          since: { M: marshall(since) }
        }
      })
    )
  }
}
