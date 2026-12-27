import { DS, Z32, utf8 } from "./bytes.js";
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
   * The HMAC key for hidden identifiers.
   */
  ident: CryptoKey;
}

/**
 * Create a new random master key.
 *
 * @returns The 32-byte master key.
 */
export function newMasterKey(): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(32);
  crypto.getRandomValues(out);
  return out;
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
  const base = await crypto.subtle.importKey(
    "raw",
    masterKey as BufferSource,
    "HKDF",
    false,
    ["deriveBits", "deriveKey"],
  );
  const derive = async (info: string): Promise<Uint8Array<ArrayBuffer>> => {
    const bits = await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: Z32, info: utf8(info) },
      base,
      256,
    );
    return new Uint8Array(bits);
  };
  const metaBits = await derive(`${DS}/meta`);
  const contentBits = await derive(`${DS}/content`);
  const ident = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: Z32, info: utf8(`${DS}/ident`) },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
  return { keyId: await keyIdOf(masterKey), metaBits, contentBits, ident };
}
