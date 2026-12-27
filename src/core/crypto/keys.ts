import { DS, randomBytes, utf8, Z32 } from "./bytes.js";
import { hkdf } from "./hkdf.js";

/**
 * The keys derived from the master key.
 */
export interface VaultKeys {
  /**
   * The 16-byte identifier of the master key.
   */
  keyId: Uint8Array;

  /**
   * The raw bits of the key that seals metadata envelopes.
   */
  metaBits: Uint8Array;

  /**
   * The raw bits of the key that seals content envelopes.
   */
  contentBits: Uint8Array;

  /**
   * The raw bits of the HMAC key of the hidden identifiers.
   */
  identBits: Uint8Array;
}

/**
 * Create a new random master key.
 *
 * @returns The 32-byte master key.
 */
export function newMasterKey(): Uint8Array<ArrayBuffer> {
  return randomBytes(32);
}

/**
 * Compute the key identifier of a master key.
 *
 * @param masterKey The 32-byte master key.
 * @returns The 16-byte key identifier.
 *
 * @throws {DOMException} When the derivation fails.
 */
export async function keyIdOf(
  masterKey: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  return hkdf(masterKey, Z32, utf8(`${DS}/keyid`), 16);
}

/**
 * Derive the vault keys from a master key.
 *
 * @param masterKey The 32-byte master key.
 * @returns The derived keys.
 *
 * @throws {DOMException} When a derivation fails.
 */
export async function openVaultKeys(masterKey: Uint8Array): Promise<VaultKeys> {
  const [keyId, metaBits, contentBits, identBits] = await Promise.all([
    keyIdOf(masterKey),
    hkdf(masterKey, Z32, utf8(`${DS}/meta`), 32),
    hkdf(masterKey, Z32, utf8(`${DS}/content`), 32),
    hkdf(masterKey, Z32, utf8(`${DS}/ident`), 32),
  ]);
  return { keyId, metaBits, contentBits, identBits };
}
