import { deflateSync, Inflate } from "fflate";
import { concat, hex, randomBytes } from "../crypto/bytes.js";
import { blobAad, open, recordAad, seal } from "../crypto/envelope.js";
import { PACK_NSID } from "./nsid.js";

/**
 * The size of pack content to aim for, before compression.
 *
 * Phones must hold a whole pack in memory several times over.
 */
export const PACK_TARGET = 2 * 1024 * 1024;

/**
 * The largest envelope to store in a record rather than in a blob.
 */
export const PACK_RECORD_LIMIT = 512 * 1024;

/**
 * The largest content that a reader accepts, once decompressed.
 */
const MAX_CONTENT = 8 * 1024 * 1024;

/**
 * The compressed bytes to inflate at once.
 *
 * Deflate expands 1,032 times at most: the output of one step stays close to
 * 1 MiB, so a hostile pack is caught long before it fills the memory.
 */
const INFLATE_STEP = 1024;

/**
 * The codec byte of content stored as is.
 */
const CODEC_RAW = 0x00;

/**
 * The codec byte of content compressed with raw deflate.
 */
const CODEC_DEFLATE = 0x01;

/**
 * The bytes that start a pack stored as a blob: `AOPACK`, zero, one.
 */
const BLOB_HEADER = Uint8Array.of(
  0x41,
  0x4f,
  0x50,
  0x41,
  0x43,
  0x4b,
  0x00,
  0x01,
);

/**
 * The error for a pack that cannot be written or read.
 */
export class PackError extends Error {
  /**
   * Indicates if a newer plugin could read the pack.
   */
  readonly newer: boolean;

  /**
   * Create a new pack error instance.
   *
   * @param message The technical detail.
   * @param newer Whether an authenticated pack uses an unknown codec.
   */
  constructor(message: string, newer = false) {
    super(message);
    this.name = "PackError";
    this.newer = newer;
  }
}

/**
 * Create a new random pack identifier.
 *
 * @returns The identifier, 32 hex characters.
 */
export function newPackId(): string {
  return hex(randomBytes(16));
}

/**
 * Seal the content of a pack.
 *
 * The caller compares the length of a record with `PACK_RECORD_LIMIT`: only it
 * knows if the pack may become a blob instead.
 *
 * @param contentBits The bits of the content key.
 * @param id The pack identifier.
 * @param content The chunks, one after the other.
 * @param compress Whether the content is worth compressing.
 * @param as Where the pack will be stored, which the envelope is bound to.
 * @returns The bytes to store, header included for a blob.
 *
 * @throws {PackError} When a reader would refuse the content for its size.
 */
export async function sealPack(
  contentBits: Uint8Array,
  id: string,
  content: Uint8Array,
  compress: boolean,
  as: "record" | "blob",
): Promise<Uint8Array> {
  if (content.length > MAX_CONTENT) {
    throw new PackError(`A pack of ${content.length} bytes is too large.`);
  }
  const plain = encode(content, compress);
  if (as === "record") {
    return seal(contentBits, recordAad(PACK_NSID, id), plain);
  }
  return concat(BLOB_HEADER, await seal(contentBits, blobAad(id), plain));
}

/**
 * Open a pack.
 *
 * @param contentBits The bits of the content key.
 * @param id The pack identifier.
 * @param sealed The stored bytes, header included for a blob.
 * @param as Where the pack was stored.
 * @returns The chunks, one after the other.
 *
 * @throws {PackError} When the blob header is wrong, the codec is unknown, or
 * the content is damaged or too large.
 * @throws {EnvelopeFormatError} When the envelope is not a supported one.
 * @throws {EnvelopeError} When the envelope does not authenticate.
 */
export async function openPack(
  contentBits: Uint8Array,
  id: string,
  sealed: Uint8Array,
  as: "record" | "blob",
): Promise<Uint8Array> {
  if (as === "record") {
    return decode(await open(contentBits, recordAad(PACK_NSID, id), sealed));
  }
  if (!BLOB_HEADER.every((byte, index) => sealed[index] === byte)) {
    throw new PackError("The blob does not start like a pack.");
  }
  const envelope = sealed.subarray(BLOB_HEADER.length);
  return decode(await open(contentBits, blobAad(id), envelope));
}

/**
 * Put the codec byte in front of the content, compressed if asked.
 */
function encode(content: Uint8Array, compress: boolean): Uint8Array {
  if (compress) {
    const deflated = deflateSync(content);
    // Deflate makes incompressible bytes a little larger, which could push a
    // full pack over the size limit of the server.
    if (deflated.length <= content.length) {
      return concat(Uint8Array.of(CODEC_DEFLATE), deflated);
    }
  }
  return concat(Uint8Array.of(CODEC_RAW), content);
}

/**
 * Get the content back from the plaintext of a pack.
 *
 * @throws {PackError} When the codec is unknown, or the content is damaged or
 * too large.
 */
function decode(plain: Uint8Array): Uint8Array {
  const codec = plain[0];
  const stored = plain.subarray(1);
  if (codec === CODEC_DEFLATE) {
    return inflate(stored);
  }
  if (codec === undefined) {
    throw new PackError("The pack has no codec.");
  }
  if (codec !== CODEC_RAW) {
    throw new PackError(`The pack uses the unknown codec ${codec}.`, true);
  }
  if (stored.length > MAX_CONTENT) {
    throw new PackError("The pack is too large.");
  }
  return stored;
}

/**
 * Decompress raw deflate data, and stop as soon as the output is too large.
 *
 * @throws {PackError} When the data is damaged, cut or too large.
 */
function inflate(stored: Uint8Array): Uint8Array {
  if (stored.length === 0) {
    throw new PackError("The compressed content is missing.");
  }
  const parts: Uint8Array[] = [];
  let total = 0;
  const stream = new Inflate((part) => {
    parts.push(part);
    total += part.length;
  });
  for (let at = 0; at < stored.length; at += INFLATE_STEP) {
    const end = at + INFLATE_STEP;
    try {
      stream.push(stored.subarray(at, end), end >= stored.length);
    } catch (error) {
      throw new PackError(
        `The compressed content is damaged: ${String(error)}`,
      );
    }
    if (total > MAX_CONTENT) {
      throw new PackError("The pack is too large once decompressed.");
    }
  }
  return concat(...parts);
}
