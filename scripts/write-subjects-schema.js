// Writes the subjects-file JSON Schema, derived from the validator in
// src/core/subjects.ts, to dist/subjects.schema.json for checks outside
// TypeScript. Runs after tsc in `npm run build`.
import { writeFile } from 'node:fs/promises'
import { subjectsFileJsonSchema } from '../dist/core/subjects.js'

const out = new URL('../dist/subjects.schema.json', import.meta.url)
await writeFile(out, `${JSON.stringify(subjectsFileJsonSchema, null, 2)}\n`)
