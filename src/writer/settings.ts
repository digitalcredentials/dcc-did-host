import { assertHost } from '../core/dids.js'
import type {
  LifecyclePolicy,
  Retention,
  RetentionDays
} from '../core/lifecycle.js'
import { SUBJECT_NAME_PATTERN } from '../core/subjects.js'
import { assertSameAccount, parseRoleArn } from '../adapters/aws/key-policy.js'

/**
 * Every environment variable the writer reads, and nothing else does; each is
 * listed in `settings.contract.json`. All are required and none has a
 * default: the deploying template sets each one.
 */
export const SETTING_NAMES = [
  'ENVIRONMENT',
  'ID_HOST',
  'BUCKET_NAME',
  'KEY_RECORD_TABLE_NAME',
  'DISTRIBUTION_ID_PARAMETER',
  'KMS_ALIAS_PREFIX',
  'WRITER_ROLE_ARN',
  'SIGNER_ROLES',
  'ROTATION_DAYS',
  'OLD_KEY_RETENTION_DAYS_TENANT',
  'OLD_KEY_RETENTION_DAYS_REGISTRY',
  'BUILD_REPO',
  'BUILD_SHA'
] as const

export type SettingName = (typeof SETTING_NAMES)[number]

export type { Retention }

export interface Settings {
  environment: string
  /** The host DIDs are minted under, such as `id.staging.dccommons.org`. */
  idHost: string
  bucketName: string
  keyRecordTableName: string
  /** The SSM parameter that holds the CloudFront distribution's id. */
  distributionIdParameter: string
  /** `alias/dcc-did-host/<env>/`. */
  kmsAliasPrefix: string
  writerRoleArn: string
  /** Each signer tag's role. */
  signerRoles: Readonly<Record<string, string>>
  rotationDays: number
  oldKeyRetentionDays: RetentionDays
  build: { repo: string; sha: string }
}

/**
 * One setting that is missing or invalid. It names the variable and says what
 * is wrong with it, and never carries a value: `/health/ready` is public.
 */
export interface SettingProblem {
  name: SettingName
  problem: string
}

export type SettingsResult =
  { ok: true; settings: Settings } | { ok: false; problems: SettingProblem[] }

/** Thrown when work needs settings that did not read. */
export class SettingsError extends Error {
  readonly name = 'SettingsError'

  constructor(readonly problems: readonly SettingProblem[]) {
    super(
      `Settings are missing or invalid: ${problems
        .map((p) => `${p.name} (${p.problem})`)
        .join(', ')}`
    )
  }
}

/**
 * Read the settings from the environment. A missing or invalid setting never
 * throws: the result lists every problem, so start-up never crashes and each
 * route can answer for itself.
 */
export function readSettings(
  env: Readonly<Record<string, string | undefined>>
): SettingsResult {
  const problems: SettingProblem[] = []
  const take = <T>(
    name: SettingName,
    parse: (value: string) => T
  ): T | undefined => {
    const value = env[name]
    if (value === undefined || value === '') {
      problems.push({ name, problem: 'is not set' })
      return undefined
    }
    try {
      return parse(value)
    } catch (error) {
      problems.push({
        name,
        problem: error instanceof Error ? error.message : 'is invalid'
      })
      return undefined
    }
  }
  const invalid = (problem: string): never => {
    throw new Error(problem)
  }

  const environment = take('ENVIRONMENT', (v) =>
    /^[a-z][a-z0-9]*$/.test(v)
      ? v
      : invalid('must be lowercase letters and digits')
  )
  const idHost = take('ID_HOST', (v) => {
    try {
      assertHost(v)
    } catch {
      invalid('must be a lowercase DNS name with an optional port')
    }
    return v
  })
  const bucketName = take('BUCKET_NAME', (v) => v)
  const keyRecordTableName = take('KEY_RECORD_TABLE_NAME', (v) => v)
  const distributionIdParameter = take('DISTRIBUTION_ID_PARAMETER', (v) =>
    /^\/[A-Za-z0-9_.\-/]+$/.test(v)
      ? v
      : invalid('must be an SSM parameter name starting with /')
  )
  const kmsAliasPrefix = take('KMS_ALIAS_PREFIX', (v) =>
    /^alias\/[A-Za-z0-9/_-]*\/$/.test(v)
      ? v
      : invalid('must be alias/.../ ending in /')
  )
  const writerRoleArn = take('WRITER_ROLE_ARN', (v) => {
    try {
      parseRoleArn(v)
    } catch {
      invalid('must be an IAM role ARN')
    }
    return v
  })
  const signerRoles = take('SIGNER_ROLES', parseSignerRoles)
  // A key's policy names only roles of the account that holds the key.
  if (signerRoles !== undefined && writerRoleArn !== undefined) {
    if (
      Object.values(signerRoles).some((arn) => {
        try {
          assertSameAccount(writerRoleArn, arn)
          return false
        } catch {
          return true
        }
      })
    ) {
      problems.push({
        name: 'SIGNER_ROLES',
        problem: "has a role outside WRITER_ROLE_ARN's account"
      })
    }
  }
  const rotationDays = take('ROTATION_DAYS', parseDays)
  const retentionTenant = take('OLD_KEY_RETENTION_DAYS_TENANT', parseRetention)
  const retentionRegistry = take(
    'OLD_KEY_RETENTION_DAYS_REGISTRY',
    parseRegistryRetention
  )
  const buildRepo = take('BUILD_REPO', (v) => v)
  const buildSha = take('BUILD_SHA', (v) =>
    /^[0-9a-f]{40}$/.test(v) ? v : invalid('must be a 40-character commit SHA')
  )

  if (
    problems.length > 0 ||
    environment === undefined ||
    idHost === undefined ||
    bucketName === undefined ||
    keyRecordTableName === undefined ||
    distributionIdParameter === undefined ||
    kmsAliasPrefix === undefined ||
    writerRoleArn === undefined ||
    signerRoles === undefined ||
    rotationDays === undefined ||
    retentionTenant === undefined ||
    retentionRegistry === undefined ||
    buildRepo === undefined ||
    buildSha === undefined
  ) {
    return { ok: false, problems }
  }
  return {
    ok: true,
    settings: {
      environment,
      idHost,
      bucketName,
      keyRecordTableName,
      distributionIdParameter,
      kmsAliasPrefix,
      writerRoleArn,
      signerRoles,
      rotationDays,
      oldKeyRetentionDays: {
        tenant: retentionTenant,
        registry: retentionRegistry
      },
      build: { repo: buildRepo, sha: buildSha }
    }
  }
}

function parseSignerRoles(value: string): Record<string, string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error('must be JSON')
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    Object.values(parsed).some((role) => typeof role !== 'string')
  ) {
    throw new Error('must be a JSON object of signer tags to role ARNs')
  }
  const roles = parsed as Record<string, string>
  for (const [tag, arn] of Object.entries(roles)) {
    if (!SUBJECT_NAME_PATTERN.test(tag)) {
      throw new Error('has a signer tag that is not one lowercase segment')
    }
    try {
      parseRoleArn(arn)
    } catch {
      throw new Error('has a value that is not an IAM role ARN')
    }
  }
  return roles
}

function parseDays(value: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new Error('must be a positive whole number')
  }
  return Number(value)
}

/** Registry DIDs keep old public keys for ever, in every environment. */
function parseRegistryRetention(value: string): 'forever' {
  if (value !== 'forever') {
    throw new Error('must be forever: registry DIDs keep old public keys')
  }
  return value
}

function parseRetention(value: string): Retention {
  if (value === 'forever') return value
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new Error('must be a positive whole number or forever')
  }
  return Number(value)
}

/** The lifecycle settings the deploy sets; the rest take the core's defaults. */
export function lifecycleSettings(
  settings: Settings
): Pick<LifecyclePolicy, 'rotationDays' | 'retentionDays'> {
  return {
    rotationDays: settings.rotationDays,
    retentionDays: settings.oldKeyRetentionDays
  }
}
