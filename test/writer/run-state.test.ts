import { DeleteItemCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DUE_ROW,
  DynamoDbDueTimes,
  DynamoDbKeyRecord,
  DynamoDbLease,
  LEASE_ROW
} from '../../src/adapters/aws/index.js'
import { fakeDynamoDb } from '../adapters/aws/fakes.js'

const TABLE = 'dcc-test-dcc-did-host-key-record'
const T0 = new Date('2026-12-18T12:00:00Z')
const after = (seconds: number) => new Date(T0.getTime() + seconds * 1000)

describe('DynamoDbLease (mocked DynamoDB)', () => {
  let fake: ReturnType<typeof fakeDynamoDb>
  const lease = () =>
    new DynamoDbLease({ client: new DynamoDBClient({}), tableName: TABLE })

  beforeEach(() => {
    fake = fakeDynamoDb()
  })
  afterEach(() => {
    fake.mock.restore()
  })

  it('is taken by one owner at a time', async () => {
    expect(await lease().tryAcquire('a', T0, after(300))).toBe(true)
    expect(await lease().tryAcquire('b', after(1), after(301))).toBe(false)
    expect(fake.items.get(LEASE_ROW)?.owner?.S).toBe('a')
  })

  it('can be taken once it has expired', async () => {
    await lease().tryAcquire('a', T0, after(300))
    expect(await lease().tryAcquire('b', after(299), after(600))).toBe(false)
    expect(await lease().tryAcquire('b', after(301), after(600))).toBe(true)
    expect(fake.items.get(LEASE_ROW)?.owner?.S).toBe('b')
  })

  it('is released by its owner, and only by its owner, without a delete', async () => {
    await lease().tryAcquire('a', T0, after(300))
    await lease().release('b')
    expect(await lease().tryAcquire('c', after(1), after(301))).toBe(false)
    await lease().release('a')
    // Expired, not deleted: the writer's role may not delete from the table.
    expect(fake.items.get(LEASE_ROW)?.expiresAt?.N).toBe('0')
    expect(fake.mock.commandCalls(DeleteItemCommand)).toHaveLength(0)
    expect(await lease().tryAcquire('b', after(1), after(301))).toBe(true)
  })

  it('releasing a lease that is gone changes nothing and does not throw', async () => {
    await lease().release('a')
    expect(fake.items.size).toBe(0)
  })

  it('fails a test that deletes: the fake table refuses DeleteItem', async () => {
    await expect(
      new DynamoDBClient({}).send(
        new DeleteItemCommand({
          TableName: TABLE,
          Key: { pk: { S: LEASE_ROW } }
        })
      )
    ).rejects.toMatchObject({ name: 'AccessDeniedException' })
  })

  it('is not a key record entry, and does not disturb them', async () => {
    const record = new DynamoDbKeyRecord({
      client: new DynamoDBClient({}),
      tableName: TABLE
    })
    await record.put(
      { did: 'did:webvh:abc:id.test:u:qa', subject: 'qa', keys: [] },
      null
    )
    await lease().tryAcquire('a', T0, after(300))
    await new DynamoDbDueTimes({
      client: new DynamoDBClient({}),
      tableName: TABLE
    }).write({ qa: T0.toISOString() })
    expect((await record.list()).map((e) => e.value.did)).toEqual([
      'did:webvh:abc:id.test:u:qa'
    ])
    for (const pk of [LEASE_ROW, DUE_ROW]) {
      expect(pk.startsWith('did:')).toBe(false)
      expect(fake.items.get(pk)?.type).toBeUndefined()
    }
  })
})

describe('DynamoDbDueTimes (mocked DynamoDB)', () => {
  let fake: ReturnType<typeof fakeDynamoDb>
  const due = () =>
    new DynamoDbDueTimes({ client: new DynamoDBClient({}), tableName: TABLE })

  beforeEach(() => {
    fake = fakeDynamoDb()
  })
  afterEach(() => {
    fake.mock.restore()
  })

  it('reads nothing as empty, and reads back what it wrote', async () => {
    expect(await due().read()).toEqual({})
    await due().write({
      qa: '2026-12-17T00:00:00Z',
      test: '2026-12-18T00:00:00Z'
    })
    expect(await due().read()).toEqual({
      qa: '2026-12-17T00:00:00Z',
      test: '2026-12-18T00:00:00Z'
    })
    await due().write({})
    expect(await due().read()).toEqual({})
  })
})
