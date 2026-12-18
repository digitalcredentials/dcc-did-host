import { randomUUID } from 'node:crypto'
import {
  CreateInvalidationCommand,
  type CloudFrontClient
} from '@aws-sdk/client-cloudfront'
import { assertPublishedPath } from '../../core/paths.js'
import type { CachePort } from '../../core/ports.js'

export interface CloudFrontCacheOptions {
  client: CloudFrontClient
  distributionId: string
}

/**
 * The CloudFront distribution in front of the published files. Each call is
 * one invalidation of exactly the paths given (`u/qa/did.jsonl` becomes
 * `/u/qa/did.jsonl`, each segment URL-encoded, and `*` too, so a path is
 * never a wildcard); an empty list makes none. It returns once CloudFront
 * has accepted the invalidation, without waiting for it to finish.
 */
export class CloudFrontCache implements CachePort {
  readonly #client: CloudFrontClient
  readonly #distributionId: string

  constructor(options: CloudFrontCacheOptions) {
    this.#client = options.client
    this.#distributionId = options.distributionId
  }

  async invalidate(paths: readonly string[]): Promise<void> {
    paths.forEach(assertPublishedPath)
    if (paths.length === 0) return
    const items = [...new Set(paths)].map(toCloudFrontPath)
    await this.#client.send(
      new CreateInvalidationCommand({
        DistributionId: this.#distributionId,
        InvalidationBatch: {
          CallerReference: randomUUID(),
          Paths: { Quantity: items.length, Items: items }
        }
      })
    )
  }
}

function toCloudFrontPath(path: string): string {
  const encoded = path
    .split('/')
    .map((segment) => encodeURIComponent(segment).replaceAll('*', '%2A'))
    .join('/')
  return `/${encoded}`
}
