import { concat, hex, text, u32be, utf8 } from "../crypto/bytes.js";
import {
  metadataAad,
  open,
  pad,
  seal,
  sha256,
  unpad,
} from "../crypto/envelope.js";
import { MAX_SLOTS, type Slot } from "../crypto/keyring.js";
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
   * The label and date of each slot, in slot order.
   */
  slots: { label: string; createdAt: number }[];
}

/**
 * The first byte of each kind of value in the canonical form.
 */
const TAG = { scalar: 0, text: 1, bytes: 2, list: 3, fields: 4 };

/**
 * Append the canonical form of a value to a list of parts.
 *
 * Each value starts with its kind and its length, so that two different values
 * never have the same form. Fields are sorted by name, because a server does
 * not have to return them in the order they were written.
 *
 * @param value The value to serialise.
 * @param parts The list to complete.
 */
function appendCanonical(value: unknown, parts: Uint8Array[]): void {
  const append = (tag: number, length: number, content?: Uint8Array) => {
    parts.push(Uint8Array.of(tag), u32be(length));
    if (content) {
      parts.push(content);
    }
  };
  if (value instanceof Uint8Array) {
    append(TAG.bytes, value.length, value);
  } else if (Array.isArray(value)) {
    append(TAG.list, value.length);
    for (const item of value) {
      appendCanonical(item, parts);
    }
  } else if (typeof value === "object" && value !== null) {
    // An undefined field does not exist once stored.
    const fields = Object.entries(value)
      .filter(([, content]) => content !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    append(TAG.fields, fields.length);
    for (const [name, content] of fields) {
      appendCanonical(name, parts);
      appendCanonical(content, parts);
    }
  } else {
    const content = utf8(String(value));
    const tag = typeof value === "string" ? TAG.text : TAG.scalar;
    append(tag, content.length, content);
  }
}

/**
 * Compute the hash of the slots.
 *
 * It covers every field, those of a newer version included.
 *
 * @param slots The slots to hash, in order.
 * @returns The SHA-256 of their canonical form, in hex.
 *
 * @throws {DOMException} When the digest fails.
 */
export async function slotsHashOf(slots: Slot[]): Promise<string> {
  const parts: Uint8Array[] = [];
  appendCanonical(slots, parts);
  return hex(await sha256(concat(...parts)));
}

/**
 * Seal the metadata of a keyring.
 *
 * The slots are kept as they are, those of a newer version included.
 *
 * @param metaBits The raw bits of the metadata key.
 * @param record The record to complete.
 * @param info The metadata, whose labels follow the order of the slots.
 * @returns The record with its `info` envelope.
 *
 * @throws {RangeError} When our own reader would refuse the keyring.
 * @throws {DOMException} When the sealing fails.
 */
export async function sealKeyring(
  metaBits: Uint8Array,
  record: Omit<KeyringRecord, "info">,
  info: Omit<KeyringInfo, "slotsHash">,
): Promise<KeyringRecord> {
  const { name, gen, slots } = info;
  const content: KeyringInfo = {
    name,
    gen,
    slotsHash: await slotsHashOf(record.slots),
    slots: slots.map(({ label, createdAt }) => ({ label, createdAt })),
  };
  if (!isInfoOf(content, record.slots)) {
    throw new RangeError("The keyring metadata does not fit its slots.");
  }
  const sealed = await seal(
    metaBits,
    metadataAad(KEYRING_NSID, "self"),
    pad(utf8(JSON.stringify(content))),
  );
  return { ...record, info: sealed };
}

/**
 * Determine if a value is valid metadata for some slots, hash aside.
 *
 * @param value The value to check.
 * @param slots The slots that the metadata describes.
 * @returns Whether every field is well-formed.
 */
function isInfoOf(value: unknown, slots: Slot[]): value is KeyringInfo {
  const info = value as Partial<KeyringInfo> | null;
  return (
    typeof info === "object" &&
    info !== null &&
    typeof info.name === "string" &&
    Number.isSafeInteger(info.gen) &&
    info.gen! >= 1 &&
    slots.length >= 1 &&
    slots.length <= MAX_SLOTS &&
    Array.isArray(info.slots) &&
    info.slots.length === slots.length &&
    info.slots.every(
      (slot: Partial<KeyringInfo["slots"][number]> | null) =>
        typeof slot?.label === "string" && Number.isFinite(slot.createdAt),
    )
  );
}

/**
 * Open the metadata of a keyring.
 *
 * @param metaBits The raw bits of the metadata key.
 * @param record The record, not verified.
 * @returns The metadata, or `null` when it is not authentic, malformed, or made
 *   for other slots.
 */
export async function openKeyring(
  metaBits: Uint8Array,
  record: KeyringRecord,
): Promise<KeyringInfo | null> {
  try {
    const sealed = await open(
      metaBits,
      metadataAad(KEYRING_NSID, "self"),
      record.info,
    );
    const info: unknown = JSON.parse(text(unpad(sealed)));
    if (
      !isInfoOf(info, record.slots) ||
      info.slotsHash !== (await slotsHashOf(record.slots))
    ) {
      return null;
    }
    return info;
  } catch {
    return null;
  }
}

/**
 * Get the key of the marker that a device creates when it leaves a generation.
 *
 * @param gen The generation left behind.
 * @returns The marker record key.
 */
export function generationMarker(gen: number): string {
  return `gen-${gen}`;
}
