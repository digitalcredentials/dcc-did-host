import { describe, expect, it } from 'vitest'
import { ReconcileError } from '../../src/core/reconcile.js'
import {
  putResponse,
  RESPOND_RETRY_MS
} from '../../src/writer/custom-resource.js'
import { LEASE_GRACE_MS, LEASE_POLL_MS } from '../../src/writer/run.js'
import { SubjectsFileRefusedError } from '../../src/writer/subjects-file.js'
import {
  context,
  customResourceEvent,
  ENV,
  okResult,
  sentResponse,
  setup,
  SUBJECTS_PATH,
  SUBJECTS_SHA
} from './helpers.js'

describe('the custom resource', () => {
  for (const type of ['Create', 'Update'] as const) {
    it(`${type} reconciles against the subjects file the properties name and answers SUCCESS`, async () => {
      const s = setup()
      const result = await s.handler(customResourceEvent(type), context())
      expect(result).toEqual({ status: 'answered' })
      expect(s.readSubjects).toHaveBeenCalledWith(SUBJECTS_PATH, SUBJECTS_SHA)
      expect(s.reconcile).toHaveBeenCalledTimes(1)
      expect(s.respond.mock.calls[0]![0]).toBe(
        'https://cloudformation-custom-resource-response.example/signed'
      )
      const response = sentResponse(s)
      expect(response).toMatchObject({
        Status: 'SUCCESS',
        PhysicalResourceId: 'reconcile-Reconcile',
        Data: { subjects: '2' }
      })
      const body = JSON.parse(s.respond.mock.calls[0]![1])
      expect(body).toMatchObject({
        StackId: expect.any(String),
        RequestId: 'cfn-request-1',
        LogicalResourceId: 'Reconcile'
      })
    })
  }

  it('Delete does nothing and answers SUCCESS, even with unusable settings', async () => {
    const s = setup({ env: {} })
    await s.handler(customResourceEvent('Delete'), context())
    expect(s.reconcile).not.toHaveBeenCalled()
    expect(s.readSubjects).not.toHaveBeenCalled()
    expect(s.lease.acquired).toEqual([])
    expect(sentResponse(s).Status).toBe('SUCCESS')
  })

  it('answers FAILED, with the reason, when reconcile fails, so the deploy fails', async () => {
    const failing = new ReconcileError(
      [{ name: 'qa', error: new Error('boom') }],
      {
        subjects: [{ name: 'test', action: 'minted' }]
      }
    )
    const s = setup({
      reconcile: async () => {
        throw failing
      }
    })
    await s.handler(customResourceEvent('Update'), context())
    const response = sentResponse(s)
    expect(response.Status).toBe('FAILED')
    expect(response.Reason).toContain('ReconcileError')
    expect(response.Reason).toContain('qa: boom')
    expect(s.events()).toContain('CUSTOM_RESOURCE_FAILED')
  })

  it('releases the lease after a failed reconcile', async () => {
    const s = setup({
      reconcile: async () => {
        throw new Error('boom')
      }
    })
    await s.handler(customResourceEvent('Create'), context())
    expect(s.lease.holder).toBeUndefined()
    expect(s.lease.released).toEqual(['request-1'])
  })

  it('answers FAILED for a subjects file the build refuses', async () => {
    const s = setup()
    s.readSubjects.mockRejectedValue(
      new SubjectsFileRefusedError('the subjects file has the wrong hash')
    )
    await s.handler(customResourceEvent('Create'), context())
    expect(sentResponse(s)).toMatchObject({
      Status: 'FAILED',
      Reason: expect.stringContaining('wrong hash')
    })
    expect(s.reconcile).not.toHaveBeenCalled()
    expect(s.lease.acquired).toEqual([])
  })

  it('answers FAILED when the properties are missing', async () => {
    const s = setup()
    await s.handler(customResourceEvent('Create', {}), context())
    expect(sentResponse(s).Status).toBe('FAILED')
    expect(s.reconcile).not.toHaveBeenCalled()
  })

  it('answers FAILED, naming the settings, when they do not read', async () => {
    const s = setup({
      env: { ...ENV, ROTATION_DAYS: '0', BUILD_SHA: undefined }
    })
    await s.handler(customResourceEvent('Create'), context())
    const response = sentResponse(s)
    expect(response.Status).toBe('FAILED')
    expect(response.Reason).toContain('ROTATION_DAYS')
    expect(response.Reason).toContain('BUILD_SHA')
  })

  it('answers FAILED when a subject has a signer tag with no role, before any work', async () => {
    const s = setup({ env: { ...ENV, SIGNER_ROLES: '{}' } })
    await s.handler(customResourceEvent('Create'), context())
    const response = sentResponse(s)
    expect(response.Status).toBe('FAILED')
    expect(response.Reason).toContain('qa, test')
    expect(s.lease.acquired).toEqual([])
    expect(s.reconcile).not.toHaveBeenCalled()
  })

  describe('when the lease is held', () => {
    it('waits for it, then reconciles', async () => {
      const s = setup()
      const ctx = context(300_000)
      s.lease.holder = {
        owner: 'hourly',
        expiresAt: s.clock.now.getTime() + 60_000
      }
      s.sleep.mockImplementation(async (ms) => {
        // The hourly run finishes while the deploy waits.
        s.lease.holder = undefined
        ctx.remaining -= ms
      })
      await s.handler(customResourceEvent('Update'), ctx)
      expect(s.sleep).toHaveBeenCalledWith(LEASE_POLL_MS)
      expect(s.reconcile).toHaveBeenCalledTimes(1)
      expect(sentResponse(s).Status).toBe('SUCCESS')
    })

    it('fails the deploy if it is still held when there is too little time left', async () => {
      const s = setup()
      const ctx = context(300_000)
      s.lease.holder = {
        owner: 'hourly',
        expiresAt: s.clock.now.getTime() + 10_000_000
      }
      s.sleep.mockImplementation(async (ms) => {
        ctx.remaining -= ms * 10
      })
      await s.handler(customResourceEvent('Update'), ctx)
      const response = sentResponse(s)
      expect(response.Status).toBe('FAILED')
      expect(response.Reason).toContain('lease')
      expect(s.reconcile).not.toHaveBeenCalled()
      expect(s.lease.holder?.owner).toBe('hourly')
    })
  })

  it('gives the lease an expiry past the invocation, so a dead run does not hold it for long', async () => {
    const s = setup()
    const seen: number[] = []
    const tryAcquire = s.lease.tryAcquire.bind(s.lease)
    s.lease.tryAcquire = async (owner, now, expiresAt) => {
      seen.push(expiresAt.getTime() - now.getTime())
      return tryAcquire(owner, now, expiresAt)
    }
    await s.handler(customResourceEvent('Create'), context(300_000))
    expect(seen).toEqual([300_000 + LEASE_GRACE_MS])
  })

  it('still reports reconcile outcomes it did not fail on', async () => {
    const s = setup({ reconcile: async () => okResult(['qa']) })
    await s.handler(customResourceEvent('Create'), context())
    expect(sentResponse(s).Data).toEqual({ subjects: '1' })
  })

  it('answers FAILED when reconcile runs past the time the function has', async () => {
    const s = setup({ reconcile: () => new Promise(() => undefined) })
    await s.handler(customResourceEvent('Update'), context(5_060))
    const response = sentResponse(s)
    expect(response.Status).toBe('FAILED')
    expect(response.Reason).toContain('RunTimedOutError')
    expect(s.events()).toContain('CUSTOM_RESOURCE_FAILED')
  })

  it('does not answer FAILED for a run that finishes in time', async () => {
    const s = setup()
    await s.handler(customResourceEvent('Update'), context(5_060))
    expect(sentResponse(s).Status).toBe('SUCCESS')
  })

  describe('when CloudFormation cannot be told', () => {
    it('tries once more after a wait, for Delete too', async () => {
      for (const type of ['Create', 'Delete'] as const) {
        const s = setup()
        s.respond
          .mockRejectedValueOnce(new Error('connection reset'))
          .mockResolvedValue(undefined)
        await s.handler(customResourceEvent(type), context())
        expect(s.respond).toHaveBeenCalledTimes(2)
        expect(s.sleep).toHaveBeenCalledWith(RESPOND_RETRY_MS)
        expect(s.events()).toContain('CUSTOM_RESOURCE_RESPONSE_FAILED')
      }
    })

    it('then logs the error without the URL and throws', async () => {
      const event = customResourceEvent('Create')
      const s = setup()
      s.respond.mockRejectedValue(
        new Error(`socket hang up at ${event.ResponseURL}?X-Amz-Signature=sig`)
      )
      const failure = await s.handler(event, context()).then(
        () => undefined,
        (error: Error) => error
      )
      expect(failure?.message).toMatch(/could not be answered/)
      expect(s.respond).toHaveBeenCalledTimes(2)
      const logged = JSON.stringify(s.lines()) + failure?.message
      expect(logged).not.toContain('X-Amz-Signature')
      expect(logged).not.toContain('cloudformation-custom-resource-response')
      expect(
        s.lines().filter((l) => l.event === 'CUSTOM_RESOURCE_RESPONSE_FAILED')
      ).toHaveLength(2)
    })
  })

  describe('the response URL', () => {
    it.each([
      ['http://bucket.s3.amazonaws.com/x', /https/],
      ['https://evil.example.org/x', /amazonaws\.com/],
      ['https://amazonaws.com.evil.example/x', /amazonaws\.com/],
      ['https://notamazonaws.com/x', /amazonaws\.com/],
      ['not a url', /not a URL/]
    ])('is refused when it is %s', async (url, reason) => {
      await expect(putResponse(url, '{}')).rejects.toThrow(reason)
    })
  })
})
