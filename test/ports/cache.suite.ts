import { describe, expect, it } from 'vitest'
import { InvalidPathError } from '../../src/core/errors.js'
import type { CachePort } from '../../src/core/ports.js'

/** The cache contract. Every adapter of the port passes it. */
export function cacheSuite(
  name: string,
  create: () => Promise<CachePort>
): void {
  describe(`CachePort: ${name}`, () => {
    it('invalidates published paths', async () => {
      const cache = await create()
      await expect(
        cache.invalidate(['u/qa/did.jsonl', 'u/qa/did.json'])
      ).resolves.toBeUndefined()
    })

    it('accepts an empty list', async () => {
      const cache = await create()
      await expect(cache.invalidate([])).resolves.toBeUndefined()
    })

    it('rejects a path that is not a published path', async () => {
      const cache = await create()
      await expect(
        cache.invalidate(['u/qa/did.jsonl', '/u/qa/did.json'])
      ).rejects.toBeInstanceOf(InvalidPathError)
    })
  })
}
