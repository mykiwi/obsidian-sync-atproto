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
