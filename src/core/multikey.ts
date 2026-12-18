import {
  multibaseDecode,
  multibaseEncode,
  MultibaseEncoding
} from '@interop/did-method-webvh'

/** The multicodec header of an Ed25519 public key (`ed25519-pub`, 0xed). */
const ED25519_PUB_HEADER = Uint8Array.of(0xed, 0x01)

/** A raw 32-byte Ed25519 public key as a Multikey `publicKeyMultibase` (`z6Mk…`). */
export function ed25519Multikey(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) {
    throw new Error(
      `An Ed25519 public key is 32 bytes, not ${publicKey.length}`
    )
  }
  const bytes = new Uint8Array(ED25519_PUB_HEADER.length + publicKey.length)
  bytes.set(ED25519_PUB_HEADER)
  bytes.set(publicKey, ED25519_PUB_HEADER.length)
  return multibaseEncode(bytes, MultibaseEncoding.BASE58_BTC)
}

/** The raw 32-byte Ed25519 public key in a `z6Mk…` Multikey. */
export function ed25519PublicKey(multikey: string): Uint8Array {
  const { bytes, encoding } = multibaseDecode(multikey)
  if (
    encoding !== MultibaseEncoding.BASE58_BTC ||
    bytes.length !== 34 ||
    bytes[0] !== ED25519_PUB_HEADER[0] ||
    bytes[1] !== ED25519_PUB_HEADER[1]
  ) {
    throw new Error(`Not an Ed25519 Multikey: ${multikey}`)
  }
  return bytes.slice(2)
}
