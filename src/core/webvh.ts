import {
  BASE_CONTEXT,
  buildVersionId,
  createDataIntegrityProofTemplate,
  deriveHash,
  generateParallelDidWeb,
  logToJsonlString,
  METHOD_PROTOCOL_V1_0,
  readLogFromString,
  resolveDIDFromLog,
  SCID_PLACEHOLDER,
  signDataIntegrityProof,
  signerFromExternalKey,
  type DIDDoc,
  type DIDLog,
  type DIDLogEntry
} from '@interop/did-method-webvh'
import { hostedLocation } from './dids.js'
import { ed25519Multikey } from './multikey.js'

/** An Ed25519 key that signs through a callback: a KMS key, a local key. */
export interface ExternalEd25519Key {
  /** The raw 32-byte public key. */
  publicKey: Uint8Array
  /** Sign the 64-byte message a Data Integrity proof signs. */
  sign(message: Uint8Array): Promise<Uint8Array>
}

export interface GenesisInput {
  host: string
  name: string
  /** Signs the entry and is its only `updateKeys` entry. */
  updateKey: ExternalEd25519Key
  /** The raw public key of the first signing key, listed as `assertionMethod`. */
  signingPublicKey: Uint8Array
  /** The entry's `versionTime`; fractions of a second are dropped. */
  versionTime: Date
  /** The log's `ttl`, in seconds. */
  ttl: number
}

export interface Genesis {
  /** `did:webvh:<SCID>:<host>:u:<name>`. */
  did: string
  /** `did:web:<host>:u:<name>`, listed in the document's `alsoKnownAs`. */
  didWeb: string
  /** The signing key's verification-method id: `<did>#<publicKeyMultibase>`. */
  verificationMethodId: string
  log: DIDLog
}

/**
 * The first entry of a did:webvh log: `portable: true` (or the DID could never
 * move host), the update key as its only `updateKeys`, the signing key as an
 * `assertionMethod` Multikey, the did:web twin in `alsoKnownAs`, the given
 * `ttl`, no witnesses and no pre-rotation. Signed once, by the update key.
 *
 * Built here rather than with the library's `createDID`, which cannot set
 * `ttl`; it uses the library's own hashing and proof functions, and the
 * library's resolver checks the result before it is returned.
 *
 * The SCID and `versionId` depend only on the keys, host, name, time and
 * `ttl`, so building it again from the same inputs gives the same DID.
 */
export async function createGenesis(input: GenesisInput): Promise<Genesis> {
  const location = hostedLocation(input.host, input.name)
  const versionTime = isoSeconds(input.versionTime)
  const updateKey = ed25519Multikey(input.updateKey.publicKey)
  const signingKey = ed25519Multikey(input.signingPublicKey)
  const template = location.didWebvhTemplate
  const vmTemplate = `${template}#${signingKey}`

  const state: DIDDoc = {
    '@context': [...BASE_CONTEXT],
    id: template,
    alsoKnownAs: [location.didWeb],
    verificationMethod: [
      {
        id: vmTemplate,
        type: 'Multikey',
        controller: template,
        publicKeyMultibase: signingKey
      }
    ],
    assertionMethod: [vmTemplate]
  }
  const preliminary: DIDLogEntry = {
    versionId: SCID_PLACEHOLDER,
    versionTime,
    parameters: {
      method: METHOD_PROTOCOL_V1_0,
      scid: SCID_PLACEHOLDER,
      updateKeys: [updateKey],
      portable: true,
      ttl: input.ttl
    },
    state
  }
  const scid = await deriveHash(preliminary)
  const entry = JSON.parse(
    JSON.stringify(preliminary).replaceAll(SCID_PLACEHOLDER, scid)
  ) as DIDLogEntry
  entry.versionId = buildVersionId(1, await deriveHash(entry))

  const signer = signerFromExternalKey({
    publicKeyMultibase: updateKey,
    sign: ({ data }) => input.updateKey.sign(data)
  })
  const proofTemplate = createDataIntegrityProofTemplate({
    verificationMethod: signer.getVerificationMethodId(),
    created: versionTime,
    proofPurpose: 'assertionMethod'
  })
  entry.proof = [await signDataIntegrityProof(entry, proofTemplate, signer)]

  const log = [entry]
  const { did } = await resolveLog(log)
  return {
    did,
    didWeb: location.didWeb,
    verificationMethodId: `${did}#${signingKey}`,
    log
  }
}

/**
 * Resolve a log held in memory, verifying every entry, with no network.
 * Throws if the log does not verify or the DID is deactivated.
 */
export async function resolveLog(
  log: DIDLog
): Promise<{ did: string; doc: DIDDoc }> {
  const { did, doc, meta } = await resolveDIDFromLog(log, { network: 'none' })
  if (meta.error !== undefined || doc === null) {
    throw new Error(
      `DID log does not resolve: ${meta.error ?? 'no document'}${
        meta.problemDetails?.detail ? ` (${meta.problemDetails.detail})` : ''
      }`
    )
  }
  return { did, doc }
}

/**
 * The did:web document for a did:webvh log: the log's current document with
 * `did:webvh:<SCID>:` rewritten to `did:web:` and the did:webvh DID added to
 * `alsoKnownAs`, as the did:webvh specification's parallel did:web
 * conversion (by the library's `generateParallelDidWeb`). It carries no
 * proof: whoever resolves it trusts only the host.
 */
export async function deriveDidWebDocument(log: DIDLog): Promise<DIDDoc> {
  const { did, doc } = await resolveLog(log)
  return generateParallelDidWeb(did, doc)
}

/** A log as published: JSON Lines, each line ending in a newline. */
export function serializeLog(log: DIDLog): string {
  return `${logToJsonlString(log)}\n`
}

export function parseLog(text: string): DIDLog {
  return readLogFromString(text)
}

/** A DID document as published in `did.json`. */
export function serializeDocument(doc: DIDDoc): string {
  return `${JSON.stringify(doc, null, 2)}\n`
}

/** UTC ISO 8601 to the second, the form `versionTime` takes. */
export function isoSeconds(date: Date): string {
  if (Number.isNaN(date.getTime())) throw new Error('Invalid date')
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}
