import { z } from 'zod'

/**
 * The subjects file: the committed list of DIDs this service holds, and the
 * state each should be in. `reconcile` makes the published logs and keys
 * match it, and never acts on a subject missing from it.
 *
 * ```json
 * { "subjects": [
 *   { "name": "qa", "kind": "tenant", "rotate": "scheduled", "signerTag": "qa" },
 *   { "name": "registry", "kind": "registry", "rotate": "on-demand",
 *     "signerTag": "registry-members" }
 * ] }
 * ```
 *
 * Unknown fields fail validation, so a typo cannot silently do nothing. The
 * format grows by adding optional fields: a later optional `domain` (a
 * tenant-owned host) fits beside the others without changing any entry
 * written before it. It is not part of the schema yet.
 */

/**
 * Kinds of subject. Validation goes through this list, so a new kind (an
 * `external` DID, hosted by its owner) is one more entry here, not a new
 * branch in every check.
 */
export const SUBJECT_KINDS = ['tenant', 'registry'] as const
export type SubjectKind = (typeof SUBJECT_KINDS)[number]

/** `scheduled`: signing keys rotate on the service's timer. `on-demand`: only when asked (registry roots). */
export const ROTATE_MODES = ['scheduled', 'on-demand'] as const
export type RotateMode = (typeof ROTATE_MODES)[number]

/**
 * One lowercase path segment: the subject's DID lives at `/u/<name>/`. A
 * name, once used, is never reused for another subject, even after it is
 * retired; the key record remembers every name it has seen.
 */
export const SUBJECT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/

export const subjectSchema = z
  .strictObject({
    name: z
      .string()
      .regex(SUBJECT_NAME_PATTERN)
      .describe(
        'One lowercase path segment; the DID is hosted at /u/<name>/. Never reused.'
      ),
    kind: z.enum(SUBJECT_KINDS).describe('What the subject is.'),
    rotate: z
      .enum(ROTATE_MODES)
      .describe(
        'scheduled: signing keys rotate on the timer; on-demand: only when asked.'
      ),
    signerTag: z
      .string()
      .regex(SUBJECT_NAME_PATTERN)
      .describe(
        'Names the signer role that may use the signing key: per tenant, or per registry chain such as registry-members.'
      ),
    compromised: z
      .array(z.string().min(1))
      .optional()
      .describe(
        'Ids of keys marked compromised: verification-method ids of signing keys, or update keys as they appear in the log.'
      ),
    retired: z
      .literal(true)
      .optional()
      .describe(
        'The subject is retired: its signing key is deleted, its log kept and still served.'
      )
  })
  .describe('One DID this service holds.')

export type Subject = z.infer<typeof subjectSchema>

export const subjectsFileSchema = z
  .strictObject({
    subjects: z
      .array(subjectSchema)
      .describe('Every subject. Names must be unique.')
  })
  .superRefine((file, ctx) => {
    const seen = new Set<string>()
    file.subjects.forEach((subject, index) => {
      if (seen.has(subject.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['subjects', index, 'name'],
          message: `Duplicate subject name "${subject.name}"`
        })
      }
      seen.add(subject.name)
    })
  })
  .meta({
    title: 'dcc-did-host subjects file',
    description:
      'The DIDs dcc-did-host holds and the state each should be in. Subject names must be unique; JSON Schema cannot say so, so check it with parseSubjectsFile.'
  })

export type SubjectsFile = z.infer<typeof subjectsFileSchema>

/**
 * The subjects-file schema as JSON Schema (draft 2020-12), derived from the
 * validator above, for checks outside TypeScript. It cannot express unique
 * names; `parseSubjectsFile` checks those too.
 */
export const subjectsFileJsonSchema = z.toJSONSchema(subjectsFileSchema, {
  target: 'draft-2020-12',
  io: 'input'
})

export class SubjectsFileError extends Error {
  readonly name = 'SubjectsFileError'

  constructor(readonly issues: string[]) {
    super(`Invalid subjects file:\n${issues.map((i) => `  - ${i}`).join('\n')}`)
  }
}

/** Validate a parsed subjects file, throwing `SubjectsFileError` listing every problem. */
export function parseSubjectsFile(input: unknown): SubjectsFile {
  const result = subjectsFileSchema.safeParse(input)
  if (result.success) return result.data
  throw new SubjectsFileError(
    result.error.issues.map((issue) => {
      const where = issue.path.length > 0 ? issue.path.join('.') : '(file)'
      return `${where}: ${issue.message}`
    })
  )
}
