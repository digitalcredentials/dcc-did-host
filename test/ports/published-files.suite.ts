import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  InvalidPathError,
  VersionConflictError
} from '../../src/core/errors.js'
import type { PublishedFilesPort } from '../../src/core/ports.js'

export interface PublishedFilesFixture {
  port: PublishedFilesPort
  /** Another instance of the adapter over the same store as `port`. */
  reopen: () => PublishedFilesPort
  cleanup?: () => Promise<void>
}

const JSONL = { contentType: 'text/jsonl' }

/** The published-files contract. Every adapter of the port passes it. */
export function publishedFilesSuite(
  name: string,
  create: () => Promise<PublishedFilesFixture>
): void {
  describe(`PublishedFilesPort: ${name}`, () => {
    let fixture: PublishedFilesFixture
    let files: PublishedFilesPort

    beforeEach(async () => {
      fixture = await create()
      files = fixture.port
    })
    afterEach(async () => {
      await fixture.cleanup?.()
    })

    it('returns undefined for a file that does not exist', async () => {
      expect(await files.get('u/none/did.jsonl')).toBeUndefined()
    })

    it('creates a file when the expected version is null', async () => {
      const version = await files.put('u/qa/did.jsonl', 'line 1\n', {
        ...JSONL,
        expectedVersion: null
      })
      expect(await files.get('u/qa/did.jsonl')).toEqual({
        value: 'line 1\n',
        version
      })
    })

    it('refuses to create a file that already exists', async () => {
      const version = await files.put('u/qa/did.jsonl', 'a', {
        ...JSONL,
        expectedVersion: null
      })
      await expect(
        files.put('u/qa/did.jsonl', 'b', { ...JSONL, expectedVersion: null })
      ).rejects.toBeInstanceOf(VersionConflictError)
      expect(await files.get('u/qa/did.jsonl')).toEqual({ value: 'a', version })
    })

    it('replaces a file when the expected version matches', async () => {
      const v1 = await files.put('u/qa/did.jsonl', 'a', {
        ...JSONL,
        expectedVersion: null
      })
      const v2 = await files.put('u/qa/did.jsonl', 'a\nb', {
        ...JSONL,
        expectedVersion: v1
      })
      expect(v2).not.toBe(v1)
      expect(await files.get('u/qa/did.jsonl')).toEqual({
        value: 'a\nb',
        version: v2
      })
    })

    it('refuses a stale version and keeps the newer content', async () => {
      const v1 = await files.put('u/qa/did.jsonl', 'a', {
        ...JSONL,
        expectedVersion: null
      })
      const v2 = await files.put('u/qa/did.jsonl', 'b', {
        ...JSONL,
        expectedVersion: v1
      })
      await expect(
        files.put('u/qa/did.jsonl', 'c', { ...JSONL, expectedVersion: v1 })
      ).rejects.toBeInstanceOf(VersionConflictError)
      expect(await files.get('u/qa/did.jsonl')).toEqual({
        value: 'b',
        version: v2
      })
    })

    it('refuses a version for a file that does not exist', async () => {
      await expect(
        files.put('u/qa/did.jsonl', 'a', {
          ...JSONL,
          expectedVersion: 'some-version'
        })
      ).rejects.toBeInstanceOf(VersionConflictError)
      expect(await files.get('u/qa/did.jsonl')).toBeUndefined()
    })

    it('lets only one of two racing creates win', async () => {
      const results = await Promise.allSettled([
        files.put('u/qa/did.jsonl', 'one', { ...JSONL, expectedVersion: null }),
        files.put('u/qa/did.jsonl', 'two', { ...JSONL, expectedVersion: null })
      ])
      const won = results.filter((r) => r.status === 'fulfilled')
      const lost = results.filter((r) => r.status === 'rejected')
      expect(won).toHaveLength(1)
      expect(lost).toHaveLength(1)
      expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        VersionConflictError
      )
    })

    it('lets only one of two racing creates win across instances', async () => {
      const other = fixture.reopen()
      const results = await Promise.allSettled([
        files.put('u/qa/did.jsonl', 'one', { ...JSONL, expectedVersion: null }),
        other.put('u/qa/did.jsonl', 'two', { ...JSONL, expectedVersion: null })
      ])
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      const lost = results.filter((r) => r.status === 'rejected')
      expect(lost).toHaveLength(1)
      expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        VersionConflictError
      )
    })

    it('lets only one of two racing updates win across instances', async () => {
      const v1 = await files.put('u/qa/did.jsonl', 'a', {
        ...JSONL,
        expectedVersion: null
      })
      const other = fixture.reopen()
      const results = await Promise.allSettled([
        files.put('u/qa/did.jsonl', 'b', { ...JSONL, expectedVersion: v1 }),
        other.put('u/qa/did.jsonl', 'c', { ...JSONL, expectedVersion: v1 })
      ])
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1)
    })

    it('keeps racing writes to different paths across instances', async () => {
      const other = fixture.reopen()
      const paths = ['u/qa/did.jsonl', 'u/qa/did.json', 'u/test/did.jsonl']
      await Promise.all(
        paths.flatMap((path) => [
          files.put(`a/${path}`, path, { ...JSONL, expectedVersion: null }),
          other.put(`b/${path}`, path, { ...JSONL, expectedVersion: null })
        ])
      )
      expect(await files.list()).toEqual(
        paths.flatMap((path) => [`a/${path}`, `b/${path}`]).sort()
      )
    })

    it('sees writes made through another instance', async () => {
      const version = await fixture
        .reopen()
        .put('u/qa/did.jsonl', 'a', { ...JSONL, expectedVersion: null })
      expect(await files.get('u/qa/did.jsonl')).toEqual({ value: 'a', version })
    })

    it('finds nothing below or above a file', async () => {
      await files.put('u/qa', 'a file where a directory might be', {
        ...JSONL,
        expectedVersion: null
      })
      expect(await files.get('u/qa/did.json')).toBeUndefined()
      expect(await files.get('u')).toBeUndefined()
      expect(await files.list('u/qa/')).toEqual([])
    })

    it('keeps UTF-8 text intact', async () => {
      const text = '{"name":"Écoles — 学校 ✓"}\n'
      await files.put('u/qa/did.json', text, {
        contentType: 'application/did+json',
        expectedVersion: null
      })
      expect((await files.get('u/qa/did.json'))?.value).toBe(text)
    })

    it('lists every path, sorted, and filters by prefix', async () => {
      const put = (path: string) =>
        files.put(path, path, { ...JSONL, expectedVersion: null })
      await put('u/test/did.jsonl')
      await put('u/qa/did.json')
      await put('u/qa/did.jsonl')
      await put('.well-known/did.json')

      expect(await files.list()).toEqual([
        '.well-known/did.json',
        'u/qa/did.json',
        'u/qa/did.jsonl',
        'u/test/did.jsonl'
      ])
      expect(await files.list('u/qa/')).toEqual([
        'u/qa/did.json',
        'u/qa/did.jsonl'
      ])
      expect(await files.list('u/none/')).toEqual([])
    })

    it('lists nothing when empty', async () => {
      expect(await files.list()).toEqual([])
    })

    it.each([
      '',
      '/u/qa/did.jsonl',
      'u//did.jsonl',
      'u/qa/',
      'u/../../etc/passwd',
      'u/./qa/did.jsonl',
      'u\\qa\\did.jsonl'
    ])('rejects the path %j', async (path) => {
      await expect(files.get(path)).rejects.toBeInstanceOf(InvalidPathError)
      await expect(
        files.put(path, 'x', { ...JSONL, expectedVersion: null })
      ).rejects.toBeInstanceOf(InvalidPathError)
    })
  })
}
