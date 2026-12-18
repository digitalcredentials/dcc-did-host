// Writes subjects.schema.json at the repository root: the subjects-file JSON
// Schema, derived from the validator in src/core/subjects.ts. The file is
// committed so other repositories can fetch it at a pinned commit; a test
// fails when it differs from the derived schema. `npm run schema` builds first;
// run it after changing the validator.
import { writeFile } from 'node:fs/promises'
import { subjectsFileJsonSchema } from '../dist/core/subjects.js'

const out = new URL('../subjects.schema.json', import.meta.url)
await writeFile(out, `${JSON.stringify(subjectsFileJsonSchema, null, 2)}\n`)
