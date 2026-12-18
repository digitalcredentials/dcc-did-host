import { readFile } from 'node:fs/promises'
import { VersionConflictError } from '../../core/errors.js'
import type {
  KeyRecordEntry,
  KeyRecordPort,
  Versioned
} from '../../core/ports.js'
import { isNotFound, writeFileAtomic } from './atomic-write.js'
import { Serial, serialFor } from './lock.js'

/** Stored entries by DID. The version is a counter, as a string. */
type Store = Map<string, Versioned<KeyRecordEntry>>

/**
 * The local key records share everything but where the store lives. Entries
 * are copied in and out, so a caller's object never aliases stored state.
 */
abstract class LocalKeyRecord implements KeyRecordPort {
  /** Shared by every instance over the same store. */
  protected abstract readonly serial: Serial
  protected abstract load(): Promise<Store>
  protected abstract save(store: Store): Promise<void>

  async get(did: string): Promise<Versioned<KeyRecordEntry> | undefined> {
    const stored = (await this.load()).get(did)
    return stored && structuredClone(stored)
  }

  async put(
    entry: KeyRecordEntry,
    expectedVersion: string | null
  ): Promise<string> {
    if (entry.did.length === 0) {
      throw new Error('Key record entry has an empty did')
    }
    return this.serial.run(async () => {
      const store = new Map(await this.load())
      const actual = store.get(entry.did)?.version ?? null
      if (actual !== expectedVersion) {
        throw new VersionConflictError(entry.did, expectedVersion, actual)
      }
      const version = String(Number(actual ?? 0) + 1)
      store.set(entry.did, { value: structuredClone(entry), version })
      await this.save(store)
      return version
    })
  }

  async list(): Promise<Versioned<KeyRecordEntry>[]> {
    const store = await this.load()
    return [...store.keys()]
      .sort()
      .map((did) => structuredClone(store.get(did)!))
  }
}

/**
 * Where a `MemoryKeyRecord` keeps its entries. Pass one to several instances
 * to have them share it.
 */
export class MemoryKeyRecordStore {
  entries: Store = new Map()
  readonly serial = new Serial()
}

/** The key record held in memory, for tests and one-off runs. */
export class MemoryKeyRecord extends LocalKeyRecord {
  protected readonly serial: Serial

  constructor(
    readonly store: MemoryKeyRecordStore = new MemoryKeyRecordStore()
  ) {
    super()
    this.serial = store.serial
  }

  protected async load(): Promise<Store> {
    return this.store.entries
  }

  protected async save(store: Store): Promise<void> {
    this.store.entries = store
  }
}

/**
 * The key record as one JSON file, read on every call so separate instances
 * on the same file agree; in one process they also share a write lock. A
 * missing file is an empty record.
 */
export class JsonFileKeyRecord extends LocalKeyRecord {
  protected readonly serial: Serial

  constructor(readonly file: string) {
    super()
    this.serial = serialFor(file)
  }

  protected async load(): Promise<Store> {
    let text: string
    try {
      text = await readFile(this.file, 'utf8')
    } catch (error) {
      if (isNotFound(error)) return new Map()
      throw error
    }
    return new Map(
      Object.entries(
        JSON.parse(text) as Record<string, Versioned<KeyRecordEntry>>
      )
    )
  }

  protected async save(store: Store): Promise<void> {
    const json = JSON.stringify(Object.fromEntries(store), null, 2)
    await writeFileAtomic(this.file, `${json}\n`)
  }
}
