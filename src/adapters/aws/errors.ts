/** The `name` of an AWS SDK service exception, such as `NoSuchKey`. */
export function errorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined
}

/** The HTTP status an AWS SDK service exception came back with. */
export function httpStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const metadata = (error as { $metadata?: { httpStatusCode?: unknown } })
    .$metadata
  return typeof metadata?.httpStatusCode === 'number'
    ? metadata.httpStatusCode
    : undefined
}
