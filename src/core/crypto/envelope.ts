import { concat, lp, randomBytes, utf8 } from "./bytes.js";
import { hkdf } from "./hkdf.js";

/**
 * The error for an envelope that does not authenticate.
 */
export class EnvelopeError extends Error {}

/**
 * The error for an envelope of an unsupported format.
 */
export class EnvelopeFormatError extends Error {}

/**
 * The associated data of a metadata envelope.
 *
 * @param collection The collection of the record to bind.
 * @param rkey The record key.
 * @returns The associated data.
 */
export function metadataAad(collection: string, rkey: string): Uint8Array {
  return concat(
    new Uint8Array([0x01, 0x02]),
    lp(utf8(collection)),
    lp(utf8(rkey)),
  );
}

/**
 * The associated data of a content envelope stored in a record.
 *
 * @param collection The collection of the record to bind.
 * @param rkey The record key.
 * @returns The associated data.
 */
export function recordAad(collection: string, rkey: string): Uint8Array {
  return concat(
    new Uint8Array([0x01, 0x03]),
    lp(utf8(collection)),
    lp(utf8(rkey)),
  );
}

/**
 * The associated data of a blob pack envelope.
 *
 * @param packId The pack identifier.
 * @returns The associated data.
 */
export function blobAad(packId: string): Uint8Array {
  return concat(new Uint8Array([0x01, 0x04]), lp(utf8(packId)));
}

/**
 * Pad metadata plaintext to the next multiple of 256 bytes.
 *
 * @param plaintext The plaintext to pad.
 * @returns The padded plaintext.
 */
export function pad(plaintext: Uint8Array): Uint8Array<ArrayBuffer> {
  const padded = new Uint8Array((Math.floor(plaintext.length / 256) + 1) * 256);
  padded.set(plaintext);
  padded[plaintext.length] = 0x80;
  return padded;
}

/**
 * Remove the padding added by `pad`.
 *
 * @param padded The padded plaintext.
 * @returns The plaintext.
 *
 * @throws {EnvelopeError} When the padding is missing or malformed.
 */
export function unpad(padded: Uint8Array): Uint8Array<ArrayBuffer> {
  if (padded.length === 0 || padded.length % 256 !== 0) {
    throw new EnvelopeError("Bad metadata padding.");
  }
  let end = padded.length;
  while (end > 0 && padded[end - 1] === 0) {
    end -= 1;
  }
  if (end === 0 || padded[end - 1] !== 0x80) {
    throw new EnvelopeError("Bad metadata padding.");
  }
  return padded.slice(0, end - 1);
}

/**
 * Seal plaintext in an envelope.
 *
 * @param baseBits The raw bits of `K_meta` or `K_content`.
 * @param aad The associated data.
 * @param plaintext The plaintext to seal.
 * @param nonce The 24-byte nonce; random when omitted.
 * @returns The envelope.
 *
 * @throws {DOMException} When the encryption fails.
 */
export async function seal(
  baseBits: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
  nonce: Uint8Array = randomBytes(24),
): Promise<Uint8Array<ArrayBuffer>> {
  if (nonce.length !== 24) {
    throw new EnvelopeError("Envelope nonce must be 24 bytes.");
  }
  const bits = await hkdf(
    baseBits,
    nonce,
    utf8("atproto-obsidian-e2ee-v1/msg"),
    32,
  );
  const key = await crypto.subtle.importKey(
    "raw",
    bits as BufferSource,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const sealed = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: new Uint8Array(12),
      additionalData: aad as BufferSource,
    },
    key,
    plaintext as BufferSource,
  );
  return concat(new Uint8Array([0x01]), nonce, new Uint8Array(sealed));
}

/**
 * Open an envelope.
 *
 * @param baseBits The raw bits of `K_meta` or `K_content`.
 * @param aad The associated data.
 * @param envelope The envelope to open.
 * @returns The plaintext.
 *
 * @throws {EnvelopeFormatError} When the envelope is too short or not version 1.
 * @throws {EnvelopeError} When the authentication tag fails.
 */
export async function open(
  baseBits: Uint8Array,
  aad: Uint8Array,
  envelope: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  if (envelope.length < 41 || envelope[0] !== 0x01) {
    throw new EnvelopeFormatError("Unsupported envelope format.");
  }
  const nonce = envelope.slice(1, 25);
  const bits = await hkdf(
    baseBits,
    nonce,
    utf8("atproto-obsidian-e2ee-v1/msg"),
    32,
  );
  const key = await crypto.subtle.importKey(
    "raw",
    bits as BufferSource,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: new Uint8Array(12),
        additionalData: aad as BufferSource,
      },
      key,
      envelope.slice(25),
    );
    return new Uint8Array(plain);
  } catch {
    throw new EnvelopeError("Envelope authentication failed.");
  }
}

/**
 * The hidden identifier of a label and a value.
 *
 * @param identKey The `K_ident` key.
 * @param label The label, for example `copy` or `path`.
 * @param value The value to identify.
 * @returns The 16-byte identifier as lower-case hex.
 *
 * @throws {DOMException} When the HMAC fails.
 */
export async function hiddenId(
  identKey: CryptoKey,
  label: string,
  value: string,
): Promise<string> {
  const data = concat(utf8(label), new Uint8Array([0]), utf8(value));
  const mac = await crypto.subtle.sign("HMAC", identKey, data);
  return Array.from(new Uint8Array(mac).slice(0, 16))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * The SHA-256 of bytes.
 *
 * @param bytes The bytes to hash.
 * @returns The digest.
 *
 * @throws {DOMException} When the digest fails.
 */
export async function sha256(
  bytes: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return new Uint8Array(digest);
}
