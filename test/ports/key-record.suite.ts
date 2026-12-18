import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { VersionConflictError } from '../../src/core/errors.js'
import type { KeyRecordEntry, KeyRecordPort } from '../../src/core/ports.js'

export interface KeyRecordFixture {
  port: KeyRecordPort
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
