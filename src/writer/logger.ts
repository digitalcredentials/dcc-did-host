/**
 * The writer's one logger: every line is a JSON object with a `timestamp`, a
 * `level`, a fixed UPPER_SNAKE `event` name and optional fields. Metric
 * filters match on `$.event`.
 *
 * Lines go to stdout as they are, not through `console`: with the function's
 * log format set to JSON, Lambda nests a console argument under `message`,
 * and a filter on the top-level `$.event` would not see it. Lambda reads the
 * level from `level` and filters by `timestamp`.
 *
 * Never pass a request header, a whole event, a secret or an email address.
 * Errors go through `describeError`, which keeps the name and message only.
 * Any text in a field that looks like an email address is replaced with
 * `[an address]` all the same.
 */

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'

export type LogFields = Record<string, unknown>

export interface Logger {
  debug(event: string, fields?: LogFields): void
  info(event: string, fields?: LogFields): void
  warn(event: string, fields?: LogFields): void
  error(event: string, fields?: LogFields): void
}

const ADDRESS =
  /[A-Za-z0-9._%+'!#$&*=?^{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g

function scrubbed(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(ADDRESS, '[an address]')
  if (Array.isArray(value)) return value.map(scrubbed)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, scrubbed(inner)])
    )
  }
  return value
}

/** An error's name and message, with address-shaped text replaced. */
export function describeError(error: unknown): {
  errorName: string
  errorMessage: string
} {
  const described =
    error instanceof Error
      ? { errorName: error.name, errorMessage: error.message }
      : { errorName: typeof error, errorMessage: String(error) }
  return scrubbed(described) as typeof described
}

export interface LoggerOptions {
  /** Receives each line without its line break; stdout by default. */
  write?: (line: string) => void
  now?: () => Date
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const write =
    options.write ?? ((line: string) => process.stdout.write(`${line}\n`))
  const now = options.now ?? (() => new Date())
  const emit = (level: LogLevel, event: string, fields: LogFields = {}) => {
    // The fixed keys come first and are not overwritten by a field.
    const fixed = { timestamp: now().toISOString(), level, event }
    write(
      JSON.stringify({ ...fixed, ...(scrubbed(fields) as object), ...fixed })
    )
  }
  return {
    debug: (event, fields) => emit('DEBUG', event, fields),
    info: (event, fields) => emit('INFO', event, fields),
    warn: (event, fields) => emit('WARN', event, fields),
    error: (event, fields) => emit('ERROR', event, fields)
  }
}
