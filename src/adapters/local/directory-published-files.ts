import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { InvalidPathError, VersionConflictError } from '../../core/errors.js'
import { assertPublishedPath } from '../../core/paths.js'
import type {
  PublishedFilesPort,
  PutFileOptions,
  Versioned
} from '../../core/ports.js'
import { serialFor, type Serial } from './lock.js'
import { isAbsentOnRead, TEMP_SUFFIX, writeFileAtomic } from './atomic-write.js'

/**
 * Published files as plain files under a directory, which any static server
 * can serve. The version token is the SHA-256 of the content. Content types
 * are the serving side's concern here: nothing is stored beside the file.
 * Every instance on the same root in a process shares one write lock.
 */
export class DirectoryPublishedFiles implements PublishedFilesPort {
  readonly #serial: Serial

  constructor(readonly root: string) {
    this.#serial = serialFor(root)
  }

  async get(path: string): Promise<Versioned<string> | undefined> {
    const file = this.#resolve(path)
    return readVersioned(file)
  }

  async put(
    path: string,
    body: string,
    options: PutFileOptions
  ): Promise<string> {
    const file = this.#resolve(path)
    return this.#serial.run(async () => {
      const current = await readVersioned(file)
      const actual = current?.version ?? null
      if (actual !== options.expectedVersion) {
        throw new VersionConflictError(path, options.expectedVersion, actual)
      }
      await writeFileAtomic(file, body)
      return versionOf(body)
    })
  }

  async list(prefix = ''): Promise<string[]> {
    const paths: string[] = []
    await walk(this.root, async (file) => {
      if (file.endsWith(TEMP_SUFFIX)) return
      const path = relative(this.root, file).split(sep).join('/')
      if (path.startsWith(prefix)) paths.push(path)
    })
    return paths.sort()
  }

  #resolve(path: string): string {
    assertPublishedPath(path)
    if (path.endsWith(TEMP_SUFFIX)) {
      throw new InvalidPathError(path, `ends with reserved "${TEMP_SUFFIX}"`)
    }
    return join(this.root, ...path.split('/'))
  }
}

function versionOf(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex')
}

async function readVersioned(
  file: string
): Promise<Versioned<string> | undefined> {
  try {
    const value = await readFile(file, 'utf8')
    return { value, version: versionOf(value) }
  } catch (error) {
    if (isAbsentOnRead(error)) return undefined
    throw error
  }
}

async function walk(
  dir: string,
  visit: (file: string) => Promise<void>
): Promise<void> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (isAbsentOnRead(error)) return
    throw error
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) await walk(full, visit)
    else if (entry.isFile()) await visit(full)
  }
}
