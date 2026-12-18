/**
 * A conditional write lost: the stored version is not the one the caller
 * read. The caller re-reads and decides again; nothing was written.
 */
export class VersionConflictError extends Error {
  readonly name = 'VersionConflictError'

  constructor(
    readonly target: string,
    readonly expected: string | null,
    readonly actual: string | null
  ) {
    super(
      `Version conflict on ${target}: expected ${expected ?? 'absent'}, found ${actual ?? 'absent'}`
    )
  }
}

/** A path given to a port is not a safe relative path. */
export class InvalidPathError extends Error {
  readonly name = 'InvalidPathError'

  constructor(
    readonly path: string,
    reason: string
  ) {
    super(`Invalid path ${JSON.stringify(path)}: ${reason}`)
  }
}

/** The keys port holds no usable key by this reference. */
export class UnknownKeyError extends Error {
  readonly name = 'UnknownKeyError'

  constructor(
    readonly ref: string,
    reason = 'no such key'
  ) {
    super(`Key ${JSON.stringify(ref)}: ${reason}`)
  }
}
