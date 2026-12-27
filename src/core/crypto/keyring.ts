import { argon2idAsync } from "@noble/hashes/argon2.js";
import { concat, DS, lp, randomBytes, u32be, utf8 } from "./bytes.js";
import { hkdf } from "./hkdf.js";
import { passphraseBytes, seedBytes, textToSeed } from "./passphrase.js";
import { hex } from "./bytes.js";
import { keyIdOf } from "./keys.js";

/**
 * The Argon2id parameters of a passphrase slot.
 */
export interface Argon2idKdf {
  /**
   * The name of the derivation function used.
   */
  name: "argon2id";

  /**
   * The Argon2 version, always 19.
   */
  version: number;

  /**
   * The memory cost in kibibytes.
   */
  m: number;

  /**
   * The number of passes.
   */
  t: number;

  /**
   * The number of lanes.
   */
  p: number;

  /**
   * The 16-byte salt.
   */
  salt: Uint8Array;
}

/**
 * The HKDF parameters of a generated-key slot.
 */
export interface HkdfKdf {
  /**
   * The name of the derivation function used.
   */
  name: "hkdf-sha256";

  /**
   * The 16-byte salt.
   */
  salt: Uint8Array;
}

/**
 * The derivation parameters of a keyring slot.
 */
export type Kdf = Argon2idKdf | HkdfKdf;

/**
 * A keyring slot.
 */
export interface Slot {
  /**
   * The derivation parameters.
   */
  kdf: Kdf;

  /**
   * The wrapped master key: nonce(12) || ciphertext || tag.
   */
  wrapped: Uint8Array;
}

/**
 * The Argon2id parameters used for every new passphrase slot.
 */
export const ARGON2ID_V1: Omit<Argon2idKdf, "salt"> = {
  name: "argon2id",
  version: 19,
  m: 65536,
  t: 3,
  p: 1,
};

/**
 * The associated data of a wrapped master key.
 *
 * @param keyId The key identifier.
 * @param kdf The derivation parameters.
 * @returns The associated data.
 */
export function wrapAad(keyId: Uint8Array, kdf: Kdf): Uint8Array {
  const params =
    kdf.name === "argon2id"
      ? concat(u32be(kdf.version), u32be(kdf.m), u32be(kdf.t), u32be(kdf.p))
      : new Uint8Array(0);
  return concat(
    new Uint8Array([0x01, 0x01]),
    lp(keyId),
    lp(utf8(kdf.name)),
    lp(params),
    lp(kdf.salt),
  );
}

/**
 * Derive the key-encryption key of a slot.
 *
 * @param kdf The derivation parameters.
 * @param secret The passphrase bytes or the seed bytes.
 * @returns The 32-byte KEK.
 *
 * @throws {DOMException} When the derivation fails.
 */
export async function kekOf(
  kdf: Kdf,
  secret: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  if (kdf.name === "argon2id") {
    const derived = await argon2idAsync(secret, kdf.salt, {
      m: kdf.m,
      t: kdf.t,
      p: kdf.p,
      version: 0x13,
      dkLen: 32,
      asyncTick: 50,
    });
    return hkdf(derived, kdf.salt, utf8(`${DS}/kek`), 32);
  }
  return hkdf(secret, kdf.salt, utf8(`${DS}/kek`), 32);
}

/**
 * Wrap a master key in a slot.
 *
 * @param masterKey The 32-byte master key.
 * @param keyId The key identifier.
 * @param kdf The derivation parameters, salt included.
 * @param secret The passphrase or the seed text.
 * @param nonce The 12-byte nonce; random when omitted.
 * @returns The slot.
 *
 * @throws {DOMException} When the encryption fails.
 */
export async function wrapMasterKey(
  masterKey: Uint8Array,
  keyId: Uint8Array,
  kdf: Kdf,
  secret: string,
  nonce: Uint8Array = randomBytes(12),
): Promise<Slot> {
  if (nonce.length !== 12) {
    throw new Error("Wrap nonce must be 12 bytes.");
  }
  const input =
    kdf.name === "argon2id"
      ? passphraseBytes(secret)
      : (seedBytes(secret) ?? new Uint8Array(0));
  const kek = await kekOf(kdf, input);
  const key = await crypto.subtle.importKey(
    "raw",
    kek as BufferSource,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const sealed = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: nonce as BufferSource,
      additionalData: wrapAad(keyId, kdf) as BufferSource,
    },
    key,
    masterKey as BufferSource,
  );
  return {
    kdf,
    wrapped: concat(nonce, new Uint8Array(sealed)),
  };
}

/**
 * Unwrap a master key from a slot.
 *
 * @param keyId The key identifier.
 * @param slot The slot to open.
 * @param secret The passphrase or the seed text.
 * @returns The 32-byte master key.
 *
 * @throws {DOMException} When the authentication tag fails.
 */
export async function unwrapMasterKey(
  keyId: Uint8Array,
  slot: Slot,
  secret: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (slot.wrapped.length !== 60) {
    throw new Error("Wrapped master key is not 60 bytes.");
  }
  const input =
    slot.kdf.name === "argon2id"
      ? passphraseBytes(secret)
      : (seedBytes(secret) ?? new Uint8Array(0));
  const kek = await kekOf(slot.kdf, input);
  const key = await crypto.subtle.importKey(
    "raw",
    kek as BufferSource,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
  const plain = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: slot.wrapped.slice(0, 12) as BufferSource,
      additionalData: wrapAad(keyId, slot.kdf) as BufferSource,
    },
    key,
    slot.wrapped.slice(12),
  );
  const masterKey = new Uint8Array(plain);
  if (hex(await keyIdOf(masterKey)) !== hex(keyId)) {
    throw new Error("Unwrapped master key has a different keyId.");
  }
  return masterKey;
}

/**
 * Determine if a slot is usable for unlocking.
 *
 * @param slot The slot to test.
 * @returns Whether the slot passes the plan limits.
 */
export function isSlotUsable(slot: Slot): boolean {
  if (slot.wrapped.length !== 60 || slot.kdf.salt.length !== 16) {
    return false;
  }
  if (slot.kdf.name === "hkdf-sha256") {
    return true;
  }
  if (slot.kdf.name !== "argon2id") {
    return false;
  }
  const { version, m, t, p } = slot.kdf;
  return (
    Number.isInteger(version) &&
    Number.isInteger(m) &&
    Number.isInteger(t) &&
    Number.isInteger(p) &&
    version === 19 &&
    m >= 19456 &&
    m <= 262144 &&
    t >= 1 &&
    t <= 10 &&
    p >= 1 &&
    p <= 4 &&
    m * t <= 786432
  );
}

/**
 * Unlock a keyring with a passphrase or a seed.
 *
 * @param keyId The key identifier.
 * @param slots The keyring slots.
 * @param secret The text as typed.
 * @returns The master key.
 *
 * @throws {DOMException} When every compatible slot fails.
 */
export async function unlock(
  keyId: Uint8Array,
  slots: Slot[],
  secret: string,
): Promise<Uint8Array<ArrayBuffer>> {
  if (slots.length > 8) {
    throw new Error("A keyring has at most 8 slots.");
  }
  const usable = slots.filter(isSlotUsable);
  const ordered =
    textToSeed(secret) !== null
      ? [
          ...usable.filter((slot) => slot.kdf.name === "hkdf-sha256"),
          ...usable.filter((slot) => slot.kdf.name === "argon2id"),
        ]
      : usable;
  let last: unknown;
  for (const slot of ordered) {
    try {
      return await unwrapMasterKey(keyId, slot, secret);
    } catch (error) {
      last = error;
    }
  }
  throw last instanceof Error ? last : new Error("No slot opened.");
}
