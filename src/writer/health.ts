import { Hono } from 'hono'
import { describeError, type Logger } from './logger.js'
import type { SettingsResult } from './settings.js'

/** The calls `/health/ready` makes. Each rejects if the dependency is unreadable. */
export interface HealthChecks {
  /** Read the key record table (a read of an item that is not there). */
  keyRecordTable(): Promise<void>
  /** Reach the bucket. */
  bucket(): Promise<void>
}

export interface HealthOptions {
  settings: SettingsResult
  /** Built only once the settings have read. */
  checks: () => HealthChecks
  log: Logger
  /** Each check gets this long; the platform allows 2 seconds in all. */
  timeoutMs?: number
}

/** Each check's budget: together with the settings they answer within 2 seconds. */
export const HEALTH_CHECK_TIMEOUT_MS = 1_500

/**
 * The Hono app behind the Function URL, for CloudFront's `/health/*`.
 *
 * `GET /health/ready` answers 200 `{"status":"ready","build":{"repo","sha"}}`
 * or 503 with `problems` naming what is wrong: a setting that did not read
 * (by name), or the table or bucket it could not reach. It writes nothing
 * and carries no values, ARNs or detail of any DID: the route is public.
 */
export function healthApp(options: HealthOptions): Hono {
  const { settings, log } = options
  const timeoutMs = options.timeoutMs ?? HEALTH_CHECK_TIMEOUT_MS
  const app = new Hono()

  app.get('/health/ready', async (c) => {
    const problems: string[] = []
    if (!settings.ok) {
      for (const { name, problem } of settings.problems) {
        problems.push(`setting ${name} ${problem}`)
      }
    } else {
      const checks = options.checks()
      const results = await Promise.all([
        attempt(checks.keyRecordTable(), timeoutMs),
        attempt(checks.bucket(), timeoutMs)
      ])
      if (results[0] !== undefined) {
        problems.push('the key record table cannot be read')
        log.error('HEALTH_CHECK_FAILED', {
          check: 'keyRecordTable',
          ...results[0]
        })
      }
      if (results[1] !== undefined) {
        problems.push('the bucket cannot be read')
        log.error('HEALTH_CHECK_FAILED', { check: 'bucket', ...results[1] })
      }
    }
    const build = settings.ok ? { build: settings.settings.build } : {}
    if (problems.length === 0) return c.json({ status: 'ready', ...build })
    return c.json({ status: 'not-ready', ...build, problems }, 503)
  })

  app.notFound((c) => c.json({ error: 'not found' }, 404))
  return app
}

/** Undefined if the check passed in time; otherwise what to log about it. */
async function attempt(
  check: Promise<void>,
  timeoutMs: number
): Promise<{ errorName: string; errorMessage: string } | undefined> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      check,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`took longer than ${timeoutMs} ms`)),
          timeoutMs
        )
      })
    ])
    return undefined
  } catch (error) {
    return describeError(error)
  } finally {
    clearTimeout(timer)
  }
}
