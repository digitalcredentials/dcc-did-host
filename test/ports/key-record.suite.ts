import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { VersionConflictError } from '../../src/core/errors.js'
import type { KeyRecordEntry, KeyRecordPort } from '../../src/core/ports.js'

export interface KeyRecordFixture {
  port: KeyRecordPort
  /** Another instance of the adapter over the same store as `port`. */
  reopen: () => KeyRecordPort
  cleanup?: () => Promise<void>
}

const QA_DID = 'did:webvh:QmSCID:id.staging.dccommons.org:u:qa'

const qa: KeyRecordEntry = {
  did: QA_DID,
  subject: 'qa',
  keys: [
    { ref: 'update-1', role: 'update', status: 'current' },
    {
      ref: 'signing-1',
      role: 'signing',
      verificationMethodId: `${QA_DID}#z6MkSigning1`,
      status: 'current'
    }
  ]
}

/** The key-record contract. Every adapter of the port passes it. */
export function keyRecordSuite(
  name: string,
  create: () => Promise<KeyRecordFixture>
): void {
  describe(`KeyRecordPort: ${name}`, () => {
    let fixture: KeyRecordFixture
    let record: KeyRecordPort

    beforeEach(async () => {
      fixture = await create()
      record = fixture.port
    })
    afterEach(async () => {
      await fixture.cleanup?.()
    })

    it('returns undefined for a DID with no entry', async () => {
      expect(await record.get(QA_DID)).toBeUndefined()
    })

    it('creates an entry when the expected version is null', async () => {
      const version = await record.put(qa, null)
      expect(await record.get(QA_DID)).toEqual({ value: qa, version })
    })

    it('keeps an entry with no keys and no log (a DID hosted elsewhere)', async () => {
      const external: KeyRecordEntry = {
        did: 'did:web:example.edu',
        subject: 'example-edu',
        keys: []
      }
      const version = await record.put(external, null)
      expect(await record.get(external.did)).toEqual({
        value: external,
        version
      })
    })

    it('keeps an entry with a signing key and no update key', async () => {
      const signingOnly: KeyRecordEntry = {
        did: 'did:web:example.edu',
        subject: 'example-edu',
        keys: [{ ref: 'signing-9', role: 'signing', status: 'current' }]
      }
      await record.put(signingOnly, null)
      expect((await record.get(signingOnly.did))?.value).toEqual(signingOnly)
    })

    it('keeps every lifecycle field of an entry and its keys', async () => {
      const lived: KeyRecordEntry = {
        did: QA_DID,
        subject: 'qa',
        created: '2026-01-05T00:00:00Z',
        retired: '2026-03-01T00:00:00.000Z',
        keys: [
          {
            ref: 'update-1',
            role: 'update',
            status: 'retired',
            publicKeyMultibase: 'z6MkUpdate1',
            retired: '2026-02-01T00:00:00.000Z',
            compromised: '2026-02-01T00:00:00.000Z',
            deletionScheduled: '2026-02-01T00:00:00.000Z'
          },
          {
            ref: 'update-2',
            role: 'update',
            status: 'current',
            publicKeyMultibase: 'z6MkUpdate2',
            published: '2026-02-01T00:00:00.000Z',
            activated: '2026-02-01T00:00:00.000Z'
          },
          {
            ref: 'signing-1',
            role: 'signing',
            verificationMethodId: `${QA_DID}#z6MkSigning1`,
            status: 'retired',
            retired: '2026-01-12T01:00:00.000Z',
            deletionScheduled: '2026-01-13T01:00:00.000Z',
            removed: '2026-02-11T01:00:00.000Z'
          },
          {
            ref: 'signing-2',
            role: 'signing',
            verificationMethodId: `${QA_DID}#z6MkSigning2`,
            status: 'pending',
            publicKeyMultibase: 'z6MkSigning2',
            published: '2026-01-12T00:00:00.000Z'
          }
        ]
      }
      await record.put(lived, null)
      expect((await record.get(QA_DID))?.value).toEqual(lived)
      expect((await fixture.reopen().get(QA_DID))?.value).toEqual(lived)
    })

    it('refuses to create an entry that already exists', async () => {
      await record.put(qa, null)
      await expect(record.put(qa, null)).rejects.toBeInstanceOf(
        VersionConflictError
      )
    })

    it('replaces an entry when the expected version matches', async () => {
      const v1 = await record.put(qa, null)
      const rotated: KeyRecordEntry = {
        ...qa,
        keys: [
          qa.keys[0]!,
          { ...qa.keys[1]!, status: 'retired' },
          {
            ref: 'signing-2',
            role: 'signing',
            verificationMethodId: `${QA_DID}#z6MkSigning2`,
            status: 'current'
          }
        ]
      }
      const v2 = await record.put(rotated, v1)
      expect(v2).not.toBe(v1)
      expect(await record.get(QA_DID)).toEqual({ value: rotated, version: v2 })
    })

    it('refuses a stale version and keeps the newer entry', async () => {
      const v1 = await record.put(qa, null)
      const newer = { ...qa, keys: [] }
      const v2 = await record.put(newer, v1)
      await expect(record.put(qa, v1)).rejects.toBeInstanceOf(
        VersionConflictError
      )
      expect(await record.get(QA_DID)).toEqual({ value: newer, version: v2 })
    })

    it('refuses a version for an entry that does not exist', async () => {
      await expect(record.put(qa, '1')).rejects.toBeInstanceOf(
        VersionConflictError
      )
      expect(await record.get(QA_DID)).toBeUndefined()
    })

    it('lets only one of two racing creates win', async () => {
      const results = await Promise.allSettled([
        record.put(qa, null),
        record.put({ ...qa, keys: [] }, null)
      ])
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      const lost = results.filter((r) => r.status === 'rejected')
      expect(lost).toHaveLength(1)
      expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        VersionConflictError
      )
    })

    it('lets only one of two racing creates win across instances', async () => {
      const other = fixture.reopen()
      const results = await Promise.allSettled([
        record.put(qa, null),
        other.put({ ...qa, keys: [] }, null)
      ])
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      const lost = results.filter((r) => r.status === 'rejected')
      expect(lost).toHaveLength(1)
      expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        VersionConflictError
      )
    })

    it('lets only one of two racing updates win across instances', async () => {
      const v1 = await record.put(qa, null)
      const other = fixture.reopen()
      const results = await Promise.allSettled([
        record.put({ ...qa, keys: [] }, v1),
        other.put({ ...qa, keys: [qa.keys[0]!] }, v1)
      ])
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1)
    })

    it('keeps racing writes to different DIDs across instances', async () => {
      const other = fixture.reopen()
      const dids = ['d1', 'd2', 'd3', 'd4'].map(
        (name) => `did:webvh:QmSCID:id.staging.dccommons.org:u:${name}`
      )
      await Promise.all(
        dids.map((did, i) =>
          (i % 2 === 0 ? record : other).put(
            { did, subject: did.split(':').pop()!, keys: [] },
            null
          )
        )
      )
      expect((await record.list()).map((e) => e.value.did)).toEqual(dids)
    })

    it('sees writes made through another instance', async () => {
      const version = await fixture.reopen().put(qa, null)
      expect(await record.get(QA_DID)).toEqual({ value: qa, version })
    })

    it.each(['constructor', '__proto__', 'toString'])(
      'treats %j as an ordinary key',
      async (did) => {
        expect(await record.get(did)).toBeUndefined()
        const entry = { did, subject: 'odd', keys: [] }
        const version = await record.put(entry, null)
        expect(await record.get(did)).toEqual({ value: entry, version })
        expect(await record.list()).toEqual([{ value: entry, version }])
      }
    )

    it('does not let callers change stored entries by mutation', async () => {
      const entry = structuredClone(qa)
      await record.put(entry, null)
      entry.keys.pop()
      const read = await record.get(QA_DID)
      read!.value.keys.pop()
      expect((await record.get(QA_DID))?.value).toEqual(qa)
    })

    it('lists every entry with its version, sorted by DID', async () => {
      const test: KeyRecordEntry = {
        did: 'did:webvh:QmOther:id.staging.dccommons.org:u:test',
        subject: 'test',
        keys: []
      }
      const qaVersion = await record.put(qa, null)
      const testVersion = await record.put(test, null)
      expect(await record.list()).toEqual(
        [
          { value: qa, version: qaVersion },
          { value: test, version: testVersion }
        ].sort((a, b) => (a.value.did < b.value.did ? -1 : 1))
      )
    })

    it('lists nothing when empty', async () => {
      expect(await record.list()).toEqual([])
    })
  })
}
