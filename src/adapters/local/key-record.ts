import { readFile } from 'node:fs/promises'
import { VersionConflictError } from '../../core/errors.js'
import type {
  KeyRecordEntry,
  KeyRecordPort,
  Versioned
} from '../../core/ports.js'
import { isNotFound, writeFileAtomic } from './atomic-write.js'
import { Serial } from './lock.js'

/** Stored entries by DID. The version is a counter, as a string. */
type Store = Record<string, Versioned<KeyRecordEntry>>

/**
 * The local key records share everything but where the store lives. Entries
 * are copied in and out, so a caller's object never aliases stored state.
 */
abstract class LocalKeyRecord implements KeyRecordPort {
  readonly #serial = new Serial()

  protected abstract load(): Promise<Store>
  protected abstract save(store: Store): Promise<void>

  async get(did: string): Promise<Versioned<KeyRecordEntry> | undefined> {
    const stored = (await this.load())[did]
    return stored && structuredClone(stored)
  }

  async put(
    entry: KeyRecordEntry,
    expectedVersion: string | null
  ): Promise<string> {
    if (entry.did.length === 0) {
      throw new Error('Key record entry has an empty did')
    }
    return this.#serial.run(async () => {
      const store = await this.load()
      const actual = store[entry.did]?.version ?? null
      if (actual !== expectedVersion) {
        throw new VersionConflictError(entry.did, expectedVersion, actual)
      }
      const version = String(Number(actual ?? 0) + 1)
      await this.save({
        ...store,
        [entry.did]: { value: structuredClone(entry), version }
      })
      return version
    })
  }

  async list(): Promise<Versioned<KeyRecordEntry>[]> {
    const store = await this.load()
    return Object.keys(store)
      .sort()
      .map((did) => structuredClone(store[did]!))
  }
}

/** The key record held in memory, for tests and one-off runs. */
export class MemoryKeyRecord extends LocalKeyRecord {
  #store: Store = {}

  protected async load(): Promise<Store> {
    return this.#store
  }

  protected async save(store: Store): Promise<void> {
    this.#store = store
  }
}

/**
 * The key record as one JSON file, read on every call so separate instances
 * on the same file agree. A missing file is an empty record.
 */
export class JsonFileKeyRecord extends LocalKeyRecord {
  constructor(readonly file: string) {
    super()
  }

  protected async load(): Promise<Store> {
    try {
      return JSON.parse(await readFile(this.file, 'utf8')) as Store
    } catch (error) {
      if (isNotFound(error)) return {}
      throw error
    }
  }

  protected async save(store: Store): Promise<void> {
    await writeFileAtomic(this.file, `${JSON.stringify(store, null, 2)}\n`)
  }
}
