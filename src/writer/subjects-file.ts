import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { parseSubjectsFile, type SubjectsFile } from '../core/subjects.js'

/** Thrown for a subjects file the writer refuses to use. */
export class SubjectsFileRefusedError extends Error {
  readonly name = 'SubjectsFileRefusedError'
}

/**
 * Read the subjects file shipped in the build: `path` is relative to the
 * build's root (`dcc-platform/subjects.json`), and the file's SHA-256 must
 * be `sha256`, the hash the deploy computed. A path outside the root, or a
 * file that is not the one the deploy hashed, is refused.
 */
export async function readSubjectsFile(
  root: string,
  path: string,
  sha256: string
): Promise<SubjectsFile> {
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new SubjectsFileRefusedError(
      'the subjects file hash must be 64 lowercase hex characters'
    )
  }
  const file = resolve(root, path)
  const inside = relative(root, file)
  if (path === '' || inside.startsWith('..') || isAbsolute(inside)) {
    throw new SubjectsFileRefusedError(
      'the subjects file must be inside the build'
    )
  }
  let bytes: Buffer
  try {
    bytes = await readFile(file)
  } catch {
    throw new SubjectsFileRefusedError(
      `the build has no subjects file at ${path}`
    )
  }
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== sha256) {
    throw new SubjectsFileRefusedError(
      `the subjects file at ${path} has SHA-256 ${actual}, not the ${sha256} the deploy named`
    )
  }
  let json: unknown
  try {
    json = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new SubjectsFileRefusedError(
      `the subjects file at ${path} is not JSON`
    )
  }
  return parseSubjectsFile(json)
}
