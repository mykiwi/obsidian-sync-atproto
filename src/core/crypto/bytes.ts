/**
 * The domain separator shared by every key derivation.
 */
export const DS = "atproto-obsidian-e2ee-v1";

/**
 * The 32 zero bytes used as the HKDF salt for the vault keys.
 */
export const Z32: Uint8Array<ArrayBuffer> = new Uint8Array(32);

/**
 * The bytes of a text in UTF-8.
 *
 * @param text The text to encode.
 * @returns The UTF-8 bytes.
 */
export function utf8(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text);
}

/**
 * The text of UTF-8 bytes.
 *
 * @param bytes The bytes to decode.
 * @returns The decoded text.
 */
export function text(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/**
 * The lower-case hex of bytes.
 *
 * @param bytes The bytes to render.
 * @returns The hex string.
 */
export function hex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * The bytes of a lower-case hex string.
 *
 * @param value The hex string to decode.
 * @returns The decoded bytes.
 *
 * @throws {Error} When the string is not even-length hex.
 */
export function unhex(value: string): Uint8Array<ArrayBuffer> {
  if (value.length % 2 !== 0 || /[^0-9a-f]/.test(value)) {
    throw new Error(`Not lower-case hex: ${value}`);
  }
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * The concatenation of byte arrays.
 *
 * @param parts The arrays to join.
 * @returns The joined bytes.
 */
export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * The length-prefixed form of bytes: `u16be(length) || bytes`.
 *
 * @param bytes The bytes to prefix.
 * @returns The prefixed bytes.
 *
 * @throws {Error} When the bytes exceed the `u16be` limit.
 */
export function lp(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.length > 0xffff) {
    throw new Error("Length prefix overflow.");
  }
  const out = new Uint8Array(2 + bytes.length);
  out[0] = (bytes.length >> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

/**
 * A big-endian unsigned 32-bit integer.
 *
 * @param value The integer to encode.
 * @returns The four bytes.
 */
export function u32be(value: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(4);
  out[0] = (value >>> 24) & 0xff;
  out[1] = (value >>> 16) & 0xff;
  out[2] = (value >>> 8) & 0xff;
  out[3] = value & 0xff;
  return out;
}

/**
 * Random bytes from the platform generator.
 *
 * @param length The number of bytes to draw.
 * @returns The drawn random bytes.
 */
export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

/**
 * The base64 of bytes, without padding.
 *
 * @param bytes The bytes to encode.
 * @returns The base64 string.
 */
export function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/=+$/u, "");
}

/**
 * The bytes of a base64 string.
 *
 * @param value The base64 string to decode.
 * @returns The decoded bytes.
 */
export function unbase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}
