import { describe, expect, it } from 'vitest'
import { InvalidPathError } from '../../src/core/errors.js'
import { assertPublishedPath } from '../../src/core/paths.js'

describe('assertPublishedPath', () => {
  it.each(['u/qa/did.jsonl', 'u/qa/did.json', '.well-known/did.json', 'a'])(
    'accepts %j',
    (path) => {
      expect(() => assertPublishedPath(path)).not.toThrow()
    }
  )

  it.each(['', '/u', 'u/', 'u//x', 'u/../x', './u', 'u\\x', 'u/\0'])(
    'rejects %j',
    (path) => {
      expect(() => assertPublishedPath(path)).toThrow(InvalidPathError)
    }
  )
})
