import { resolve } from 'node:path'

/**
 * Runs tasks one at a time, in order. Local adapters use it so a
 * read-compare-write in one process cannot interleave with another; across
 * processes, the service's run lease keeps writers to one.
 */
export class Serial {
  #tail: Promise<unknown> = Promise.resolve()

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task, task)
    this.#tail = result.catch(() => undefined)
    return result
  }
}

const byPath = new Map<string, Serial>()

/**
 * The one `Serial` for a file or directory in this process, so every adapter
 * instance over the same store takes the same lock.
 */
export function serialFor(path: string): Serial {
  const key = resolve(path)
  let serial = byPath.get(key)
  if (!serial) {
    serial = new Serial()
    byPath.set(key, serial)
  }
  return serial
}
