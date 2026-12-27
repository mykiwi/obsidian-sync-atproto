import { describe, expect, test } from "vitest";
import { hex, unhex } from "../../src/core/crypto/bytes.js";
import {
  blobAad,
  hiddenId,
  metadataAad,
  open,
  pad,
  recordAad,
  seal,
  unpad,
} from "../../src/core/crypto/envelope.js";
import { hkdf } from "../../src/core/crypto/hkdf.js";
import {
  ARGON2ID_V1,
  isSlotUsable,
  unlock,
  unwrapMasterKey,
  wrapMasterKey,
} from "../../src/core/crypto/keyring.js";
import { keyIdOf, openVaultKeys } from "../../src/core/crypto/keys.js";
import {
  isPassphraseStrong,
  normalizePassphrase,
  seedToText,
  textToSeed,
} from "../../src/core/crypto/passphrase.js";

/**
 * The fixed master key of the specification vector.
 */
const MK = unhex(
  "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
);

/**
 * A sequence of bytes starting at a value.
 */
function seq(length: number, start: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (start + i) & 0xff);
}

describe("hkdf", () => {
  test("matches RFC 5869 appendix A.1", async () => {
    const okm = await hkdf(
      new Uint8Array(22).fill(0x0b),
      unhex("000102030405060708090a0b0c"),
      unhex("f0f1f2f3f4f5f6f7f8f9"),
      42,
    );
    expect(hex(okm)).toBe(
      "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
    );
  });
});

describe("keys", () => {
  test("derives the keyId of the specification vector", async () => {
    expect(hex(await keyIdOf(MK))).toBe("b9897a56726989972df686998384c0b3");
  });
});

describe("passphrase", () => {
  test("normalises the specification example", () => {
    expect(
      normalizePassphrase("  Correct\u00a0horse   battery ﬁsh\u3000staple "),
    ).toBe("Correct horse battery fish staple");
  });

  test("rejects weak passphrases", () => {
    expect(isPassphraseStrong("aaaaaaaaaaaaaaaa")).toBe(false);
    expect(isPassphraseStrong("121212121212")).toBe(false);
    expect(isPassphraseStrong("short")).toBe(false);
    expect(isPassphraseStrong("correct horse battery staple")).toBe(true);
  });
});

describe("seed", () => {
  test("renders the specification seed", () => {
    expect(seedToText(seq(20, 0x30))).toBe(
      "60RK-4CSM-6MV3-EE1S-78XK-RF9Y-7X04-2GJ3",
    );
  });

  test("parses a seed with aliases", () => {
    expect(hex(textToSeed("60rk-4csm-6mv3-ee1s-78xk-rf9y-7x04-2gj3")!)).toBe(
      hex(seq(20, 0x30)),
    );
    expect(textToSeed("not a seed")).toBeNull();
  });
});

describe("keyring", () => {
  test("wraps and unwraps with the specification vectors", async () => {
    const keyId = await keyIdOf(MK);
    const argon = await wrapMasterKey(
      MK,
      keyId,
      { ...ARGON2ID_V1, salt: seq(16, 0x10) },
      "  Correct\u00a0horse   battery ﬁsh\u3000staple ",
      seq(12, 0x20),
    );
    expect(hex(argon.wrapped)).toBe(
      "202122232425262728292a2b72bcebfe8a4c3b6bdc9081911fb49ae3c1b227c6ed6fd135b5cecccf3b1a1dd394a7547d1e064cfff5c383fc6a89ad55",
    );
    const seed = await wrapMasterKey(
      MK,
      keyId,
      { name: "hkdf-sha256", salt: seq(16, 0x40) },
      "60RK-4CSM-6MV3-EE1S-78XK-RF9Y-7X04-2GJ3",
      seq(12, 0x50),
    );
    expect(hex(seed.wrapped)).toBe(
      "505152535455565758595a5b2eaca2e9daf0866664c614081112175fd34b694dd8bff638dcebb30d41e6082019a3e6f1990426ad938aaf871d119e09",
    );
    expect(
      hex(
        await unwrapMasterKey(
          keyId,
          argon,
          "Correct horse battery fish staple",
        ),
      ),
    ).toBe(hex(MK));
    expect(
      hex(
        await unwrapMasterKey(
          keyId,
          seed,
          "60rk 4csm 6mv3 ee1s 78xk rf9y 7x04 2gj3",
        ),
      ),
    ).toBe(hex(MK));
  });

  test("unlock tries hkdf slots first for a seed", async () => {
    const keyId = await keyIdOf(MK);
    const seed = await wrapMasterKey(
      MK,
      keyId,
      { name: "hkdf-sha256", salt: seq(16, 0x40) },
      "60RK-4CSM-6MV3-EE1S-78XK-RF9Y-7X04-2GJ3",
      seq(12, 0x50),
    );
    expect(
      hex(
        await unlock(keyId, [seed], "60RK-4CSM-6MV3-EE1S-78XK-RF9Y-7X04-2GJ3"),
      ),
    ).toBe(hex(MK));
  });

  test("rejects out-of-range argon2id parameters", () => {
    expect(
      isSlotUsable({
        kdf: {
          name: "argon2id",
          version: 19,
          m: 8,
          t: 3,
          p: 1,
          salt: seq(16, 0),
        },
        wrapped: new Uint8Array(60),
      }),
    ).toBe(false);
    expect(
      isSlotUsable({
        kdf: {
          name: "argon2id",
          version: 19,
          m: 65536,
          t: 3,
          p: 1,
          salt: seq(16, 0),
        },
        wrapped: new Uint8Array(60),
      }),
    ).toBe(true);
  });
});

describe("envelope", () => {
  test("builds the specification associated data", () => {
    expect(hex(metadataAad("dev.mykiwi.vault.file", "3lzkvqe2abc2x"))).toBe(
      "010200156465762e6d796b6977692e7661756c742e66696c65000d336c7a6b767165326162633278",
    );
  });

  test("round-trips and rejects a wrong place", async () => {
    const keys = await openVaultKeys(MK);
    const aad = metadataAad("dev.mykiwi.vault.commit", "abc");
    const env = await seal(
      keys.metaBits,
      aad,
      pad(new TextEncoder().encode('{"a":1}')),
      seq(24, 0x60),
    );
    expect(hex(unpad(await open(keys.metaBits, aad, env)))).toBe(
      hex(new TextEncoder().encode('{"a":1}')),
    );
    await expect(
      open(keys.metaBits, metadataAad("dev.mykiwi.vault.commit", "abd"), env),
    ).rejects.toThrow();
  });

  test("computes the hidden identifier of the specification", async () => {
    const keys = await openVaultKeys(MK);
    expect(await hiddenId(keys.ident, "path", "Projets/Idées.md")).toBe(
      "901fa59b897f82585d24fc6546fb1caf",
    );
  });

  test("rejects a short envelope", async () => {
    const keys = await openVaultKeys(MK);
    await expect(
      open(keys.metaBits, metadataAad("a", "b"), new Uint8Array(10)),
    ).rejects.toThrow();
  });

  test("blob associated data binds the pack", () => {
    expect(hex(blobAad("abc"))).toBe("01040003616263");
  });

  test("record associated data differs from metadata", () => {
    expect(hex(recordAad("a", "b"))).not.toBe(hex(metadataAad("a", "b")));
  });
});
