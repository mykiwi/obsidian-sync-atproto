import { hmac } from "@noble/hashes/hmac.js";
import { sha256 as sha256Sync } from "@noble/hashes/sha2.js";
import { concat, DS, hex, lp, randomBytes, utf8 } from "./bytes.js";
import { hkdfAesKey } from "./hkdf.js";

/**
 * The derivation context of the key of one envelope.
 */
const MESSAGE_INFO = `${DS}/msg`;

/**
 * The initialization vector of every envelope.
 *
 * It can be fixed because each envelope has its own key, derived from a random
 * nonce of 24 bytes.
 */
const ZERO_IV = new Uint8Array(12);

/**
 * The error for an envelope that does not authenticate.
 */
export class EnvelopeError extends Error {}

/**
 * The error for an envelope of an unsupported format.
 */
export class EnvelopeFormatError extends Error {}

/**
 * Build the associated data of a metadata envelope.
 *
 * @param collection The collection of the record to bind.
 * @param rkey The record key.
 * @returns The associated data.
 */
export function metadataAad(collection: string, rkey: string): Uint8Array {
  return concat(
    Uint8Array.of(0x01, 0x02),
    lp(utf8(collection)),
    lp(utf8(rkey)),
  );
}

/**
 * Build the associated data of a content envelope stored in a record.
 *
 * @param collection The collection of the record to bind.
 * @param rkey The record key.
 * @returns The associated data.
 */
export function recordAad(collection: string, rkey: string): Uint8Array {
  return concat(
    Uint8Array.of(0x01, 0x03),
    lp(utf8(collection)),
    lp(utf8(rkey)),
  );
}

/**
 * Build the associated data of a blob pack envelope.
 *
 * @param packId The pack identifier.
 * @returns The associated data.
 */
export function blobAad(packId: string): Uint8Array {
  return concat(Uint8Array.of(0x01, 0x04), lp(utf8(packId)));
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
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) {
    end -= 1;
  }
  // A padding takes 1 to 256 bytes, and ends on a multiple of 256.
  if (
    end < 0 ||
    padded[end] !== 0x80 ||
    padded.length % 256 !== 0 ||
    padded.length - end > 256
  ) {
    throw new EnvelopeError("The padding is missing or malformed.");
  }
  return new Uint8Array(padded.subarray(0, end));
}

/**
 * Seal plaintext in an envelope.
 *
 * @param baseBits The raw bits of the metadata key or of the content key.
 * @param aad The associated data.
 * @param plaintext The plaintext to seal.
 * @param nonce The 24-byte nonce; random when omitted.
 * @returns The envelope.
 *
 * @throws {RangeError} When the nonce is not 24 bytes.
 * @throws {DOMException} When the encryption fails.
 */
export async function seal(
  baseBits: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
  nonce: Uint8Array = randomBytes(24),
): Promise<Uint8Array<ArrayBuffer>> {
  if (nonce.length !== 24) {
    throw new RangeError("An envelope nonce is 24 bytes.");
  }
  const key = await hkdfAesKey(baseBits, nonce, MESSAGE_INFO, "encrypt");
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: ZERO_IV, additionalData: aad as BufferSource },
    key,
    plaintext as BufferSource,
  );
  return concat(Uint8Array.of(0x01), nonce, new Uint8Array(sealed));
}

/**
 * Open an envelope.
 *
 * @param baseBits The raw bits of the metadata key or of the content key.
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
    throw new EnvelopeFormatError("The envelope format is not supported.");
  }
  const key = await hkdfAesKey(
    baseBits,
    envelope.subarray(1, 25),
    MESSAGE_INFO,
    "decrypt",
  );
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: ZERO_IV, additionalData: aad as BufferSource },
      key,
      envelope.subarray(25) as BufferSource,
    );
    return new Uint8Array(plain);
  } catch {
    throw new EnvelopeError("The envelope is not authentic.");
  }
}

/**
 * Compute the hidden identifier of a label and a value.
 *
 * @param identBits The raw bits of the identifier key.
 * @param label The use of the identifier, for example `copy`.
 * @param value The value to identify.
 * @returns The 16-byte identifier as lower-case hex.
 */
export function hiddenId(
  identBits: Uint8Array,
  label: string,
  value: string,
): string {
  const data = concat(utf8(label), Uint8Array.of(0), utf8(value));
  return hex(hmac(sha256Sync, identBits, data).subarray(0, 16));
}

/**
 * Compute the SHA-256 of bytes.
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
