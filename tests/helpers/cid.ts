import { sha256 } from "@noble/hashes/sha2.js";

/**
 * The alphabet of the lower-case base32 encoding of RFC 4648.
 */
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * Compute a version 1 content identifier.
 *
 * @param codec The kind of content: a record or raw bytes.
 * @param bytes The content.
 * @returns The identifier, as the server writes it.
 */
export function cidOf(codec: "record" | "raw", bytes: Uint8Array): string {
  const binary = new Uint8Array(36);
  binary.set([0x01, codec === "record" ? 0x71 : 0x55, 0x12, 0x20]);
  binary.set(sha256(bytes), 4);
  let out = "b";
  let buffer = 0;
  let bits = 0;
  for (const byte of binary) {
    buffer = ((buffer << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32.charAt((buffer >> bits) & 31);
    }
  }
  return out + BASE32.charAt((buffer << (5 - bits)) & 31);
}
