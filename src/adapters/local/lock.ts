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
