import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  DirectoryKeys,
  DirectoryPublishedFiles,
  JsonFileKeyRecord,
  NoopCache
} from '../adapters/local/index.js'
import {
  DEFAULT_ROTATION_DAYS,
  type LifecyclePolicy,
  type Retention
} from '../core/lifecycle.js'
import { ReconcileError, Reconciler } from '../core/reconcile.js'
import { parseSubjectsFile } from '../core/subjects.js'

export const USAGE = `Usage: npm run reconcile -- --subjects <file> --out <dir> --keys <dir> --host <host>
         [--rotation-days <days>] [--retention-tenant <days|forever>] [--retention-registry <days|forever>]

Bring every subject in the subjects file to what it asks for, with no AWS:
mint subjects with no DID yet, rotate signing keys on schedule, and act on
compromised and retired subjects.
  --subjects <file>              the subjects file (JSON)
  --out <dir>                    where the published files go (u/<name>/did.jsonl and did.json)
  --keys <dir>                   local keys and the key record (key-record.json); private, never serve it
  --host <host>                  the host DIDs are minted under, such as id.localhost or id.localhost:8787
  --rotation-days <days>         days a scheduled signing key is used before it is replaced (default ${DEFAULT_ROTATION_DAYS})
  --retention-tenant <days>      days a tenant's retired public key stays listed, or forever (default forever)
  --retention-registry <days>    the same for registry subjects (default forever)

Running it again changes nothing that is already done or not yet due.`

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
        'rotation-days': { type: 'string' },
        'retention-tenant': { type: 'string' },
        'retention-registry': { type: 'string' },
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

  let lifecycle: Partial<LifecyclePolicy>
  try {
    lifecycle = lifecycleFrom(values)
  } catch (error) {
    io.stderr(`${(error as Error).message}\n\n${USAGE}`)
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
      cache: new NoopCache(),
      lifecycle
    })
    const result = await reconciler.reconcile({ now: io.now?.() ?? new Date() })
    for (const outcome of result.subjects) {
      io.stdout(
        [
          outcome.action,
          outcome.name,
          outcome.did,
          outcome.didWeb,
          outcome.steps && `(${outcome.steps.join(', ')})`
        ]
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

function lifecycleFrom(values: {
  'rotation-days'?: string | undefined
  'retention-tenant'?: string | undefined
  'retention-registry'?: string | undefined
}): Partial<LifecyclePolicy> {
  const days = (flag: string, value: string, or = ''): number => {
    if (!/^[1-9][0-9]*$/.test(value)) {
      throw new Error(`--${flag} must be a positive whole number${or}`)
    }
    return Number(value)
  }
  const retention = (flag: string, value: string | undefined): Retention =>
    value === undefined || value === 'forever'
      ? 'forever'
      : days(flag, value, ' or forever')
  const rotation = values['rotation-days']
  return {
    ...(rotation !== undefined
      ? { rotationDays: days('rotation-days', rotation) }
      : {}),
    retentionDays: {
      tenant: retention('retention-tenant', values['retention-tenant']),
      registry: retention('retention-registry', values['retention-registry'])
    }
  }
}
