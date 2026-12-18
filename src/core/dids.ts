import { SCID_PLACEHOLDER } from '@interop/did-method-webvh'
import { SUBJECT_NAME_PATTERN } from './subjects.js'

/**
 * A host DIDs are minted under: a lowercase DNS name with an optional port,
 * such as `id.staging.dccommons.org` or `id.localhost:8787`.
 */
const HOST_PATTERN =
  /^(?=.{1,253}(?::|$))[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::(?:[1-9][0-9]{0,4}))?$/

/** Throw unless `host` is a lowercase DNS name with an optional port. */
export function assertHost(host: string): void {
  if (!HOST_PATTERN.test(host)) {
    throw new Error(
      `Invalid host ${JSON.stringify(host)}: expected a lowercase DNS name with an optional port, such as id.localhost or id.localhost:8787`
    )
  }
  const port = host.split(':')[1]
  if (port !== undefined && Number(port) > 65535) {
    throw new Error(`Invalid host ${JSON.stringify(host)}: port above 65535`)
  }
}

/**
 * Where a subject's DID lives on a host: both DIDs and the two published
 * files, beside each other at `u/<name>/`.
 */
export interface HostedLocation {
  /** `did:web:<host>:u:<name>`, the did:web twin. */
  didWeb: string
  /** `did:webvh:{SCID}:<host>:u:<name>`, before the SCID is known. */
  didWebvhTemplate: string
  /** `u/<name>/did.jsonl`, the did:webvh log. */
  logPath: string
  /** `u/<name>/did.json`, the did:web document derived from the log. */
  documentPath: string
}

export function hostedLocation(host: string, name: string): HostedLocation {
  assertHost(host)
  if (!SUBJECT_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid subject name ${JSON.stringify(name)}`)
  }
  // A port's colon is percent-encoded in both methods' DIDs.
  const methodSpecificHost = host.replace(':', '%3A')
  return {
    didWeb: `did:web:${methodSpecificHost}:u:${name}`,
    didWebvhTemplate: `did:webvh:${SCID_PLACEHOLDER}:${methodSpecificHost}:u:${name}`,
    logPath: `u/${name}/did.jsonl`,
    documentPath: `u/${name}/did.json`
  }
}
