import { utf8 } from "./bytes.js";
import { randomBytes } from "./bytes.js";

/**
 * The Crockford base32 alphabet, without `I`, `L`, `O` and `U`.
 */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Normalise a passphrase for derivation.
 *
 * @param value The passphrase as typed.
 * @returns The normalised passphrase.
 */
export function normalizePassphrase(value: string): string {
  return value
    .replace(/[“”«»]/gu, '"')
    .replace(/[‘’]/gu, "'")
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ");
}

/**
 * Determine if a passphrase is acceptable for a new vault.
 *
 * @param value The passphrase as typed.
 * @returns Whether the passphrase passes the strength rule.
 */
const COMMON_WORDS = [
  "password",
  "qwerty",
  "azerty",
  "letmein",
  "welcome",
  "admin",
  "dragon",
  "master",
  "sunshine",
  "monkey",
  "football",
  "shadow",
  "superman",
  "batman",
  "trustno",
  "hello",
  "freedom",
  "whatever",
  "charlie",
];

/**
 * Determine if a passphrase is acceptable for a new vault.
 *
 * @param value The passphrase as typed.
 * @param handle The account handle, when known.
 * @param vaultName The vault name, when known.
 * @returns Whether the passphrase passes the strength rule.
 */
export function isPassphraseStrong(
  value: string,
  handle = "",
  vaultName = "",
): boolean {
  const normalized = normalizePassphrase(value);
  const codePoints = Array.from(normalized);
  if (codePoints.length < 12 || new Set(codePoints).size < 6) {
    return false;
  }
  // A run of digits, letters or keyboard keys in either direction.
  for (let i = 0; i + 3 < codePoints.length; i++) {
    const steps = [
      codePoints[i + 1]!.charCodeAt(0) - codePoints[i]!.charCodeAt(0),
      codePoints[i + 2]!.charCodeAt(0) - codePoints[i + 1]!.charCodeAt(0),
      codePoints[i + 3]!.charCodeAt(0) - codePoints[i + 2]!.charCodeAt(0),
    ];
    if (
      steps.every((step) => step === 1) ||
      steps.every((step) => step === -1)
    ) {
      return false;
    }
  }
  // A repeated block of 4 or more code points.
  for (let block = 4; block <= codePoints.length / 2; block++) {
    for (let i = 0; i + block * 2 <= codePoints.length; i++) {
      if (
        codePoints.slice(i, i + block).join("") ===
        codePoints.slice(i + block, i + block * 2).join("")
      ) {
        return false;
      }
    }
  }
  // A common word followed by digits.
  const lower = normalized.toLowerCase();
  if (
    COMMON_WORDS.some((word) => lower.startsWith(word)) &&
    /\d$/u.test(normalized)
  ) {
    return false;
  }
  if (handle && lower.includes(handle.toLowerCase().split(".")[0] ?? "")) {
    return false;
  }
  if (vaultName && lower.includes(vaultName.toLowerCase())) {
    return false;
  }
  return true;
}

/**
 * Generate a new recovery key.
 *
 * @returns The 20 random bytes of the key.
 */
export function newSeed(): Uint8Array<ArrayBuffer> {
  return randomBytes(20);
}

/**
 * Render a seed as 8 groups of 4 Crockford base32 characters.
 *
 * @param seed The 20 bytes of the key.
 * @returns The grouped text.
 *
 * @throws {RangeError} When the seed is not 20 bytes.
 */
export function seedToText(seed: Uint8Array): string {
  if (seed.length !== 20) {
    throw new RangeError("A seed is 20 bytes.");
  }
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of seed) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(value >> bits) & 31];
    }
  }
  if (bits > 0) {
    out += ALPHABET[(value << (5 - bits)) & 31];
  }
  return out
    .slice(0, 32)
    .split("")
    .reduce<string[]>(
      (groups, char, index) =>
        index % 4 === 0
          ? [...groups, char]
          : groups.map((group, i) =>
              i === groups.length - 1 ? group + char : group,
            ),
      [],
    )
    .join("-");
}

/**
 * Parse a seed from its grouped text.
 *
 * @param value The text as typed.
 * @returns The 20 bytes, or `null` when the text is not a seed.
 */
export function textToSeed(value: string): Uint8Array<ArrayBuffer> | null {
  const cleaned = value
    .toUpperCase()
    .replace(/[\s-]+/gu, "")
    .replace(/O/gu, "0")
    .replace(/[IL]/gu, "1");
  if (
    cleaned.length !== 32 ||
    ![...cleaned].every((char) => ALPHABET.includes(char))
  ) {
    return null;
  }
  let bits = 0;
  let acc = 0;
  const out: number[] = [];
  for (const char of cleaned) {
    acc = (acc << 5) | ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  if (out.length !== 20) {
    return null;
  }
  return new Uint8Array(out);
}

/**
 * Determine if a text has the shape of a seed.
 *
 * @param value The text to test.
 * @returns Whether the text parses as a seed.
 */
export function looksLikeSeed(value: string): boolean {
  return textToSeed(value) !== null;
}

/**
 * The bytes of a seed text, for the HKDF slot.
 *
 * @param value The seed text.
 * @returns The 20 bytes, or `null`.
 */
export function seedBytes(value: string): Uint8Array<ArrayBuffer> | null {
  return textToSeed(value);
}

/**
 * The UTF-8 bytes of a normalised passphrase.
 *
 * @param value The passphrase as typed.
 * @returns The bytes used as Argon2id input.
 */
export function passphraseBytes(value: string): Uint8Array<ArrayBuffer> {
  return utf8(normalizePassphrase(value));
}
