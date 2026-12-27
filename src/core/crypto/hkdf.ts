import { utf8 } from "./bytes.js";

/**
 * Derive bytes with HKDF-SHA-256.
 *
 * @param ikm The input keying material to expand.
 * @param salt The salt mixed into the extract step.
 * @param info The context bytes identifying the use.
 * @param length The number of bytes to derive.
 * @returns The derived HKDF bytes.
 *
 * @throws {DOMException} When the derivation fails.
 */
export async function hkdf(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const base = await crypto.subtle.importKey(
    "raw",
    ikm as BufferSource,
    "HKDF",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: salt as BufferSource,
      info: info as BufferSource,
    },
    base,
    length * 8,
  );
  return new Uint8Array(bits);
}

/**
 * Derive an AES-256-GCM key with HKDF-SHA-256.
 *
 * The key never exists as bytes that a script could read.
 *
 * @param ikm The input keying material to expand.
 * @param salt The salt mixed into the extract step.
 * @param info The text identifying the use.
 * @param usage The only operation that the key allows.
 * @returns The derived key.
 *
 * @throws {DOMException} When the derivation fails.
 */
export async function hkdfAesKey(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: string,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey(
    "raw",
    ikm as BufferSource,
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: salt as BufferSource,
      info: utf8(info),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}
