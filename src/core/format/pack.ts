import { deflateSync, inflateSync } from "fflate";
import { randomBytes } from "../crypto/bytes.js";
import { blobAad, open, recordAad, seal } from "../crypto/envelope.js";
import { PACK_NSID } from "./nsid.js";

/**
 * The target size of a pack, before compression.
 */
export const PACK_TARGET = 2 * 1024 * 1024;

/**
 * The maximum size of a record pack envelope.
 */
export const PACK_RECORD_LIMIT = 512 * 1024;

/**
 * The codec byte for uncompressed pack content.
 */
export const CODEC_RAW = 0x00;

/**
 * The codec byte for deflate-compressed pack content.
 */
export const CODEC_DEFLATE = 0x01;

/**
 * The error for a pack that does not decode.
 */
export class PackError extends Error {}

/**
 * A pack ready to send.
 */
export interface Pack {
  /**
   * The 32-hex pack identifier.
   */
  id: string;

  /**
   * Whether the pack is a record or a blob.
   */
  blob: boolean;

  /**
   * The sealed envelope, or the blob bytes with the magic header.
   */
  bytes: Uint8Array;

  /**
   * The uncompressed content length.
   */
  length: number;
}

/**
 * Build a pack from file chunks.
 *
 * @param contentBits The `K_content` bits.
 * @param content The uncompressed content, chunks in order.
 * @param compressible Whether to compress with deflate.
 * @param id The pack identifier; random when omitted.
 * @returns The built pack.
 *
 * @throws {DOMException} When the sealing fails.
 */
export async function buildPack(
  contentBits: Uint8Array,
  content: Uint8Array,
  compressible: boolean,
  id: string = Array.from(randomBytes(16))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join(""),
): Promise<Pack> {
  const codec = compressible ? CODEC_DEFLATE : CODEC_RAW;
  const stored = compressible ? deflateSync(content, { level: 6 }) : content;
  const plain = new Uint8Array(1 + stored.length);
  plain[0] = codec;
  plain.set(stored, 1);
  const recordEnvelope = await seal(
    contentBits,
    recordAad(PACK_NSID, id),
    plain,
  );
  if (recordEnvelope.length <= PACK_RECORD_LIMIT) {
    return { id, blob: false, bytes: recordEnvelope, length: content.length };
  }
  const blobEnvelope = await seal(contentBits, blobAad(id), plain);
  const bytes = new Uint8Array(8 + blobEnvelope.length);
  bytes.set(new TextEncoder().encode("AOPACK\x00\x01"), 0);
  bytes.set(blobEnvelope, 8);
  return { id, blob: true, bytes, length: content.length };
}

/**
 * Open a record pack.
 *
 * @param contentBits The `K_content` bits.
 * @param id The pack identifier.
 * @param sealed The sealed envelope.
 * @returns The uncompressed content.
 *
 * @throws {PackError} When the codec is unknown or the content is too large.
 * @throws {Error} When the envelope does not authenticate.
 */
export async function openRecordPack(
  contentBits: Uint8Array,
  id: string,
  sealed: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const plain = await open(contentBits, recordAad(PACK_NSID, id), sealed);
  return decodePack(plain);
}

/**
 * Open a blob pack.
 *
 * @param contentBits The `K_content` bits.
 * @param id The pack identifier.
 * @param bytes The blob bytes with the magic header.
 * @returns The uncompressed content.
 *
 * @throws {PackError} When the header is wrong or the codec is unknown.
 * @throws {Error} When the envelope does not authenticate.
 */
export async function openBlobPack(
  contentBits: Uint8Array,
  id: string,
  bytes: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const magic = new TextEncoder().encode("AOPACK\x00\x01");
  if (
    bytes.length < magic.length ||
    !magic.every((byte, i) => bytes[i] === byte)
  ) {
    throw new PackError("Blob pack header is wrong.");
  }
  const plain = await open(contentBits, blobAad(id), bytes.slice(8));
  return decodePack(plain);
}

/**
 * Decode a pack plaintext.
 *
 * @param plain The codec byte followed by the stored content.
 * @returns The uncompressed content.
 *
 * @throws {PackError} When the codec is unknown or the content exceeds 8 MiB.
 */
export function decodePack(plain: Uint8Array): Uint8Array<ArrayBuffer> {
  if (plain.length === 0) {
    throw new PackError("Empty pack plaintext.");
  }
  const codec = plain[0];
  const stored = plain.slice(1);
  if (codec === CODEC_RAW) {
    return stored;
  }
  if (codec === CODEC_DEFLATE) {
    const out = inflateSync(stored);
    if (out.length > 8 * 1024 * 1024) {
      throw new PackError("Decompressed pack exceeds 8 MiB.");
    }
    return out;
  }
  throw new PackError(`Unknown pack codec: ${codec}`);
}
