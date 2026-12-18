import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client
} from '@aws-sdk/client-s3'
import { VersionConflictError } from '../../core/errors.js'
import { assertPublishedPath } from '../../core/paths.js'
import type {
  PublishedFilesPort,
  PutFileOptions,
  Versioned
} from '../../core/ports.js'
import { errorName, httpStatus } from './errors.js'

export interface S3PublishedFilesOptions {
  client: S3Client
  bucket: string
  /**
   * `Cache-Control` on every object written: how long CloudFront and
   * resolvers may keep a file. Defaults to five minutes, the DIDs' `ttl`.
   */
  cacheControl?: string
}

/**
 * Published files as objects in an S3 bucket, served by CloudFront. A
 * published path is the object key as it is (`u/qa/did.jsonl`), and a
 * file's version is its ETag: a write names it in `If-Match` (or
 * `If-None-Match: *` to create), so S3 refuses a write that lost a race.
 */
export class S3PublishedFiles implements PublishedFilesPort {
  readonly #client: S3Client
  readonly #bucket: string
  readonly #cacheControl: string

  constructor(options: S3PublishedFilesOptions) {
    this.#client = options.client
    this.#bucket = options.bucket
    this.#cacheControl = options.cacheControl ?? 'max-age=300'
  }

  async get(path: string): Promise<Versioned<string> | undefined> {
    assertPublishedPath(path)
    try {
      const object = await this.#client.send(
        new GetObjectCommand({ Bucket: this.#bucket, Key: path })
      )
      if (object.Body === undefined || object.ETag === undefined) {
        throw new Error(`S3 object ${path} came back without a body or ETag`)
      }
      return {
        value: await object.Body.transformToString('utf-8'),
        version: object.ETag
      }
    } catch (error) {
      if (errorName(error) === 'NoSuchKey') return undefined
      throw error
    }
  }

  async put(
    path: string,
    body: string,
    options: PutFileOptions
  ): Promise<string> {
    assertPublishedPath(path)
    try {
      const written = await this.#client.send(
        new PutObjectCommand({
          Bucket: this.#bucket,
          Key: path,
          Body: body,
          ContentType: options.contentType,
          CacheControl: this.#cacheControl,
          ...(options.expectedVersion === null
            ? { IfNoneMatch: '*' }
            : { IfMatch: options.expectedVersion })
        })
      )
      if (written.ETag === undefined) {
        throw new Error(`S3 put of ${path} came back without an ETag`)
      }
      return written.ETag
    } catch (error) {
      if (isLostRace(error, options.expectedVersion)) {
        const actual = await this.get(path)
        throw new VersionConflictError(
          path,
          options.expectedVersion,
          actual?.version ?? null
        )
      }
      throw error
    }
  }

  async list(prefix = ''): Promise<string[]> {
    const keys: string[] = []
    let token: string | undefined
    do {
      const page = await this.#client.send(
        new ListObjectsV2Command({
          Bucket: this.#bucket,
          ...(prefix === '' ? {} : { Prefix: prefix }),
          ...(token === undefined ? {} : { ContinuationToken: token })
        })
      )
      for (const object of page.Contents ?? []) {
        if (object.Key !== undefined) keys.push(object.Key)
      }
      token = page.IsTruncated ? page.NextContinuationToken : undefined
    } while (token !== undefined)
    return keys.sort()
  }
}

/**
 * S3 refused a conditional write: 412 when the condition did not hold, 409
 * when another conditional write to the key was in flight, and `NoSuchKey`
 * (404) for `If-Match` on an object that does not exist.
 */
function isLostRace(error: unknown, expectedVersion: string | null): boolean {
  const status = httpStatus(error)
  const name = errorName(error)
  return (
    status === 412 ||
    status === 409 ||
    name === 'PreconditionFailed' ||
    name === 'ConditionalRequestConflict' ||
    (expectedVersion !== null && name === 'NoSuchKey')
  )
}
