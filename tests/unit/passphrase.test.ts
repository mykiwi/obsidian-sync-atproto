import { describe, expect, test } from "vitest";
import { hex, unhex } from "../../src/core/crypto/bytes.js";
import {
  type Kdf,
  unlock,
  wrapMasterKey,
} from "../../src/core/crypto/keyring.js";
import { keyIdOf } from "../../src/core/crypto/keys.js";
import {
  newSeed,
  normalizePassphrase,
  passphraseProblem,
  seedToText,
  textToSeed,
} from "../../src/core/crypto/passphrase.js";
import { Random } from "../helpers/random.js";

/**
 * Phrases that a person may choose, and that no rule has a reason to refuse.
 */
const ORDINARY = [
  "understudy piano velvet moon",
  "two cats and seven dogs walk to the lake",
  "correct horse battery staple",
  "the dragon sleeps under the hills",
  "my dog ate 3 green apples",
  "it was a very very cold winter morning",
  "the couscous and the bonbon were good",
  "le chat dort sur la table verte",
  "une tasse de café à Montréal",
  "l’été dernier, “tout” allait bien",
  "первый снег выпал сегодня ночью",
];

/**
 * Words that hold short runs of the alphabet or of a keyboard row.
 */
const WORDS = [
  "understudy",
  "definite",
  "hijack",
  "canopy",
  "first",
  "stupor",
  "property",
  "weird",
  "polite",
  "fedora",
  "sponge",
  "trewavas",
  "garden",
  "lantern",
  "river",
  "velvet",
  "piano",
  "moon",
  "bakery",
  "thunder",
  "copper",
  "walnut",
  "seventeen",
  "umbrella",
  "coconut",
  "banana",
  "mississippi",
  "assassin",
  "royal",
  "animal",
];

/**
 * The generated key made of the bytes `30` to `43`.
 */
const SEED = unhex("303132333435363738393a3b3c3d3e3f40414243");

describe("normalising a passphrase", () => {
  test("spaces and compatibility characters take one form", () => {
    expect(
      normalizePassphrase(
        "  Correct\u00a0horse   battery \ufb01sh\u3000staple ",
      ),
    ).toBe("Correct horse battery fish staple");
    expect(normalizePassphrase("\uff21\tB\n C")).toBe("A B C");
  });

  test("typographic quotes and apostrophes become straight", () => {
    expect(normalizePassphrase("l’été ‘a’ “b” «c» „d”")).toBe(
      `l'été 'a' "b" "c" "d"`,
    );
  });

  test("two encodings of an accent are the same passphrase", () => {
    expect(normalizePassphrase("cafe\u0301")).toBe(
      normalizePassphrase("caf\u00e9"),
    );
  });

  test("normalising twice changes nothing more", () => {
    for (const phrase of ORDINARY) {
      const once = normalizePassphrase(phrase);
      expect(normalizePassphrase(once)).toBe(once);
    }
  });
});

describe("choosing a passphrase", () => {
  test("a phrase under 12 characters is too short, spaces around not counted", () => {
    for (const value of ["", "short", "blue piano!", "   blue piano!   "]) {
      expect(passphraseProblem(value), value).toBe("too-short");
    }
    expect(passphraseProblem("blue pianos!")).toBeNull();
  });

  test("the length counts characters, not code units", () => {
    expect(passphraseProblem("🐱🐶🦊🐻🐼🐨")).toBe("too-short");
  });

  test("fewer than 6 different characters are refused", () => {
    for (const value of ["aaaaaaaaaaaaaaaa", "121212121212", "abbaccabbacca"]) {
      expect(passphraseProblem(value), value).not.toBeNull();
    }
    // Five characters, in no order that another rule would notice.
    expect(passphraseProblem("ebdaedhbeahdab")).toBe("too-simple");
  });

  test("runs of keys, letters or digits are refused", () => {
    for (const value of [
      "qwertyuiopas",
      "azertyuiop12",
      "123456789012",
      "098765432109",
      "abcdefghijkl",
      "QWERTYUIOP123",
      "poiuytrewqlkj",
      "qsdfghjklmwxcvbn",
      "1q2w3e4r5t6y",
    ]) {
      expect(passphraseProblem(value), value).not.toBeNull();
    }
  });

  test("a repeated block is refused", () => {
    for (const value of [
      "abcabcabcabc",
      "correctcorrect",
      "velvet velvet velvet",
      "Piano7Piano7Piano7",
    ]) {
      expect(passphraseProblem(value), value).not.toBeNull();
    }
  });

  test("common words and names with digits are refused", () => {
    for (const value of [
      "motdepasse2027!",
      "Motdepasse2027!",
      "password123456",
      "Password2027!!",
      "sunshine 1987",
      "marie 14071989 paul",
      "football 2026!",
      "mot de passe 2027",
      "P@ssw0rd2027",
    ]) {
      expect(passphraseProblem(value), value).not.toBeNull();
    }
  });

  test("the refusal says which rule applies", () => {
    expect(passphraseProblem("aaaaaaaaaaaaaaaa")).toBe("too-simple");
    expect(passphraseProblem("qwertyuiopas")).toBe("sequence");
    expect(passphraseProblem("correctcorrect")).toBe("repeated");
    expect(passphraseProblem("motdepasse2027!")).toBe("common");
    expect(
      passphraseProblem("jane.example drinks tea", { handle: "jane.example" }),
    ).toBe("personal");
  });

  test("ordinary long phrases are accepted", () => {
    for (const phrase of ORDINARY) {
      expect(passphraseProblem(phrase), phrase).toBeNull();
    }
  });

  test("four words drawn at random are accepted", () => {
    const random = new Random(41);
    for (let i = 0; i < 500; i++) {
      const words = new Set<string>();
      while (words.size < 4) {
        words.add(random.pick(WORDS));
      }
      const phrase = [...words].join(" ");
      expect(passphraseProblem(phrase), phrase).toBeNull();
    }
  });

  test("a phrase that contains the handle or the vault name is refused", () => {
    const context = { handle: "marguerite.example.com", vaultName: "Kitchen" };
    for (const value of [
      "marguerite.example.com it is",
      "Marguerite loves green tea",
      "recipes of my kitchen garden",
    ]) {
      expect(passphraseProblem(value, context), value).toBe("personal");
      expect(passphraseProblem(value), value).toBeNull();
    }
  });

  test("a short handle or vault name does not refuse ordinary phrases", () => {
    // `al` is in `royal` and `animal`, `a` is everywhere.
    const contexts = [
      { handle: "al.test" },
      { handle: "a.test", vaultName: "a" },
      { handle: "", vaultName: "" },
      { vaultName: " " },
    ];
    for (const context of contexts) {
      for (const phrase of [...ORDINARY, "the royal animals walk along"]) {
        expect(passphraseProblem(phrase, context), phrase).toBeNull();
      }
    }
  });

  test("the provider part of a handle does not refuse a phrase", () => {
    expect(
      passphraseProblem("a very social evening in town", {
        handle: "marguerite.bsky.social",
      }),
    ).toBeNull();
  });

  test("an accepted phrase opens the vault, however it is typed again", async () => {
    const masterKey = Uint8Array.from({ length: 32 }, (_, i) => i);
    const keyId = await keyIdOf(masterKey);
    const kdf: Kdf = {
      name: "argon2id",
      version: 19,
      m: 19456,
      t: 1,
      p: 1,
      salt: new Uint8Array(16).fill(5),
    };
    for (const [chosen, typed] of [
      [
        "two cats and seven dogs walk to the lake",
        "two cats and seven dogs walk to the lake",
      ],
      ["understudy piano velvet moon", " understudy  piano velvet\u00a0moon "],
      ["une tasse de café à Montréal", "une tasse de cafe\u0301 à Montréal"],
      [
        "l’été dernier, “tout” allait bien",
        `l'été dernier, "tout" allait bien`,
      ],
    ] as const) {
      expect(passphraseProblem(chosen), chosen).toBeNull();
      const slot = await wrapMasterKey(masterKey, keyId, kdf, chosen);
      expect(hex(await unlock(keyId, [slot], typed)), typed).toBe(
        hex(masterKey),
      );
    }
  });
});

describe("generated key", () => {
  test("the text is that of the fixed vector", () => {
    expect(seedToText(SEED)).toBe("60RK-4CSM-6MV3-EE1S-78XK-RF9Y-7X04-2GJ3");
  });

  test("a key is read whatever the case, the separators and the look-alikes", () => {
    for (const typed of [
      "60RK-4CSM-6MV3-EE1S-78XK-RF9Y-7X04-2GJ3",
      "60rk4csm6mv3ee1s78xkrf9y7x042gj3",
      " 6ork 4csm 6mv3 eeis 78xk rf9y 7xo4 2gj3 ",
      "6Ork-4csm-6mv3-eels-78xk-rf9y-7xO4-2gj3",
    ]) {
      const seed = textToSeed(typed);
      expect(seed && hex(seed), typed).toBe(hex(SEED));
    }
  });

  test("a text with a wrong length or letter is not a key", () => {
    for (const typed of [
      "",
      "not a seed",
      "60RK-4CSM-6MV3-EE1S-78XK-RF9Y-7X04-2GJ",
      "60RK-4CSM-6MV3-EE1S-78XK-RF9Y-7X04-2GJ33",
      "60RK-4CSM-6MV3-EE1S-78XK-RF9Y-7X04-2GJU",
      "60RK-4CSM-6MV3-EE1S-78XK-RF9Y-7X04-2GJ!",
    ]) {
      expect(textToSeed(typed), typed).toBeNull();
    }
  });

  test("every key survives its text", () => {
    const random = new Random(42);
    const seeds = [
      new Uint8Array(20),
      new Uint8Array(20).fill(0xff),
      ...Array.from({ length: 200 }, () => random.bytes(20)),
    ];
    for (const seed of seeds) {
      const shown = seedToText(seed);
      expect(shown).toMatch(
        /^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/,
      );
      const read = textToSeed(shown);
      expect(read && hex(read)).toBe(hex(seed));
    }
  });

  test("a new key is 20 bytes and never the same", () => {
    const first = newSeed();
    expect(first).toHaveLength(20);
    expect(hex(newSeed())).not.toBe(hex(first));
  });
});
