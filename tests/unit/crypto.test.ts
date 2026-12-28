import { argon2id } from "@noble/hashes/argon2.js";
import { describe, expect, test } from "vitest";
import {
  base64,
  concat,
  hex,
  text,
  unbase64,
  unhex,
  utf8,
} from "../../src/core/crypto/bytes.js";
import {
  blobAad,
  EnvelopeError,
  EnvelopeFormatError,
  hiddenId,
  metadataAad,
  open,
  pad,
  recordAad,
  seal,
  sha256,
  unpad,
} from "../../src/core/crypto/envelope.js";
import { hkdf } from "../../src/core/crypto/hkdf.js";
import {
  isSlotUsable,
  type Kdf,
  newKdf,
  type Slot,
  unlock,
  UnsupportedKeyringError,
  wrapMasterKey,
  WrongSecretError,
} from "../../src/core/crypto/keyring.js";
import {
  keyIdOf,
  newMasterKey,
  openVaultKeys,
} from "../../src/core/crypto/keys.js";

/**
 * The master key of every fixed vector.
 */
const MASTER_KEY = seq(32, 0x00);

/**
 * The identifier of the master key of the vectors.
 */
const KEY_ID = unhex("b9897a56726989972df686998384c0b3");

/**
 * The text form of the generated key made of the bytes `30` to `43`.
 */
const SEED_TEXT = "60RK-4CSM-6MV3-EE1S-78XK-RF9Y-7X04-2GJ3";

/**
 * The passphrase slot of the specification, at full cost.
 */
const PASSPHRASE_SLOT: Slot = {
  kdf: {
    name: "argon2id",
    version: 19,
    m: 65536,
    t: 3,
    p: 1,
    salt: seq(16, 0x10),
  },
  wrapped: unhex(
    "202122232425262728292a2b72bcebfe8a4c3b6bdc9081911fb49ae3c1b227c6ed6fd135b5cecccf3b1a1dd394a7547d1e064cfff5c383fc6a89ad55",
  ),
};

/**
 * The generated-key slot of the specification.
 */
const SEED_SLOT: Slot = {
  kdf: { name: "hkdf-sha256", salt: seq(16, 0x40) },
  wrapped: unhex(
    "505152535455565758595a5b2eaca2e9daf0866664c614081112175fd34b694dd8bff638dcebb30d41e6082019a3e6f1990426ad938aaf871d119e09",
  ),
};

/**
 * A slot derived from no secret at all, as a writer that does not check the
 * generated key would produce.
 */
const EMPTY_SECRET_SLOT: Slot = {
  kdf: { name: "hkdf-sha256", salt: seq(16, 0x40) },
  wrapped: unhex(
    "505152535455565758595a5b2c44cde2d468abfbf06ceaa337ea42f0cc81c8e20197da253a27a6027fb4e0cd032ea1c949bbc82793bf0a4eeafd6c9c",
  ),
};

/**
 * The cheapest Argon2id cost that a reader accepts, to keep the tests fast.
 */
const CHEAP: Kdf = {
  name: "argon2id",
  version: 19,
  m: 19456,
  t: 1,
  p: 1,
  salt: seq(16, 0x10),
};

/**
 * The slot of a phrase of 32 letters that also reads as a generated key.
 */
const KEY_SHAPED_PHRASE_SLOT: Slot = {
  kdf: CHEAP,
  wrapped: unhex(
    "202122232425262728292a2be515b487631f2155ab925f2fb37ada4dd8d3f7fe827b27e52dcc667ef4c3563d86ce5a81449ae643eedf8c076eeac853",
  ),
};

/**
 * Texts that look like a generated key and are not.
 */
const MALFORMED_KEYS = [
  "",
  "not a key",
  "correct horse battery staple",
  SEED_TEXT.slice(0, -1),
  `${SEED_TEXT}0`,
  // `U` is not a letter of the alphabet.
  SEED_TEXT.replace("R", "U"),
];

/**
 * Create a run of consecutive byte values.
 *
 * @param length The number of bytes.
 * @param start The value of the first byte.
 * @returns The bytes.
 */
function seq(length: number, start: number): Uint8Array<ArrayBuffer> {
  return Uint8Array.from({ length }, (_, i) => (start + i) & 0xff);
}

/**
 * Copy bytes with one bit inverted.
 *
 * @param bytes The bytes to copy.
 * @param at The position of the altered byte.
 * @returns The altered copy.
 */
function flip(bytes: Uint8Array, at: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes);
  out[at] = (out[at] ?? 0) ^ 1;
  return out;
}

/**
 * Create a slot whose derivation differs from the cheap one.
 *
 * @param kdf The fields to replace.
 * @returns The slot, whose wrapped key opens with nothing.
 */
function slotWith(kdf: Record<string, unknown>): Slot {
  return {
    kdf: { ...CHEAP, ...kdf },
    wrapped: KEY_SHAPED_PHRASE_SLOT.wrapped,
  };
}

describe("bytes", () => {
  test("base64 gives the values of rfc 4648, without padding", () => {
    for (const [clear, encoded] of [
      ["", ""],
      ["f", "Zg"],
      ["fo", "Zm8"],
      ["foo", "Zm9v"],
      ["foobar", "Zm9vYmFy"],
    ] as const) {
      expect(base64(utf8(clear))).toBe(encoded);
      expect(text(unbase64(encoded))).toBe(clear);
    }
    expect(text(unbase64("Zg=="))).toBe("f");
    const every = seq(256, 0);
    expect(hex(unbase64(base64(every)))).toBe(hex(every));
  });

  test("decoding a text keeps every byte or fails", () => {
    const marked = concat(Uint8Array.of(0xef, 0xbb, 0xbf), utf8("é"));
    expect(hex(utf8(text(marked)))).toBe(hex(marked));
    expect(() => text(Uint8Array.of(0x61, 0xff))).toThrow(TypeError);
  });
});

describe("primitives", () => {
  test("sha-256 gives the digest published for abc", async () => {
    expect(hex(await sha256(utf8("abc")))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  test("hkdf gives the output of rfc 5869 appendix a.1", async () => {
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

  test("hkdf gives the output of rfc 5869 appendix a.3 without salt or info", async () => {
    const okm = await hkdf(
      new Uint8Array(22).fill(0x0b),
      new Uint8Array(0),
      new Uint8Array(0),
      42,
    );
    expect(hex(okm)).toBe(
      "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8",
    );
  });

  test("argon2id gives the tag of rfc 9106 section 5.3", () => {
    const tag = argon2id(
      new Uint8Array(32).fill(1),
      new Uint8Array(16).fill(2),
      {
        t: 3,
        m: 32,
        p: 4,
        dkLen: 32,
        key: new Uint8Array(8).fill(3),
        personalization: new Uint8Array(12).fill(4),
        version: 0x13,
      },
    );
    expect(hex(tag)).toBe(
      "0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659",
    );
  });

  test("aes-256-gcm gives the output of the published test case 16", async () => {
    const key = await crypto.subtle.importKey(
      "raw",
      unhex("feffe9928665731c6d6a8f9467308308".repeat(2)),
      "AES-GCM",
      false,
      ["encrypt"],
    );
    const sealed = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: unhex("cafebabefacedbaddecaf888"),
        additionalData: unhex("feedfacedeadbeeffeedfacedeadbeefabaddad2"),
      },
      key,
      unhex(
        "d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39",
      ),
    );
    expect(hex(new Uint8Array(sealed))).toBe(
      "522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f66276fc6ece0f4e1768cddf8853bb2d551b",
    );
  });
});

describe("vault keys", () => {
  test("the sub-keys are those of the fixed vector", async () => {
    const keys = await openVaultKeys(MASTER_KEY);
    expect(hex(keys.keyId)).toBe(hex(KEY_ID));
    expect(hex(keys.metaBits)).toBe(
      "6285a7f3f7ba09a5947de0e0dca688e1fe3fdc16ec70ecf396700cab1be928ef",
    );
    expect(hex(keys.contentBits)).toBe(
      "514106583461713ea294ec54559bce0076fc23765444795d561c68c2c7d45f14",
    );
    expect(hex(keys.identBits)).toBe(
      "a69482b464120f804c65e6d7214fb1df8c74f19d0f652fc60ae6cf305dcf518e",
    );
    expect(hex(await keyIdOf(MASTER_KEY))).toBe(hex(KEY_ID));
  });

  test("a new master key is 32 bytes and never the same", () => {
    const first = newMasterKey();
    expect(first).toHaveLength(32);
    expect(hex(newMasterKey())).not.toBe(hex(first));
  });
});

describe("hidden identifiers", () => {
  test("the identifiers are those of the fixed vectors", async () => {
    const { identBits } = await openVaultKeys(MASTER_KEY);
    expect(hiddenId(identBits, "path", "Projets/Idées.md")).toBe(
      "901fa59b897f82585d24fc6546fb1caf",
    );
    expect(
      hiddenId(
        identBits,
        "copy",
        "e0e1e2e3e4e5e6e7e8e9eaebecedeeef:01a2b7ea5f00c0c1c2c3c4c5c6c7",
      ),
    ).toBe("b4335aa74fb78e0262737e5c59e9825c");
  });

  test("the label, the value and the key all change the identifier", async () => {
    const { identBits, metaBits } = await openVaultKeys(MASTER_KEY);
    const ids = [
      hiddenId(identBits, "copy", "ab"),
      hiddenId(identBits, "path", "ab"),
      hiddenId(identBits, "copy", "ac"),
      hiddenId(identBits, "copya", "b"),
      hiddenId(metaBits, "copy", "ab"),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("envelope", () => {
  test("the associated data names the purpose and the place", () => {
    expect(hex(metadataAad("software.mk.obsidian.file", "3lzkvqe2abc2x"))).toBe(
      "01020019736f6674776172652e6d6b2e6f6273696469616e2e66696c65000d336c7a6b767165326162633278",
    );
    expect(hex(recordAad("ab", "c"))).toBe("010300026162000163");
    expect(hex(blobAad("abc"))).toBe("01040003616263");
  });

  test("sealing gives the bytes of the fixed vector", async () => {
    const { metaBits } = await openVaultKeys(MASTER_KEY);
    const aad = metadataAad("software.mk.obsidian.file", "3lzkvqe2abc2x");
    const plain = '{"path":"Projets/Idées.md","size":1234}';
    const envelope = await seal(metaBits, aad, pad(utf8(plain)), seq(24, 0x60));
    expect(hex(envelope)).toBe(
      "01606162636465666768696a6b6c6d6e6f7071727374757677b2f3e853bf16761dc89e60c31865a3ab0863d71d4e183423971ab331962cdd2eae9d5a90e9c58bbd529b6f0f0c9083fdda200ba8b082b10914f2aab69b176d36e848e2dd0dd80fd0a24af7adf2eda06e315d0300ca35f70540806c5adaae86d9120077adf9c91c2cb60700ada1205dee7a6d61b4f4b534d9d7526fec09aaf09275a2fe35c4eaec0546ed2095b2889efa30efd1d8e6b481b81f0c667f751434cf52737de940cc0587b9b4371f55a7ce08d8f027189096a4f8a0b6f826faf487325e0feca2545a2f6e55c6e694dd5c95eb62ba83460d1e1071448036f443f5e96b0083f8fb12f5f7d23c4d6279108ab7762cb1392d33c021cc8671b1deabe9791caf1a21094b096ac8f9da446ec2f17637",
    );
    expect(text(unpad(await open(metaBits, aad, envelope)))).toBe(plain);
  });

  test("the same plaintext never gives the same envelope twice", async () => {
    const { metaBits } = await openVaultKeys(MASTER_KEY);
    const first = await seal(metaBits, blobAad("a"), utf8("same"));
    const second = await seal(metaBits, blobAad("a"), utf8("same"));
    expect(hex(first)).not.toBe(hex(second));
  });

  test("a nonce of another length than 24 bytes is refused", async () => {
    const { metaBits } = await openVaultKeys(MASTER_KEY);
    for (const length of [0, 12, 23, 25]) {
      await expect(
        seal(metaBits, blobAad("a"), utf8("x"), seq(length, 0)),
      ).rejects.toBeInstanceOf(RangeError);
    }
  });

  test("an envelope with any altered byte is refused", async () => {
    const { contentBits } = await openVaultKeys(MASTER_KEY);
    const aad = blobAad("abc");
    const envelope = await seal(contentBits, aad, utf8("content"));
    await expect(
      open(contentBits, aad, flip(envelope, 0)),
    ).rejects.toBeInstanceOf(EnvelopeFormatError);
    for (let at = 1; at < envelope.length; at++) {
      await expect(
        open(contentBits, aad, flip(envelope, at)),
      ).rejects.toBeInstanceOf(EnvelopeError);
    }
  });

  test("an envelope opens only at its place, for its purpose and with its key", async () => {
    const { metaBits, contentBits } = await openVaultKeys(MASTER_KEY);
    const envelope = await seal(metaBits, metadataAad("a", "b"), utf8("x"));
    const refused: [Uint8Array, Uint8Array][] = [
      [metaBits, metadataAad("a", "c")],
      [metaBits, metadataAad("c", "b")],
      [metaBits, metadataAad("ab", "")],
      [metaBits, recordAad("a", "b")],
      [contentBits, metadataAad("a", "b")],
    ];
    for (const [key, aad] of refused) {
      await expect(open(key, aad, envelope)).rejects.toBeInstanceOf(
        EnvelopeError,
      );
    }
  });

  test("clear text and short data are not taken for an envelope", async () => {
    const { metaBits } = await openVaultKeys(MASTER_KEY);
    const aad = metadataAad("a", "b");
    const clear = [
      new Uint8Array(0),
      utf8(JSON.stringify({ v: 1, path: "a note that is long enough.md" })),
      concat(Uint8Array.of(1), new Uint8Array(39)),
    ];
    for (const bytes of clear) {
      await expect(open(metaBits, aad, bytes)).rejects.toBeInstanceOf(
        EnvelopeFormatError,
      );
    }
  });

  test("an empty plaintext makes the shortest envelope that opens", async () => {
    const { metaBits } = await openVaultKeys(MASTER_KEY);
    const envelope = await seal(metaBits, blobAad("a"), new Uint8Array(0));
    expect(envelope).toHaveLength(41);
    expect(await open(metaBits, blobAad("a"), envelope)).toHaveLength(0);
  });
});

describe("padding", () => {
  test("the padded length is the next multiple of 256", () => {
    for (const [length, padded] of [
      [0, 256],
      [41, 256],
      [255, 256],
      [256, 512],
      [1001, 1024],
    ] as const) {
      const plain = new Uint8Array(length).fill(7);
      expect(pad(plain)).toHaveLength(padded);
      expect(hex(unpad(pad(plain)))).toBe(hex(plain));
    }
  });

  test("a plaintext that ends like a padding comes back whole", () => {
    const plain = Uint8Array.of(1, 0x80, 0, 0);
    expect(hex(unpad(pad(plain)))).toBe(hex(plain));
  });

  test("a missing or malformed padding is refused", () => {
    for (const bad of [
      new Uint8Array(0),
      new Uint8Array(256),
      new Uint8Array(256).fill(1),
      // One block more than the padding needs.
      concat(pad(utf8("x")), new Uint8Array(256)),
      // A padding that does not end on a block.
      pad(utf8("x")).slice(0, 255),
      Uint8Array.of(0x80),
    ]) {
      expect(() => unpad(bad)).toThrow(EnvelopeError);
    }
  });
});

describe("wrapping the master key", () => {
  test("the slots of the fixed vectors open with their secrets", async () => {
    const byPhrase = await unlock(
      KEY_ID,
      [PASSPHRASE_SLOT],
      "  Correct\u00a0horse   battery \ufb01sh\u3000staple ",
    );
    expect(hex(byPhrase)).toBe(hex(MASTER_KEY));
    const byKey = await unlock(
      KEY_ID,
      [SEED_SLOT],
      SEED_TEXT.toLowerCase().replace(/0/g, "o").replace(/-/g, " "),
    );
    expect(hex(byKey)).toBe(hex(MASTER_KEY));
  });

  test("a new slot takes 60 bytes and a new nonce each time", async () => {
    const kdf: Kdf = { name: "hkdf-sha256", salt: seq(16, 0x40) };
    const first = await wrapMasterKey(MASTER_KEY, KEY_ID, kdf, SEED_TEXT);
    const second = await wrapMasterKey(MASTER_KEY, KEY_ID, kdf, SEED_TEXT);
    expect(first.wrapped).toHaveLength(60);
    expect(hex(first.wrapped)).not.toBe(hex(second.wrapped));
    expect(hex(await unlock(KEY_ID, [first], SEED_TEXT))).toBe(hex(MASTER_KEY));
  });

  test("a malformed generated key is refused when wrapping", async () => {
    const kdf: Kdf = { name: "hkdf-sha256", salt: seq(16, 0x40) };
    for (const secret of MALFORMED_KEYS) {
      await expect(
        wrapMasterKey(MASTER_KEY, KEY_ID, kdf, secret),
      ).rejects.toThrow();
    }
  });

  test("a slot that no secret could open is never made", async () => {
    const phrase = "two cats and seven dogs walk to the lake";
    const refused: [Uint8Array, Kdf, string][] = [
      [seq(31, 0), CHEAP, phrase],
      [new Uint8Array(0), CHEAP, phrase],
      [MASTER_KEY, { ...CHEAP, m: 19455 }, phrase],
      [MASTER_KEY, { ...CHEAP, salt: seq(8, 0) }, phrase],
      [MASTER_KEY, CHEAP, ""],
      [MASTER_KEY, CHEAP, " \u00a0 "],
    ];
    for (const [masterKey, kdf, secret] of refused) {
      await expect(
        wrapMasterKey(masterKey, KEY_ID, kdf, secret),
      ).rejects.toBeInstanceOf(RangeError);
    }
  });

  test("a new slot takes our own cost and a new salt", () => {
    expect(newKdf("argon2id")).toEqual({
      name: "argon2id",
      version: 19,
      m: 65536,
      t: 3,
      p: 1,
      salt: expect.any(Uint8Array) as Uint8Array,
    });
    expect(Object.keys(newKdf("hkdf-sha256")).sort()).toEqual(["name", "salt"]);
    for (const name of ["argon2id", "hkdf-sha256"] as const) {
      const salts = [newKdf(name).salt, newKdf(name).salt];
      expect(salts[0]).toHaveLength(16);
      expect(hex(salts[0]!)).not.toBe(hex(salts[1]!));
    }
  });

  test("a malformed generated key opens nothing", async () => {
    for (const secret of MALFORMED_KEYS) {
      await expect(unlock(KEY_ID, [SEED_SLOT], secret)).rejects.toBeInstanceOf(
        WrongSecretError,
      );
    }
  });

  test("a slot wrapped with an empty secret opens with no text", async () => {
    for (const secret of [...MALFORMED_KEYS, SEED_TEXT]) {
      await expect(
        unlock(KEY_ID, [EMPTY_SECRET_SLOT], secret),
      ).rejects.toBeInstanceOf(WrongSecretError);
    }
  });
});

describe("unlocking a keyring", () => {
  test("a wrong secret is told apart from a keyring of a newer version", async () => {
    await expect(
      unlock(KEY_ID, [KEY_SHAPED_PHRASE_SLOT], "another phrase altogether"),
    ).rejects.toBeInstanceOf(WrongSecretError);
    await expect(
      unlock(KEY_ID, [slotWith({ name: "scrypt" })], "any phrase at all"),
    ).rejects.toBeInstanceOf(UnsupportedKeyringError);
  });

  test("a phrase that reads as a generated key opens its passphrase slot", async () => {
    const opened = await unlock(
      KEY_ID,
      [SEED_SLOT, KEY_SHAPED_PHRASE_SLOT],
      "two cats and seven dogs walk to the lake",
    );
    expect(hex(opened)).toBe(hex(MASTER_KEY));
  });

  test("a generated key opens at once, whatever the order of the slots", async () => {
    // The passphrase slot is at full cost: trying it first would show.
    const seen: number[] = [];
    const opened = await unlock(
      KEY_ID,
      [PASSPHRASE_SLOT, SEED_SLOT],
      SEED_TEXT,
      { onProgress: (fraction) => seen.push(fraction) },
    );
    expect(hex(opened)).toBe(hex(MASTER_KEY));
    expect(seen.filter((fraction) => fraction > 0 && fraction < 1)).toEqual([]);
  });

  test("slots that cannot be used do not hide one that can", async () => {
    const opened = await unlock(
      KEY_ID,
      [
        slotWith({ name: "from-the-future" }),
        slotWith({ salt: seq(15, 0) }),
        EMPTY_SECRET_SLOT,
        KEY_SHAPED_PHRASE_SLOT,
      ],
      "two cats and seven dogs walk to the lake",
    );
    expect(hex(opened)).toBe(hex(MASTER_KEY));
  });

  test("a slot whose cost or shape is out of bounds is never derived", async () => {
    const refused: Slot[] = [
      slotWith({ version: 16 }),
      slotWith({ m: 8 }),
      slotWith({ m: 19455 }),
      slotWith({ m: 262145 }),
      slotWith({ m: 19456.5 }),
      slotWith({ m: Number.NaN }),
      slotWith({ m: "19456" }),
      slotWith({ t: 0 }),
      slotWith({ t: 11 }),
      slotWith({ p: 0 }),
      slotWith({ p: 5 }),
      // Each value is in its range, and the product is above the limit.
      slotWith({ m: 262144, t: 4 }),
      slotWith({ m: 78644, t: 10 }),
      slotWith({ salt: seq(15, 0) }),
      slotWith({ salt: seq(17, 0) }),
      { kdf: CHEAP, wrapped: KEY_SHAPED_PHRASE_SLOT.wrapped.slice(0, 59) },
      { kdf: CHEAP, wrapped: new Uint8Array(61) },
      {
        kdf: { name: "hkdf-sha256", salt: seq(8, 0) },
        wrapped: SEED_SLOT.wrapped,
      },
    ];
    for (const slot of refused) {
      await expect(
        unlock(KEY_ID, [slot], SEED_TEXT),
        JSON.stringify(slot.kdf),
      ).rejects.toBeInstanceOf(UnsupportedKeyringError);
    }
  });

  test("a slot at the very limits of the format can be used", () => {
    for (const kdf of [
      { m: 19456, t: 1, p: 1 },
      { m: 262144, t: 3, p: 4 },
      { m: 78643, t: 10, p: 1 },
    ]) {
      expect(isSlotUsable(slotWith(kdf)), JSON.stringify(kdf)).toBe(true);
    }
    expect(isSlotUsable(SEED_SLOT)).toBe(true);
    expect(isSlotUsable(slotWith({ name: "scrypt" }))).toBe(false);
  });

  test("a keyring without slots or with more than 8 slots is refused", async () => {
    await expect(unlock(KEY_ID, [], SEED_TEXT)).rejects.toBeInstanceOf(
      UnsupportedKeyringError,
    );
    const slots = Array.from({ length: 9 }, () => SEED_SLOT);
    await expect(unlock(KEY_ID, slots, SEED_TEXT)).rejects.toBeInstanceOf(
      UnsupportedKeyringError,
    );
    expect(hex(await unlock(KEY_ID, slots.slice(1), SEED_TEXT))).toBe(
      hex(MASTER_KEY),
    );
  });

  test("an altered parameter, salt, key or keyring identifier does not open", async () => {
    const secret = "two cats and seven dogs walk to the lake";
    const altered: [Uint8Array, Slot][] = [
      [KEY_ID, slotWith({ t: 2 })],
      [KEY_ID, slotWith({ salt: seq(16, 0x11) })],
      [
        KEY_ID,
        { kdf: CHEAP, wrapped: flip(KEY_SHAPED_PHRASE_SLOT.wrapped, 30) },
      ],
      [flip(KEY_ID, 0), KEY_SHAPED_PHRASE_SLOT],
    ];
    for (const [keyId, slot] of altered) {
      await expect(unlock(keyId, [slot], secret)).rejects.toBeInstanceOf(
        WrongSecretError,
      );
    }
  });

  test("a slot that holds the key of another vault is refused", async () => {
    const slot = await wrapMasterKey(
      seq(32, 0x99),
      KEY_ID,
      { name: "hkdf-sha256", salt: seq(16, 0x40) },
      SEED_TEXT,
    );
    await expect(unlock(KEY_ID, [slot], SEED_TEXT)).rejects.toThrow();
  });

  test("the progress grows from 0 to 1", async () => {
    const seen: number[] = [];
    await unlock(
      KEY_ID,
      [KEY_SHAPED_PHRASE_SLOT],
      "two cats and seven dogs walk to the lake",
      { onProgress: (fraction) => seen.push(fraction) },
    );
    expect(seen.length).toBeGreaterThan(1);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(seen[0]).toBeGreaterThanOrEqual(0);
    expect(seen[seen.length - 1]).toBe(1);
  });

  test("an aborted unlock stops without blaming the secret", async () => {
    const before = new AbortController();
    before.abort();
    const during = new AbortController();
    const seen: number[] = [];
    const attempts = [
      unlock(KEY_ID, [PASSPHRASE_SLOT], "a wrong phrase, for sure", {
        signal: before.signal,
      }),
      unlock(KEY_ID, [PASSPHRASE_SLOT], "a wrong phrase, for sure", {
        signal: during.signal,
        onProgress: (fraction) => {
          seen.push(fraction);
          during.abort();
        },
      }),
    ];
    for (const result of await Promise.allSettled(attempts)) {
      expect(result.status).toBe("rejected");
      const reason: unknown = (result as PromiseRejectedResult).reason;
      expect(reason).not.toBeInstanceOf(WrongSecretError);
      expect(reason).not.toBeInstanceOf(UnsupportedKeyringError);
    }
    // The derivation stops there, instead of running to its end for nothing.
    expect(Math.max(...seen)).toBeLessThan(0.5);
  });
});
