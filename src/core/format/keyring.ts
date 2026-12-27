import { concat, hex, randomBytes, text, utf8 } from "../crypto/bytes.js";
import { metadataAad, open, pad, seal, unpad } from "../crypto/envelope.js";
import { sha256 } from "../crypto/envelope.js";
import type { Slot } from "../crypto/keyring.js";
import { KEYRING_NSID } from "./nsid.js";

/**
 * The keyring record, in clear.
 */
export interface KeyringRecord {
  /**
   * The format version.
   */
  v: 1;

  /**
   * The 16-byte key identifier.
   */
  keyId: Uint8Array;

  /**
   * The slots, 1 to 8.
   */
  slots: Slot[];

  /**
   * The sealed metadata envelope.
   */
  info: Uint8Array;
}

/**
 * The keyring metadata, inside the `info` envelope.
 */
export interface KeyringInfo {
  /**
   * The vault name.
   */
  name: string;

  /**
   * The generation, 1 at creation.
   */
  gen: number;

  /**
   * The SHA-256 of the canonical slots.
   */
  slotsHash: string;

  /**
   * The slot labels, in slot order.
   */
  slots: { label: string; createdAt: number }[];
}

/**
 * The canonical form of the slots, for hashing.
 *
 * @param slots The slots whose hash is computed.
 * @returns The canonical bytes.
 */
export function canonicalSlots(slots: Slot[]): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (const slot of slots) {
    parts.push(utf8(slot.kdf.name));
    parts.push(slot.kdf.salt);
    parts.push(slot.wrapped);
  }
  return concat(...parts);
}

/**
 * Compute the hash of the slots.
 *
 * @param slots The slots whose hash is computed.
 * @returns The hex hash.
 *
 * @throws {DOMException} When the digest fails.
 */
export async function slotsHashOf(slots: Slot[]): Promise<string> {
  return hex(await sha256(canonicalSlots(slots)));
}

/**
 * Seal a keyring record.
 *
 * @param metaBits The `K_meta` bits.
 * @param record The record to seal.
 * @param info The metadata.
 * @returns The record with its `info` envelope.
 *
 * @throws {DOMException} When the sealing fails.
 */
export async function sealKeyring(
  metaBits: Uint8Array,
  record: Omit<KeyringRecord, "info">,
  info: Omit<KeyringInfo, "slotsHash">,
): Promise<KeyringRecord> {
  const sealedInfo = await seal(
    metaBits,
    metadataAad(KEYRING_NSID, "self"),
    pad(
      utf8(
        JSON.stringify({ ...info, slotsHash: await slotsHashOf(record.slots) }),
      ),
    ),
  );
  return { ...record, info: sealedInfo };
}

/**
 * Open a keyring record.
 *
 * @param metaBits The `K_meta` bits.
 * @param record The record to open.
 * @returns The metadata, or `null` when the envelope fails.
 *
 * @throws {DOMException} When the digest fails.
 */
export async function openKeyring(
  metaBits: Uint8Array,
  record: KeyringRecord,
): Promise<KeyringInfo | null> {
  try {
    const plain = unpad(
      await open(metaBits, metadataAad(KEYRING_NSID, "self"), record.info),
    );
    const info = JSON.parse(text(plain)) as KeyringInfo;
    if (info.slotsHash !== (await slotsHashOf(record.slots))) {
      return null;
    }
    return info;
  } catch {
    return null;
  }
}

/**
 * The marker key for a generation.
 *
 * @param gen The generation left behind.
 * @returns The marker record key.
 */
export function generationMarker(gen: number): string {
  return `gen-${gen}`;
}

/**
 * A fresh 16-byte salt.
 *
 * @returns The fresh salt.
 */
export function newSalt(): Uint8Array<ArrayBuffer> {
  return randomBytes(16);
}
