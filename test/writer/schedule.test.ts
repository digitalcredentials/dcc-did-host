import { describe, expect, it } from 'vitest'
import { ReconcileError } from '../../src/core/reconcile.js'
import { UnknownEventError } from '../../src/writer/handler.js'
import { OVERDUE_AFTER_SECONDS } from '../../src/writer/due.js'
import {
  context,
  ENV,
  NOW,
  okResult,
  scheduleEvent,
  setup,
  SUBJECTS_PATH,
  SUBJECTS_SHA
} from './helpers.js'

describe('the hourly schedule', () => {
  it('runs reconcile against the subjects file in its event', async () => {
    const s = setup()
    const result = await s.handler(scheduleEvent, context())
    expect(result).toEqual({ status: 'reconciled', result: okResult() })
    expect(s.readSubjects).toHaveBeenCalledWith(SUBJECTS_PATH, SUBJECTS_SHA)
    expect(s.reconcile).toHaveBeenCalledWith({ now: NOW })
    expect(s.events()).toEqual(['RECONCILE_STARTED', 'RECONCILE_DONE'])
    expect(s.lease.holder).toBeUndefined()
  })

  it('exits cleanly, doing nothing, when the lease is held', async () => {
    const s = setup()
    s.lease.holder = { owner: 'deploy', expiresAt: NOW.getTime() + 1000 }
    const result = await s.handler(scheduleEvent, context())
    expect(result).toEqual({ status: 'skipped', reason: 'lease-held' })
    expect(s.reconcile).not.toHaveBeenCalled()
    expect(s.sleep).not.toHaveBeenCalled()
    expect(s.events()).toEqual(['RECONCILE_SKIPPED'])
    // It did not take or release the other run's lease.
    expect(s.lease.holder?.owner).toBe('deploy')
    expect(s.lease.released).toEqual([])
  })

  it('takes over a lease that has expired', async () => {
    const s = setup()
    s.lease.holder = { owner: 'died', expiresAt: NOW.getTime() - 1 }
    const result = await s.handler(scheduleEvent, context())
    expect(result).toMatchObject({ status: 'reconciled' })
    expect(s.lease.acquired).toEqual(['request-1'])
  })

  it('throws when reconcile fails, so Lambda counts an error, and releases the lease', async () => {
    const s = setup({
      reconcile: async () => {
        throw new ReconcileError([{ name: 'qa', error: new Error('boom') }], {
          subjects: []
        })
      }
    })
    await expect(s.handler(scheduleEvent, context())).rejects.toBeInstanceOf(
      ReconcileError
    )
    expect(s.lease.holder).toBeUndefined()
    expect(s.events()).toContain('RECONCILE_FAILED')
    const failed = s.lines().find((l) => l.event === 'RECONCILE_FAILED')
    expect(failed).toMatchObject({
      level: 'ERROR',
      failedSubjects: ['qa'],
      errorName: 'ReconcileError'
    })
  })

  it('throws, doing no work, when a signer tag has no role', async () => {
    const s = setup({
      env: { ...ENV, SIGNER_ROLES: JSON.stringify({ qa: ENV.WRITER_ROLE_ARN }) }
    })
    await expect(s.handler(scheduleEvent, context())).rejects.toThrow(
      /signer tag\(s\) test/
    )
    expect(s.lease.acquired).toEqual([])
    expect(s.reconcile).not.toHaveBeenCalled()
  })

  it('throws, doing no work, when the settings do not read', async () => {
    const s = setup({ env: {} })
    await expect(s.handler(scheduleEvent, context())).rejects.toThrow(
      /ENVIRONMENT/
    )
    expect(s.reconcile).not.toHaveBeenCalled()
  })

  it('does not accept an event of another shape', async () => {
    const s = setup()
    await expect(
      s.handler({ kind: 'other' }, context())
    ).rejects.toBeInstanceOf(UnknownEventError)
    expect(s.events()).toEqual(['UNKNOWN_EVENT'])
  })

  it('does not log the event it was given', async () => {
    const s = setup()
    await expect(
      s.handler(
        { secret: 'do-not-log-this', headers: { authorization: 'x' } },
        context()
      )
    ).rejects.toBeInstanceOf(UnknownEventError)
    expect(JSON.stringify(s.lines())).not.toContain('do-not-log-this')
  })

  describe('overdue mints', () => {
    const failing = () =>
      setup({
        reconcile: async () => {
          throw new ReconcileError([{ name: 'qa', error: new Error('boom') }], {
            subjects: []
          })
        }
      })

    it('notes when a subject first failed to mint, and says nothing of it yet', async () => {
      const s = failing()
      await expect(s.handler(scheduleEvent, context())).rejects.toThrow()
      expect(s.due.since).toEqual({
        qa: NOW.toISOString(),
        test: NOW.toISOString()
      })
      expect(s.events()).not.toContain('ROTATION_OVERDUE')
    })

    it('logs ROTATION_OVERDUE once the oldest due mint is over a day late', async () => {
      const s = failing()
      await expect(s.handler(scheduleEvent, context())).rejects.toThrow()
      s.clock.now = new Date(
        NOW.getTime() + (OVERDUE_AFTER_SECONDS + 3600) * 1000
      )
      await expect(s.handler(scheduleEvent, context())).rejects.toThrow()
      const overdue = s.lines().filter((l) => l.event === 'ROTATION_OVERDUE')
      expect(overdue).toHaveLength(1)
      expect(overdue[0]).toMatchObject({
        level: 'ERROR',
        action: 'mint',
        dueSeconds: OVERDUE_AFTER_SECONDS + 3600,
        overdueSeconds: 3600
      })
      // The time a subject first failed is kept, not moved by later runs.
      expect(s.due.since.qa).toBe(NOW.toISOString())
    })

    it('uses the created time of a mint left unfinished', async () => {
      const s = failing()
      await s.aws.keyRecord.put(
        {
          did: 'did:webvh:abc:id.test.dccommons.org:u:qa',
          subject: 'qa',
          keys: [],
          created: '2026-12-10T00:00:00Z',
          minting: true
        },
        null
      )
      await expect(s.handler(scheduleEvent, context())).rejects.toThrow()
      expect(s.due.since.qa).toBe('2026-12-10T00:00:00Z')
      const overdue = s.lines().find((l) => l.event === 'ROTATION_OVERDUE')
      expect(overdue).toMatchObject({ subject: 'qa' })
    })

    it('logs an overdue rotation by the time the key record says it fell due', async () => {
      const s = failing()
      // Minted 9 days ago with 7-day rotation: due 2 days ago.
      for (const name of ['qa', 'test']) {
        await s.aws.keyRecord.put(
          {
            did: `did:webvh:abc:id.test.dccommons.org:u:${name}`,
            subject: name,
            created: new Date(NOW.getTime() - 9 * 86400_000).toISOString(),
            keys: [
              {
                ref: `s-${name}`,
                role: 'signing',
                status: 'current',
                verificationMethodId: `did:webvh:abc:id.test.dccommons.org:u:${name}#z6Mk${name}`
              }
            ]
          },
          null
        )
      }
      await expect(s.handler(scheduleEvent, context())).rejects.toThrow()
      expect(Object.keys(s.due.since)).toEqual(['qa:rotate', 'test:rotate'])
      const overdue = s.lines().find((l) => l.event === 'ROTATION_OVERDUE')
      expect(overdue).toMatchObject({
        subject: 'qa',
        action: 'rotate',
        dueSeconds: 2 * 86400,
        overdueSeconds: 86400
      })
    })

    it('forgets a subject once a run reconciles it', async () => {
      const s = failing()
      await expect(s.handler(scheduleEvent, context())).rejects.toThrow()
      s.reconcile.mockResolvedValue(okResult())
      await s.handler(scheduleEvent, context())
      expect(s.due.since).toEqual({})
    })

    it('does not count a retired subject, nor one already minted', async () => {
      const s = failing()
      await s.aws.keyRecord.put(
        {
          did: 'did:webvh:abc:id.test.dccommons.org:u:test',
          subject: 'test',
          keys: []
        },
        null
      )
      await expect(s.handler(scheduleEvent, context())).rejects.toThrow()
      expect(Object.keys(s.due.since)).toEqual(['qa'])
    })

    it('does not fail the run, or hide its failure, if it cannot record due times', async () => {
      const s = failing()
      s.due.read = async () => {
        throw new Error('table unreadable')
      }
      await expect(s.handler(scheduleEvent, context())).rejects.toThrow(
        /reconcile failed/
      )
      expect(s.events()).toContain('DUE_TRACKING_FAILED')
    })
  })
})
