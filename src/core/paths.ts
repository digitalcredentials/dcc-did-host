import { InvalidPathError } from './errors.js'

/**
 * Published paths are relative, `/`-separated and normalised, such as
 * `u/qa/did.jsonl` or `.well-known/did.json`. The same form names a file in
 * the published-files port and a path to invalidate in the cache port; each
 * adapter maps it to its own form (an S3 key, a CloudFront path, a file under
 * a directory).
 */
export function assertPublishedPath(path: string): void {
  if (path.length === 0) throw new InvalidPathError(path, 'empty')
  if (path.startsWith('/')) throw new InvalidPathError(path, 'leading "/"')
  if (path.includes('\\')) throw new InvalidPathError(path, 'contains "\\"')
  if (path.includes('\0')) throw new InvalidPathError(path, 'contains NUL')
  for (const segment of path.split('/')) {
    if (segment === '') throw new InvalidPathError(path, 'empty segment')
    if (segment === '.' || segment === '..') {
      throw new InvalidPathError(path, `"${segment}" segment`)
    }
  }
}
