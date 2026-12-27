/**
 * The domain separator shared by every key derivation.
 */
export const DS = "atproto-obsidian-e2ee-v1";

/**
 * The 32 zero bytes used as the HKDF salt for the vault keys.
 */
export const Z32: Uint8Array<ArrayBuffer> = new Uint8Array(32);

/**
 * Encode a text in UTF-8.
 *
 * @param text The text to encode.
 * @returns The UTF-8 bytes.
 */
export function utf8(text: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(text);
}

/**
 * Decode UTF-8 bytes, without dropping a byte order mark.
 *
 * @param bytes The bytes to decode.
 * @returns The decoded text.
 *
 * @throws {TypeError} When the bytes are not valid UTF-8.
 */
export function text(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes,
  );
}

/**
 * Render bytes in lower-case hex.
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
 * Decode a lower-case hex string.
 *
 * @param value The hex string to decode.
 * @returns The decoded bytes.
 *
 * @throws {Error} When the string is not even-length hex.
 */
export function unhex(value: string): Uint8Array<ArrayBuffer> {
  if (value.length % 2 !== 0 || /[^0-9a-f]/.test(value)) {
    // The value may be a secret: keep it out of the message.
    throw new Error("The text is not lower-case hex.");
  }
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Join byte arrays.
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
 * Prefix bytes with their length: `u16be(length) || bytes`.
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
 * Encode a big-endian unsigned 32-bit integer.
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
 * Draw random bytes from the platform generator.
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
 * Encode bytes in base64, without padding.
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
 * Decode a base64 string.
 *
 * @param value The base64 string to decode, with or without padding.
 * @returns The decoded bytes.
 *
 * @throws {DOMException} When the text is not base64.
 */
export function unbase64(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}
