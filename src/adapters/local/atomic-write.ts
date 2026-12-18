import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** Suffix of the temporary files `writeFileAtomic` leaves only while writing. */
export const TEMP_SUFFIX = '.tmp~'

/** Write `body` to `file` so readers see the old content or the new, never part. */
export async function writeFileAtomic(
  file: string,
  body: string
): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${randomUUID()}${TEMP_SUFFIX}`
  try {
    await writeFile(temp, body, 'utf8')
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

export function isNotFound(error: unknown): boolean {
  return errorCode(error) === 'ENOENT'
}

/**
 * A read found nothing at the path: it does not exist, a file stands where a
 * directory would be (`u/qa` is a file, `u/qa/did.json` was asked for), or it
 * is a directory rather than a file.
 */
export function isAbsentOnRead(error: unknown): boolean {
  const code = errorCode(error)
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR'
}
