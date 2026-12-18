import { describe, expect, it } from 'vitest'
import { healthApp } from '../../src/writer/health.js'
import { readSettings } from '../../src/writer/settings.js'
import { createLogger } from '../../src/writer/logger.js'
import { context, ENV, setup } from './helpers.js'

function request(path = '/health/ready', method = 'GET') {
  return {
    rawPath: path,
    rawQueryString: '',
    headers: {
      host: 'abc.lambda-url.us-east-1.on.aws',
      authorization: 'secret'
    },
    requestContext: { http: { method } },
    isBase64Encoded: false
  }
}

describe('/health/ready through the Function URL', () => {
  it('answers 200 with the build', async () => {
    const s = setup()
    const result = await s.handler(request(), context())
    expect(result).toMatchObject({ statusCode: 200, isBase64Encoded: false })
    const { body, headers } = result as {
      body: string
      headers: Record<string, string>
    }
    expect(headers['content-type']).toContain('application/json')
    expect(JSON.parse(body)).toEqual({
      status: 'ready',
      build: { repo: 'dcc-did-host', sha: 'a'.repeat(40) }
    })
    expect(s.health.keyRecordTable).toHaveBeenCalledTimes(1)
    expect(s.health.bucket).toHaveBeenCalledTimes(1)
  })

  it('writes nothing and runs no reconcile', async () => {
    const s = setup()
    await s.handler(request(), context())
    expect(s.reconcile).not.toHaveBeenCalled()
    expect(s.lease.acquired).toEqual([])
  })

  it('answers 503 naming the table when it cannot be read, without the error', async () => {
    const s = setup()
    s.health.keyRecordTable.mockRejectedValue(
      new Error('arn:aws:dynamodb:secret-table')
    )
    const { statusCode, body } = (await s.handler(request(), context())) as {
      statusCode: number
      body: string
    }
    expect(statusCode).toBe(503)
    const json = JSON.parse(body)
    expect(json.status).toBe('not-ready')
    expect(json.problems).toEqual(['the key record table cannot be read'])
    expect(body).not.toContain('secret-table')
    // The detail goes to the log instead.
    expect(JSON.stringify(s.lines())).toContain('secret-table')
  })

  it('answers 503 naming the bucket when it cannot be read', async () => {
    const s = setup()
    s.health.bucket.mockRejectedValue(new Error('denied'))
    const { statusCode, body } = (await s.handler(request(), context())) as {
      statusCode: number
      body: string
    }
    expect(statusCode).toBe(503)
    expect(JSON.parse(body).problems).toEqual(['the bucket cannot be read'])
  })

  it('answers 503 for a check that takes too long', async () => {
    const settings = readSettings(ENV)
    const app = healthApp({
      settings,
      log: createLogger({ write: () => undefined }),
      timeoutMs: 20,
      checks: () => ({
        keyRecordTable: () => new Promise<void>(() => undefined),
        bucket: async () => undefined
      })
    })
    const response = await app.request('/health/ready')
    expect(response.status).toBe(503)
    expect(
      ((await response.json()) as { problems: string[] }).problems
    ).toEqual(['the key record table cannot be read'])
  })

  it('answers 503 naming the settings that did not read, without their values', async () => {
    const s = setup({
      env: {
        ...ENV,
        WRITER_ROLE_ARN: 'not-an-arn-with-this-value',
        BUCKET_NAME: undefined
      }
    })
    const { statusCode, body } = (await s.handler(request(), context())) as {
      statusCode: number
      body: string
    }
    expect(statusCode).toBe(503)
    const json = JSON.parse(body)
    expect(json.problems).toEqual([
      'setting BUCKET_NAME is not set',
      'setting WRITER_ROLE_ARN must be an IAM role ARN'
    ])
    expect(body).not.toContain('this-value')
    expect(s.health.bucket).not.toHaveBeenCalled()
  })

  it('answers 404 for any other path, and 404 for other methods on the health path', async () => {
    const s = setup()
    for (const r of [
      request('/health/other'),
      request('/u/qa/did.json'),
      request('/health/ready', 'POST')
    ]) {
      const result = (await s.handler(r, context())) as { statusCode: number }
      expect(result.statusCode).toBe(404)
    }
  })

  it('does not log the request headers', async () => {
    const s = setup()
    s.health.bucket.mockRejectedValue(new Error('denied'))
    await s.handler(request(), context())
    expect(JSON.stringify(s.lines())).not.toContain('secret')
  })
})
