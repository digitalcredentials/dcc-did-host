import type { KeyRole } from '../../core/ports.js'

/** A KMS key policy document. */
export interface KeyPolicy {
  Version: '2012-10-17'
  Id: string
  Statement: KeyPolicyStatement[]
}

export interface KeyPolicyStatement {
  Sid: string
  Effect: 'Allow'
  Principal: { AWS: string }
  Action: string[]
  Resource: '*'
}

export interface KeyPolicyRequest {
  role: KeyRole
  /** The writer's role: the only principal that signs with an update key. */
  writerRoleArn: string
  /** Signing keys: the one role that signs credentials with the key. */
  signerRoleArn?: string
}

const ROLE_ARN = /^arn:(aws[a-z-]*):iam::(\d{12}):role\/[\w+=,.@/-]+$/

/**
 * What the account may do to a key through IAM: administer it (including
 * changing its policy, to recover a key or move a signer to a new role),
 * read it and delete it, but never sign with it, grant anyone a use of it (no
 * `CreateGrant`) or point an alias at it. A key policy that left the
 * account out could be changed by nobody but the writer; this keeps the key
 * in the account's hands without letting any IAM policy (the deploy
 * role's, an administrator's) sign with it or move a signer's alias.
 */
export const ACCOUNT_ACTIONS = [
  'kms:DescribeKey',
  'kms:GetPublicKey',
  'kms:GetKeyPolicy',
  'kms:PutKeyPolicy',
  'kms:ListResourceTags',
  'kms:TagResource',
  'kms:UntagResource',
  'kms:UpdateKeyDescription',
  'kms:ListGrants',
  'kms:RevokeGrant',
  'kms:ScheduleKeyDeletion',
  'kms:CancelKeyDeletion'
] as const

/**
 * What the writer may do to any key it made: read it, schedule its
 * deletion, and change its policy. The writer never changes a policy, but
 * KMS makes a key with a policy only if that policy lets the caller change
 * it later (the lockout check), and the writer may not bypass that check.
 * A writer that changed a signing key's policy could add itself as a
 * signer, so every `PutKeyPolicy` on these keys is alarmed on.
 */
export const WRITER_ACTIONS = [
  'kms:DescribeKey',
  'kms:GetPublicKey',
  'kms:PutKeyPolicy',
  'kms:ScheduleKeyDeletion'
] as const

/**
 * The writer signs with update keys only: this service signs DID log
 * entries and never credentials.
 */
export const WRITER_UPDATE_KEY_ACTIONS = ['kms:Sign'] as const

/**
 * Signers find a signing key through its alias, which only the writer
 * points; an update key has no alias.
 */
export const WRITER_SIGNING_KEY_ACTIONS = [
  'kms:CreateAlias',
  'kms:UpdateAlias',
  'kms:DeleteAlias'
] as const

/** What a signing key's signer role may do: sign, and read the key. */
export const SIGNER_ACTIONS = [
  'kms:Sign',
  'kms:GetPublicKey',
  'kms:DescribeKey'
] as const

/**
 * The key policy a managed key is made with. Each names principals, never
 * tags: the account (for administration through IAM, no signing), the
 * writer's role, and for a signing key the one signer role its subject's
 * signer tag maps to.
 *
 * - Update key: only the writer signs, and it has no alias.
 * - Signing key: only the signer role signs; only the writer points its
 *   alias.
 */
export function keyPolicy(request: KeyPolicyRequest): KeyPolicy {
  const { partition, account } = parseRoleArn(request.writerRoleArn)
  const statements: KeyPolicyStatement[] = [
    {
      Sid: 'AccountAdministersKeyButDoesNotSign',
      Effect: 'Allow',
      Principal: { AWS: `arn:${partition}:iam::${account}:root` },
      Action: [...ACCOUNT_ACTIONS],
      Resource: '*'
    },
    {
      Sid: 'WriterManagesKey',
      Effect: 'Allow',
      Principal: { AWS: request.writerRoleArn },
      Action: [
        ...WRITER_ACTIONS,
        ...(request.role === 'update'
          ? WRITER_UPDATE_KEY_ACTIONS
          : WRITER_SIGNING_KEY_ACTIONS)
      ],
      Resource: '*'
    }
  ]
  if (request.role === 'signing') {
    if (request.signerRoleArn === undefined) {
      throw new Error('A signing key needs its signer role')
    }
    assertSameAccount(request.writerRoleArn, request.signerRoleArn)
    statements.push({
      Sid: 'SignerSigns',
      Effect: 'Allow',
      Principal: { AWS: request.signerRoleArn },
      Action: [...SIGNER_ACTIONS],
      Resource: '*'
    })
  } else if (request.signerRoleArn !== undefined) {
    throw new Error('An update key has no signer role')
  }
  return {
    Version: '2012-10-17',
    Id: `dcc-did-host-${request.role}-key`,
    Statement: statements
  }
}

/**
 * Refuse a signer role in another partition or account than the writer's:
 * a key's policy names only roles of the account that holds the key.
 */
export function assertSameAccount(
  writerRoleArn: string,
  signerRoleArn: string
): void {
  const writer = parseRoleArn(writerRoleArn)
  const signer = parseRoleArn(signerRoleArn)
  if (
    signer.partition !== writer.partition ||
    signer.account !== writer.account
  ) {
    throw new Error(
      `Signer role ${signerRoleArn} is not in the writer's account (arn:${writer.partition}:iam::${writer.account})`
    )
  }
}

/** The partition and account of an IAM role ARN, which must be one. */
export function parseRoleArn(arn: string): {
  partition: string
  account: string
} {
  const match = ROLE_ARN.exec(arn)
  if (match === null) {
    throw new Error(`Not an IAM role ARN: ${JSON.stringify(arn)}`)
  }
  return { partition: match[1]!, account: match[2]! }
}
