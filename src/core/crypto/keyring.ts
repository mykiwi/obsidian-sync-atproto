import { argon2idAsync } from "@noble/hashes/argon2.js";
import { concat, DS, hex, lp, randomBytes, u32be, utf8 } from "./bytes.js";
import { hkdfAesKey } from "./hkdf.js";
import { keyIdOf } from "./keys.js";
import { normalizePassphrase, textToSeed } from "./passphrase.js";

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
 * The derivation parameters that this version can use.
 */
export type Kdf = Argon2idKdf | HkdfKdf;

/**
 * The derivation parameters written by a newer version.
 */
export interface UnknownKdf {
  /**
   * The name of a derivation function that this version does not have.
   */
  name: string;

  /**
   * The parameters, kept as they are.
   */
  [parameter: string]: unknown;
}

/**
 * A keyring slot, as a keyring holds it.
 */
export interface Slot {
  /**
   * The derivation parameters.
   */
  kdf: Kdf | UnknownKdf;

  /**
   * The wrapped master key: nonce(12) || ciphertext(32) || tag(16).
   */
  wrapped: Uint8Array;
}

/**
 * A slot that this version can try to open.
 */
export interface UsableSlot extends Slot {
  /**
   * The derivation parameters, known and within the limits.
   */
  kdf: Kdf;
}

/**
 * The controls of an unlock, which may take several seconds on a phone.
 */
export interface UnlockOptions {
  /**
   * Receive the progress of the whole unlock.
   *
   * @param fraction The part done, from 0 to 1.
   */
  onProgress?(fraction: number): void;

  /**
   * The signal that stops the unlock.
   */
  signal?: AbortSignal;
}

/**
 * The error for a secret that opens none of the slots.
 *
 * A damaged keyring gives the same error, as nothing tells the two apart.
 */
export class WrongSecretError extends Error {}

/**
 * The error for a keyring without any slot that this version can use.
 */
export class UnsupportedKeyringError extends Error {}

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
 * The largest number of slots in a keyring.
 */
export const MAX_SLOTS = 8;

/**
 * The largest `m * t` that a keyring can ask for, 4 times our own cost.
 *
 * The server chooses the parameters that a new device reads, so it could
 * otherwise freeze that device.
 */
const MAX_COST = 786432;

/**
 * Create the derivation parameters of a new slot, with a new salt.
 *
 * @param name The derivation function.
 * @returns The parameters.
 */
export function newKdf(name: Kdf["name"]): Kdf {
  const salt = randomBytes(16);
  return name === "argon2id" ? { ...ARGON2ID_V1, salt } : { name, salt };
}

/**
 * Determine if a value is an integer within bounds.
 *
 * @param value The value read from a keyring.
 * @param min The smallest value allowed.
 * @param max The largest value allowed.
 * @returns Whether the value is allowed.
 */
function isWithin(value: unknown, min: number, max: number): boolean {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  );
}

/**
 * Determine if a value is a byte array of a given length.
 *
 * @param value The value read from a keyring.
 * @param length The length expected.
 * @returns Whether the value is such an array.
 */
function isBytes(value: unknown, length: number): boolean {
  return value instanceof Uint8Array && value.length === length;
}

/**
 * Determine if this version can use derivation parameters.
 *
 * @param kdf The parameters, maybe from an untrusted keyring.
 * @returns Whether they are known and within the limits.
 */
function isKdfUsable(kdf: Kdf | UnknownKdf): kdf is Kdf {
  if (!isBytes(kdf.salt, 16)) {
    return false;
  }
  if (kdf.name === "hkdf-sha256") {
    return true;
  }
  const { name, version, m, t, p } = kdf as Argon2idKdf;
  return (
    name === "argon2id" &&
    version === 19 &&
    isWithin(m, 19456, 262144) &&
    isWithin(t, 1, 10) &&
    isWithin(p, 1, 4) &&
    m * t <= MAX_COST
  );
}

/**
 * Determine if this version can try to open a slot.
 *
 * @param slot The slot, maybe from an untrusted keyring.
 * @returns Whether the slot is known and within the limits.
 */
export function isSlotUsable(slot: Slot): slot is UsableSlot {
  return isBytes(slot.wrapped, 60) && isKdfUsable(slot.kdf);
}

/**
 * Build the associated data of a wrapped master key.
 *
 * @param keyId The key identifier.
 * @param kdf The derivation parameters.
 * @returns The associated data.
 */
function wrapAad(keyId: Uint8Array, kdf: Kdf): Uint8Array<ArrayBuffer> {
  const params =
    kdf.name === "argon2id"
      ? concat(u32be(kdf.version), u32be(kdf.m), u32be(kdf.t), u32be(kdf.p))
      : new Uint8Array(0);
  return concat(
    Uint8Array.of(0x01, 0x01),
    lp(keyId),
    lp(utf8(kdf.name)),
    lp(params),
    lp(kdf.salt),
  );
}

/**
 * Derive the key that encrypts the master key in a slot.
 *
 * @param kdf The derivation parameters, within the limits.
 * @param secret The passphrase or the generated key, as typed.
 * @param usage The only operation that the key allows.
 * @param onProgress The function that receives the part done, from 0 to 1, and
 *   that stops the derivation when it throws.
 * @returns The key, or `null` when the slot needs a generated key and the
 *   secret is not one.
 *
 * @throws {RangeError} When the device lacks the memory for Argon2id.
 * @throws {DOMException} When the derivation fails.
 */
async function wrappingKey(
  kdf: Kdf,
  secret: string,
  usage: "encrypt" | "decrypt",
  onProgress?: (fraction: number) => void,
): Promise<CryptoKey | null> {
  let material: Uint8Array | null;
  if (kdf.name === "argon2id") {
    const password = utf8(normalizePassphrase(secret));
    try {
      material = await argon2idAsync(password, kdf.salt, {
        m: kdf.m,
        t: kdf.t,
        p: kdf.p,
        version: kdf.version,
        dkLen: 32,
        asyncTick: 50,
        ...(onProgress && { onProgress }),
      });
    } finally {
      password.fill(0);
    }
  } else {
    material = textToSeed(secret);
  }
  if (material === null) {
    return null;
  }
  try {
    return await hkdfAesKey(material, kdf.salt, `${DS}/kek`, usage);
  } finally {
    material.fill(0);
  }
}

/**
 * Wrap a master key in a new slot.
 *
 * @param masterKey The 32-byte master key.
 * @param keyId The key identifier.
 * @param kdf The derivation parameters, with a salt that no other slot has.
 * @param secret The passphrase or the generated key, as typed.
 * @returns The slot.
 *
 * @throws {RangeError} When no secret could open the slot, or when the secret
 *   is empty or is not a well-formed generated key.
 * @throws {DOMException} When the encryption fails.
 */
export async function wrapMasterKey(
  masterKey: Uint8Array,
  keyId: Uint8Array,
  kdf: Kdf,
  secret: string,
): Promise<Slot> {
  if (masterKey.length !== 32 || !isKdfUsable(kdf)) {
    throw new RangeError("No secret could open such a slot.");
  }
  if (normalizePassphrase(secret) === "") {
    throw new RangeError("The secret is empty.");
  }
  const key = await wrappingKey(kdf, secret, "encrypt");
  if (key === null) {
    throw new RangeError("The secret is not a well-formed generated key.");
  }
  const nonce = randomBytes(12);
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: wrapAad(keyId, kdf) },
    key,
    masterKey as BufferSource,
  );
  return { kdf, wrapped: concat(nonce, new Uint8Array(sealed)) };
}

/**
 * Unwrap the master key of one slot.
 *
 * @param keyId The key identifier.
 * @param slot The slot to open.
 * @param secret The passphrase or the generated key, as typed.
 * @param onProgress The function that receives the part done, from 0 to 1, and
 *   that stops the derivation when it throws.
 * @returns The master key, or `null` when the secret does not open the slot.
 *
 * @throws {RangeError} When the device lacks the memory for Argon2id.
 * @throws {DOMException} When the derivation fails.
 */
async function unwrapMasterKey(
  keyId: Uint8Array,
  slot: UsableSlot,
  secret: string,
  onProgress: (fraction: number) => void,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const { kdf, wrapped } = slot;
  const key = await wrappingKey(kdf, secret, "decrypt", onProgress);
  if (key === null) {
    return null;
  }
  let masterKey: Uint8Array<ArrayBuffer>;
  try {
    masterKey = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: wrapped.subarray(0, 12) as BufferSource,
          additionalData: wrapAad(keyId, kdf),
        },
        key,
        wrapped.subarray(12) as BufferSource,
      ),
    );
  } catch {
    return null;
  }
  // The slot may hold, under this secret, the key of another vault.
  if (hex(await keyIdOf(masterKey)) !== hex(keyId)) {
    masterKey.fill(0);
    return null;
  }
  return masterKey;
}

/**
 * Unlock a keyring with a passphrase or a generated key.
 *
 * @param keyId The key identifier.
 * @param slots The slots of the keyring, not verified.
 * @param secret The text as typed.
 * @param options The progress and the cancellation.
 * @returns The master key.
 *
 * @throws {UnsupportedKeyringError} When no slot is usable, or when there are
 *   more than 8 slots.
 * @throws {WrongSecretError} When every compatible slot failed.
 * @throws {RangeError} When the device lacks the memory for a slot, and no
 *   other slot opened.
 * @throws {DOMException} When the signal stopped the unlock (`AbortError`).
 */
export async function unlock(
  keyId: Uint8Array,
  slots: Slot[],
  secret: string,
  options: UnlockOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  if (slots.length > MAX_SLOTS) {
    throw new UnsupportedKeyringError("The keyring has too many slots.");
  }
  const usable = slots.filter(isSlotUsable);
  if (usable.length === 0) {
    throw new UnsupportedKeyringError("The keyring has no usable slot.");
  }
  // A generated key opens at once. A passphrase may have the same shape, so
  // the passphrase slots are tried in every case.
  const compatible = [
    ...usable.filter(
      ({ kdf }) => kdf.name === "hkdf-sha256" && textToSeed(secret) !== null,
    ),
    ...usable.filter(({ kdf }) => kdf.name === "argon2id"),
  ];
  const costOf = ({ kdf }: UsableSlot) =>
    kdf.name === "argon2id" ? kdf.m * kdf.t : 0;
  const total = compatible.reduce((sum, slot) => sum + costOf(slot), 0);
  let done = 0;
  let percent = 0;
  const throwIfAborted = () => {
    // The `throwIfAborted` method of signals is missing before iOS 15.4.
    if (options.signal?.aborted) {
      throw new DOMException("The unlock was cancelled.", "AbortError");
    }
  };
  const report = (fraction: number) => {
    // Argon2id reports 10,000 steps: one call for each percent is enough.
    const reached = Math.floor(fraction * 100);
    if (reached > percent) {
      percent = reached;
      options.onProgress?.(fraction);
    }
  };

  throwIfAborted();
  let outOfMemory: RangeError | null = null;
  for (const slot of compatible) {
    const cost = costOf(slot);
    try {
      const masterKey = await unwrapMasterKey(keyId, slot, secret, (part) => {
        throwIfAborted();
        report((done + part * cost) / total);
      });
      throwIfAborted();
      if (masterKey !== null) {
        report(1);
        return masterKey;
      }
    } catch (error) {
      // A slot that needs too much memory says nothing about the secret, and
      // another slot may still open.
      if (!(error instanceof RangeError)) {
        throw error;
      }
      outOfMemory = error;
    }
    done += cost;
  }
  throw outOfMemory ?? new WrongSecretError("No slot opened.");
}
