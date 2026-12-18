import { assertPublishedPath } from '../../core/paths.js'
import type { CachePort } from '../../core/ports.js'

/** No cache in front of local files: invalidation only checks the paths. */
export class NoopCache implements CachePort {
  async invalidate(paths: readonly string[]): Promise<void> {
    paths.forEach(assertPublishedPath)
  }
}
