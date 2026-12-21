import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  DirectoryKeys,
  DirectoryPublishedFiles,
  JsonFileKeyRecord,
  NoopCache
} from '../adapters/local/index.js'
import { ReconcileError, Reconciler } from '../core/reconcile.js'
import { parseSubjectsFile } from '../core/subjects.js'

export const USAGE = `Usage: npm run reconcile -- --subjects <file> --out <dir> --keys <dir> --host <host>

Mint every subject in the subjects file that has no DID yet, with no AWS:
  --subjects <file>  the subjects file (JSON)
  --out <dir>        where the published files go (u/<name>/did.jsonl and did.json)
  --keys <dir>       local keys and the key record (key-record.json); private, never serve it
  --host <host>      the host DIDs are minted under, such as id.localhost or id.localhost:8787

Running it again changes nothing that is already done.`

export interface CliIo {
  stdout: (line: string) => void
  stderr: (line: string) => void
  /** The run's time; the current time if absent. */
  now?: () => Date
}

/** The key record's file in the keys directory. */
export const KEY_RECORD_FILE = 'key-record.json'

/** Run `reconcile` from command-line arguments; returns the exit code. */
export async function runReconcileCli(
  argv: readonly string[],
  io: CliIo
): Promise<number> {
  let values
  try {
    ;({ values } = parseArgs({
      args: [...argv],
      options: {
        subjects: { type: 'string' },
        out: { type: 'string' },
        keys: { type: 'string' },
        host: { type: 'string' },
        help: { type: 'boolean', short: 'h' }
      },
      strict: true,
      allowPositionals: false
    }))
  } catch (error) {
    io.stderr(`${(error as Error).message}\n\n${USAGE}`)
    return 2
  }
  if (values.help) {
    io.stdout(USAGE)
    return 0
  }
  const { subjects, out, keys, host } = values
  if (!subjects || !out || !keys || !host) {
    io.stderr(
      `--subjects, --out, --keys and --host are all required\n\n${USAGE}`
    )
    return 2
  }

  try {
    const file = parseSubjectsFile(
      JSON.parse(await readFile(resolve(subjects), 'utf8'))
    )
    const keysDir = resolve(keys)
    const reconciler = new Reconciler({
      host,
      subjects: file,
      keys: new DirectoryKeys(keysDir),
      keyRecord: new JsonFileKeyRecord(join(keysDir, KEY_RECORD_FILE)),
      files: new DirectoryPublishedFiles(resolve(out)),
      cache: new NoopCache()
    })
    const result = await reconciler.reconcile({ now: io.now?.() ?? new Date() })
    for (const outcome of result.subjects) {
      io.stdout(
        [outcome.action, outcome.name, outcome.did, outcome.didWeb]
          .filter((part) => part !== undefined)
          .join(' ')
      )
    }
    return 0
  } catch (error) {
    if (error instanceof ReconcileError) {
      for (const outcome of error.result.subjects) {
        io.stdout(`${outcome.action} ${outcome.name}`)
      }
    }
    io.stderr((error as Error).message)
    return 1
  }
}
