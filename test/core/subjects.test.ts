import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  SUBJECT_KINDS,
  SubjectsFileError,
  parseSubjectsFile,
  subjectsFileJsonSchema
} from '../../src/core/subjects.js'

const fixtures = new URL('../fixtures/subjects/', import.meta.url)

function load(kind: 'good' | 'bad'): [string, unknown][] {
  const dir = new URL(`${kind}/`, fixtures)
  return readdirSync(dir)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => [
      file,
      JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as unknown
    ])
}

describe('parseSubjectsFile', () => {
  it.each(load('good'))('accepts %s', (_file, input) => {
    expect(parseSubjectsFile(input)).toEqual(input)
  })

  it.each(load('bad'))('rejects %s', (_file, input) => {
    expect(() => parseSubjectsFile(input)).toThrow(SubjectsFileError)
  })

  it('names the duplicate and where it is', () => {
    const input = {
      subjects: [
        { name: 'qa', kind: 'tenant', rotate: 'scheduled', signerTag: 'qa' },
        { name: 'qa', kind: 'tenant', rotate: 'scheduled', signerTag: 'qa' }
      ]
    }
    expect(() => parseSubjectsFile(input)).toThrow(
      /subjects\.1\.name: Duplicate subject name "qa"/
    )
  })

  it('reports every problem at once', () => {
    try {
      parseSubjectsFile({
        subjects: [{ name: 'QA', kind: 'nope', rotate: 'scheduled' }]
      })
      expect.unreachable()
    } catch (error) {
      expect((error as SubjectsFileError).issues).toHaveLength(3)
    }
  })

  it('reports an unknown field by name', () => {
    expect(() =>
      parseSubjectsFile({
        subjects: [
          {
            name: 'qa',
            kind: 'tenant',
            rotate: 'scheduled',
            signerTag: 'qa',
            domain: 'id.example.edu'
          }
        ]
      })
    ).toThrow(/domain/)
  })
})

describe('subjectsFileJsonSchema', () => {
  it('matches the committed subjects.schema.json (run `npm run schema`)', () => {
    const committed = readFileSync(
      new URL('../../subjects.schema.json', import.meta.url),
      'utf8'
    )
    expect(JSON.parse(committed)).toEqual(subjectsFileJsonSchema)
  })

  const subject = (
    subjectsFileJsonSchema as unknown as {
      properties: { subjects: { items: Record<string, unknown> } }
    }
  ).properties.subjects.items

  it('is draft 2020-12 and refuses unknown fields at both levels', () => {
    expect(subjectsFileJsonSchema).toMatchObject({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      required: ['subjects'],
      additionalProperties: false
    })
    expect(subject).toMatchObject({ additionalProperties: false })
  })

  it('requires name, kind, rotate and signerTag, and allows the rest', () => {
    expect(subject.required).toEqual(['name', 'kind', 'rotate', 'signerTag'])
    expect(Object.keys(subject.properties as object)).toEqual([
      'name',
      'kind',
      'rotate',
      'signerTag',
      'compromised',
      'retired'
    ])
  })

  it('takes its kinds from the kinds list', () => {
    expect(subject).toMatchObject({
      properties: { kind: { enum: [...SUBJECT_KINDS] } }
    })
  })

  it('carries the name pattern', () => {
    expect(subject).toMatchObject({
      properties: { name: { pattern: '^[a-z0-9][a-z0-9-]*$' } }
    })
  })
})
