import type { Hono } from 'hono'

/** The parts of a Lambda Function URL event (payload format 2.0) read here. */
export interface FunctionUrlEvent {
  rawPath: string
  rawQueryString?: string
  headers?: Record<string, string | undefined>
  body?: string
  isBase64Encoded?: boolean
  requestContext: { http: { method: string } }
}

export interface FunctionUrlResult {
  statusCode: number
  headers: Record<string, string>
  body: string
  isBase64Encoded: false
}

export function isFunctionUrlEvent(event: unknown): event is FunctionUrlEvent {
  const http = (event as { requestContext?: { http?: { method?: unknown } } })
    ?.requestContext?.http
  return (
    typeof http?.method === 'string' &&
    typeof (event as { rawPath?: unknown }).rawPath === 'string'
  )
}

/**
 * Answer a Function URL request with a Hono app: the event becomes a
 * `Request`, and the app's `Response` becomes the event's result. Text
 * bodies only, which is all this service serves.
 */
export async function serveFunctionUrl(
  app: Hono,
  event: FunctionUrlEvent
): Promise<FunctionUrlResult> {
  const headers = new Headers()
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined) headers.set(name, value)
  }
  const method = event.requestContext.http.method
  const query = event.rawQueryString ? `?${event.rawQueryString}` : ''
  const hasBody = method !== 'GET' && method !== 'HEAD'
  const body =
    hasBody && event.body !== undefined
      ? event.isBase64Encoded
        ? Buffer.from(event.body, 'base64')
        : event.body
      : null
  const response = await app.fetch(
    new Request(
      `https://${headers.get('host') ?? 'localhost'}${event.rawPath}${query}`,
      {
        method,
        headers,
        body
      }
    )
  )
  return {
    statusCode: response.status,
    headers: Object.fromEntries(response.headers),
    body: await response.text(),
    isBase64Encoded: false
  }
}
