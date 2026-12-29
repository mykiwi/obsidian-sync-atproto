import { describe, expect, test } from "vitest";
import { concat, hex, unhex, utf8 } from "../../src/core/crypto/bytes.js";
import {
  blobAad,
  metadataAad,
  open,
  pad,
  recordAad,
  seal,
} from "../../src/core/crypto/envelope.js";
import type { Slot } from "../../src/core/crypto/keyring.js";
import { openVaultKeys } from "../../src/core/crypto/keys.js";
import {
  type Change,
  type CommitBody,
  CommitError,
  commitKey,
  type CommitReading,
  commitTime,
  contentHash,
  MAX_BODY,
  MAX_CHANGES,
  nextCommitTime,
  type ReadBody,
  readCommit,
  sealCommit,
} from "../../src/core/format/commit.js";
import {
  generationMarker,
  type KeyringRecord,
  openKeyring,
  sealKeyring,
  slotsHashOf,
} from "../../src/core/format/keyring.js";
import {
  newPackId,
  openPack,
  PACK_TARGET,
  PackError,
  sealPack,
} from "../../src/core/format/pack.js";
import { pathProblem } from "../../src/core/format/paths.js";
import { Random } from "../helpers/random.js";

/**
 * The keys of the master key `00` to `1f`, used by every fixed vector.
 */
const KEYS = await openVaultKeys(Uint8Array.from({ length: 32 }, (_, i) => i));

/**
 * The time of the commits of these tests, 2026-12-27 14:32 UTC.
 */
const AT = 1798381920000;

/**
 * The key of the commit under test.
 */
const KEY = "01a2b7ea5f00c0c1c2c3c4c5c6c7";

/**
 * The key of a commit made one second before.
 */
const PARENT = "01a2b7ea5b18d0d1d2d3d4d5d6d7";

/**
 * The identifiers of two files.
 */
const [FILE, OTHER] = [
  "e0e1e2e3e4e5e6e7e8e9eaebecedeeef",
  "f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff",
] as const;

/**
 * The identifiers of two packs.
 */
const [PACK, PACK_2] = [
  "a0a1a2a3a4a5a6a7a8a9aaabacadaeaf",
  "b0b1b2b3b4b5b6b7b8b9babbbcbdbebf",
] as const;

/**
 * The digest of an empty file.
 */
const EMPTY_HASH =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/**
 * The digest of some content, any valid one.
 */
const HASH = "a501f62c4c685d9eabc90285c71ec473b65dbe92f58b6661348638af403fe6d6";

/**
 * The clear content of the fixed packs that are not compressed.
 */
const RAW_CONTENT = utf8("Hello, vault!\n");

/**
 * The clear content of the fixed packs that are compressed.
 */
const TEXT_CONTENT = utf8("- [ ] water the plants\n".repeat(8));

/**
 * The body of the fixed commit.
 */
const VECTOR_BODY: CommitBody = {
  v: 1,
  device: { id: "0123456789abcdef", name: "Laptop" },
  at: AT,
  blobPacks: { [PACK_2]: 0 },
  changes: [
    {
      file: FILE,
      parents: [PARENT],
      path: "Projets/Idées.md",
      hash: HASH,
      size: 198,
      mtime: AT - 5000,
      chunks: [
        [PACK, 0, 14],
        [PACK_2, 0, 184],
      ],
      origin: "edit",
    },
    { file: OTHER, parents: [PARENT], path: "Old.md", deleted: true },
  ],
};

/**
 * The fixed commit, sealed.
 */
const VECTOR_COMMIT = unhex(
  "01707172737475767778797a7b7c7d7e7f8081828384858687478ebaf869abdf13b907262184151ef99f2e6aed78aabe0122a5152f5a49080b60677f3266ef785774703d920e4866a8be3c4560080f0cadd1b60bc396060ea875d3aca0d9c5b52ce97689da8177428e511b0734dd3639b320c43222461bfc14827f525e38c409d3f794a26ad70b29d2ef0ecbd1b4e5114d7995c6325316c44058a0e92040c9241ff10e6a14f0aa93f037ac2e8213e5cf2757cdbed45512b2ca0767828f68439c9c72002cc4b3d05c4e311b278e3e1a70346cee9e0fe65bec35014dca65adeb7cf1c13092bb7412448baa3e6a6ad9af87ab273fb5722ac8a59e61a27c163c21fa75024aed4c7f972eb87a03fe2807a140c5e9ae9be0fbe238803c054832976d6638e80c7dd939369b41c64f459ac7ba831caf60bf5e2a4970f4fb65dc83c60017c12dc9adb96e80718a3dfeace63e4098d115a50fed69d43e02de40a53a2176996582f675d7de664176e4d19660967c71528d37075f1479fbdd849d2c1d15df87819de6148da0a3e18d1d17eb0b9495e3d4b95f02df9fc101e2cff0395068ed6aeebedd05e017bec8ddf26970135635829d83b4557bde73eb023ff30a4f8ae44fd52a05308a3dbbc965e1e4dacad905feed5c9145c17535c3d4fa129d925d7107355140b42ee6bdb71b962c400b77ce9cc662bf92c4fff1199421ac30c20c9c7dff74f6800a6c080a7f3d916a62e3993aaea8648a377e453e76a333c83c73646f7fbd4de40ff41ff679230c81d70ace27c8d8d26b5b8c5a801583a1e476d1b3cc7d54db39afb8f4db7fb5f36e70cb987ad6d69dff2b30ce73d1b974b2fe02f27ce659ce32a10fa5acaf80b1761aae7d39c4db19428dfe818350d92aef2b759ec4db87553ea52b33137bb19d1491d4a870a1c8467c17f8c4624f7ea7f343d41288bb93faf8e723fce5fa8031b642d9b6353ab18d317c9ba915d5ad05593a0816045c1f80f72b4f7d620e95534b48d404ae97fe5b0b6783260bc4a9686ccc9de1150edaf9d3b9073734825cc8e3d5e9db49722eba7054ea17ab921e5b09db91a21d9a8d54ec5dc9dbce5eccd7f376f5ea285ee5f1966a39fefb4f3d2507c2983592163d8b3cac89e0bad4",
);

/**
 * The slots of the fixed keyring: a passphrase, then a generated key.
 */
const VECTOR_SLOTS: Slot[] = [
  {
    kdf: {
      name: "argon2id",
      version: 19,
      m: 65536,
      t: 3,
      p: 1,
      salt: unhex("101112131415161718191a1b1c1d1e1f"),
    },
    wrapped: unhex(
      "202122232425262728292a2b72bcebfe8a4c3b6bdc9081911fb49ae3c1b227c6ed6fd135b5cecccf3b1a1dd394a7547d1e064cfff5c383fc6a89ad55",
    ),
  },
  {
    kdf: {
      name: "hkdf-sha256",
      salt: unhex("404142434445464748494a4b4c4d4e4f"),
    },
    wrapped: unhex(
      "505152535455565758595a5b2eaca2e9daf0866664c614081112175fd34b694dd8bff638dcebb30d41e6082019a3e6f1990426ad938aaf871d119e09",
    ),
  },
];

/**
 * The hash of the fixed slots.
 */
const VECTOR_SLOTS_HASH =
  "f5a5a8f71ca6a1a2a0f2d2ba15a6a677db3f1c6cac283e640a45ec55f4f4d66a";

/**
 * The information of the fixed keyring, sealed.
 */
const VECTOR_INFO = unhex(
  "0188898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f3dad2ef13337a508e2423cb4cb81ec237fcde5baae92863003257e18dcf949406b9c1f4a456c081dd4c901d5482e49197e4c2b67c205e17f9bced967338e5b05415c88a25627d59bf8383815e307eff2bd5f4618a5d7f9518326906d15ed0a205250cdedaf264dd4659c3c4560e1f34f3733144b4b4845eeb5c917ec1550d80ffdf867400acd7498f7432a762320350621f8bb34278c4c1bd44fd4186ee0f348dadbc51bd706c32576fe973e4d707a4ea34eca1638f7ea0641730e18ba1d648eb4d38e3ab8855d2683db4bf5163cade2fcf9c6b51bd78411cc7151925ada6b5ebed16a5a5210a95a32d96e5df0cec8038ff9c02221df5b118c17c74f1510f4c63257882fa2bff4b3dfbb059ba8da65ea",
);

/**
 * Create a change that writes a small note.
 *
 * @param fields The fields to add, replace, or drop when `undefined`.
 * @returns The change.
 */
function live(fields: Record<string, unknown> = {}): Change {
  return {
    file: FILE,
    parents: [PARENT],
    path: "Notes/Idea.md",
    hash: HASH,
    size: 14,
    chunks: [[PACK, 0, 14]],
    ...fields,
  };
}

/**
 * The fields of a content, to take them away from a change.
 */
const NO_CONTENT = { hash: undefined, size: undefined, chunks: undefined };

/**
 * Create a commit body.
 *
 * @param changes The changes of the commit.
 * @param fields The fields to add or replace.
 * @returns The body, which may be invalid on purpose.
 */
function bodyWith(
  changes: unknown[],
  fields: Record<string, unknown> = {},
): CommitBody {
  return {
    v: 1,
    device: { id: "0123456789abcdef", name: "Laptop" },
    at: AT,
    changes: changes as Change[],
    ...fields,
  };
}

/**
 * Seal bytes as a commit record, without any check.
 *
 * @param plain The bytes to seal, before padding.
 * @param key The key of the record.
 * @returns The envelope.
 */
async function forge(plain: Uint8Array, key = KEY): Promise<Uint8Array> {
  return seal(
    KEYS.metaBits,
    metadataAad("software.mk.obsidian.commit", key),
    pad(plain),
  );
}

/**
 * Read a body that another, possibly faulty, writer sealed.
 *
 * @param body The value to seal as JSON.
 * @returns The reading.
 */
async function readForged(body: unknown): Promise<CommitReading> {
  return readCommit(
    KEYS.metaBits,
    KEY,
    await forge(utf8(JSON.stringify(body))),
  );
}

/**
 * Get the body of a commit that must be readable.
 *
 * @param reading The result of a reading.
 * @returns The body, with its refused changes.
 *
 * @throws {Error} When the commit was not read.
 */
function bodyOf(reading: CommitReading): ReadBody {
  if (reading.kind !== "commit") {
    throw new Error(`The commit was not read: ${JSON.stringify(reading)}`);
  }
  return reading.body;
}

/**
 * Get the list of reasons why a body breaks what every reader relies on.
 *
 * @param body The body that was read.
 * @returns The broken rules, empty for a sound body.
 */
function flaws(body: ReadBody): string[] {
  const found: string[] = [];
  const check = (rule: string, ok: boolean): void => {
    if (!ok) {
      found.push(rule);
    }
  };
  const isId = (value: unknown): boolean =>
    typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
  const isCount = (value: unknown): boolean =>
    Number.isSafeInteger(value) && (value as number) >= 0;
  check("v", body.v === 1);
  check("at", body.at === AT);
  check("device id", typeof body.device?.id === "string");
  check("device name", typeof body.device?.name === "string");
  check(
    "blobPacks",
    body.blobPacks === undefined ||
      Object.entries(body.blobPacks).every(
        ([id, at]) => isId(id) && isCount(at),
      ),
  );
  const applicable = new Set<string>();
  for (const change of body.changes) {
    check("file", isId(change.file));
    check("path type", typeof change.path === "string");
    check(
      "parents type",
      Array.isArray(change.parents) &&
        change.parents.every((parent) => typeof parent === "string"),
    );
    if (change.refused !== undefined) {
      check(
        "refused",
        typeof change.refused === "string" && change.refused !== "",
      );
      continue;
    }
    check("one change by file", !applicable.has(change.file));
    applicable.add(change.file);
    check("path", pathProblem(change.path) === null);
    check(
      "parents",
      change.parents.every((p) => /^[0-9a-f]{28}$/.test(p) && p < KEY),
    );
    const { hash, size, chunks, conflicts, counterpart, mtime, origin } =
      change;
    if (change.deleted === true) {
      check(
        "deleted content",
        hash === undefined && size === undefined && chunks === undefined,
      );
    } else {
      check("deleted", change.deleted === undefined);
      check("hash", typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash));
      check("size", isCount(size));
      check(
        "chunks",
        Array.isArray(chunks) &&
          chunks.every(
            ([id, offset, length]) =>
              isId(id) && isCount(offset) && isCount(length),
          ) &&
          chunks.reduce((sum, chunk) => sum + chunk[2], 0) === size,
      );
    }
    check("mtime", mtime === undefined || Number.isFinite(mtime));
    check("counterpart", counterpart === undefined || isId(counterpart));
    check(
      "conflicts",
      conflicts === undefined ||
        (Array.isArray(conflicts) &&
          conflicts.every(
            ({ loser, copy }) => /^[0-9a-f]{28}$/.test(loser) && isId(copy),
          )),
    );
    check(
      "origin",
      origin === undefined ||
        [
          "edit",
          "merge",
          "restore",
          "conflict-copy",
          "collision",
          "dedupe",
        ].includes(origin),
    );
  }
  return found;
}

describe("commit keys", () => {
  test("a key is the time then the random bytes, in hex", () => {
    expect(commitKey(AT, unhex("c0c1c2c3c4c5c6c7"))).toBe(KEY);
    expect(commitKey(0x1234, new Uint8Array(8))).toBe(
      "0000000012340000000000000000",
    );
    expect(commitTime(KEY)).toBe(AT);
  });

  test("a time that does not fit in a key is refused", () => {
    expect(commitTime(commitKey(2 ** 48 - 1))).toBe(2 ** 48 - 1);
    for (const at of [2 ** 48, -1, 1.5, Number.NaN]) {
      expect(() => commitKey(at), String(at)).toThrow(CommitError);
    }
    for (const key of ["", "self", `${KEY}0`, KEY.toUpperCase()]) {
      expect(() => commitTime(key), key).toThrow(CommitError);
    }
  });

  test("two keys of the same time differ", () => {
    expect(commitKey(AT)).toMatch(/^01a2b7ea5f00[0-9a-f]{16}$/);
    expect(commitKey(AT)).not.toBe(commitKey(AT));
  });

  test("keys sort by time as text", () => {
    const low = new Uint8Array(8);
    const high = new Uint8Array(8).fill(0xff);
    expect(commitKey(0xfff, high) < commitKey(0x1000, low)).toBe(true);
    expect(commitKey(AT - 1, high) < commitKey(AT, low)).toBe(true);
  });

  test("the next time is after the clock, every parent and the last commit", () => {
    expect(nextCommitTime(AT, [], 0)).toBe(AT);
    expect(nextCommitTime(AT, [PARENT], AT - 5)).toBe(AT);
    expect(nextCommitTime(AT - 9000, [PARENT, KEY], 0)).toBe(AT + 1);
    expect(nextCommitTime(AT - 9000, [KEY, PARENT], 0)).toBe(AT + 1);
    expect(nextCommitTime(AT, [], AT)).toBe(AT + 1);
    expect(nextCommitTime(AT, [KEY], AT + 50)).toBe(AT + 51);
  });
});

describe("reading a commit", () => {
  test("the fixed vector gives its body", async () => {
    const reading = await readCommit(KEYS.metaBits, KEY, VECTOR_COMMIT);
    expect(bodyOf(reading)).toEqual(VECTOR_BODY);
  });

  test("an envelope that does not authenticate is unreadable", async () => {
    const altered = new Uint8Array(VECTOR_COMMIT);
    altered[200] = (altered[200] ?? 0) ^ 1;
    const readings = [
      readCommit(KEYS.metaBits, KEY, altered),
      readCommit(KEYS.contentBits, KEY, VECTOR_COMMIT),
      // The same time, so that only the place differs.
      readCommit(KEYS.metaBits, `${KEY.slice(0, -1)}8`, VECTOR_COMMIT),
      readCommit(KEYS.metaBits, "self", VECTOR_COMMIT),
      // A server may answer with a key that the protocol forbids.
      readCommit(KEYS.metaBits, "a".repeat(70_000), VECTOR_COMMIT),
      readCommit(KEYS.metaBits, KEY, new Uint8Array(0)),
      readCommit(KEYS.metaBits, KEY, new Uint8Array(500).fill(1)),
      readCommit(KEYS.metaBits, KEY, VECTOR_COMMIT.slice(0, 300)),
    ];
    for (const reading of await Promise.all(readings)) {
      expect(reading.kind).toBe("unreadable");
    }
  });

  test("a commit in clear text is unreadable", async () => {
    const reading = await readCommit(
      KEYS.metaBits,
      KEY,
      utf8(JSON.stringify(VECTOR_BODY)),
    );
    expect(reading.kind).toBe("unreadable");
  });

  test("an authenticated text that is not a commit is unreadable", async () => {
    for (const plain of [
      "",
      "not json",
      '{"v":1',
      "null",
      "42",
      '"text"',
      "[]",
      "{}",
      '{"v":1}',
    ]) {
      const reading = await readCommit(
        KEYS.metaBits,
        KEY,
        await forge(utf8(plain)),
      );
      expect(reading.kind, plain).toBe("unreadable");
    }
    const notUtf8 = await forge(Uint8Array.of(0x7b, 0xff, 0x7d));
    expect((await readCommit(KEYS.metaBits, KEY, notUtf8)).kind).toBe(
      "unreadable",
    );
  });

  test("a body without a valid padding is unreadable", async () => {
    const sealed = await seal(
      KEYS.metaBits,
      metadataAad("software.mk.obsidian.commit", KEY),
      new Uint8Array(256).fill(0x20),
    );
    expect((await readCommit(KEYS.metaBits, KEY, sealed)).kind).toBe(
      "unreadable",
    );
  });

  test("a time that differs from the one of the key is unreadable", async () => {
    for (const at of [AT + 1, AT - 1, 0, -1, String(AT), null, undefined]) {
      const reading = await readForged(bodyWith([live()], { at }));
      expect(reading.kind, String(at)).toBe("unreadable");
    }
  });

  test("a version that is not a number of version is unreadable", async () => {
    for (const v of [0, -1, "1", "2", null, undefined, true]) {
      const reading = await readForged(bodyWith([live()], { v }));
      expect(reading.kind, String(v)).toBe("unreadable");
    }
  });

  test("a newer version is announced, whatever the rest holds", async () => {
    for (const body of [
      { v: 2 },
      bodyWith([live()], { v: 2 }),
      { v: 2, at: "tomorrow", changes: { all: "different" } },
      { v: 2, changes: Array.from({ length: 501 }, () => null) },
    ]) {
      expect(await readForged(body)).toEqual({ kind: "newer", version: 2 });
    }
    expect(await readForged({ v: 17 })).toEqual({ kind: "newer", version: 17 });
  });

  test("changes that are not a list of at most 500 are unreadable", async () => {
    const tooMany = Array.from({ length: 501 }, (_, i) => ({
      file: i.toString(16).padStart(32, "0"),
      parents: [],
      path: `${i}.md`,
      deleted: true,
    }));
    for (const changes of [undefined, null, {}, "none", tooMany]) {
      const reading = await readForged({
        ...bodyWith([]),
        changes,
      });
      expect(reading.kind).toBe("unreadable");
    }
  });

  test("a change without a valid file identifier is dropped alone", async () => {
    for (const file of [
      undefined,
      null,
      42,
      "",
      "e0",
      FILE.toUpperCase(),
      `${FILE}00`,
      `${FILE}\n`,
    ]) {
      const body = bodyOf(
        await readForged(bodyWith([live({ file }), live({ file: OTHER })])),
      );
      expect(body.changes, String(file)).toEqual([live({ file: OTHER })]);
    }
  });

  test("a change that is not an object is dropped alone", async () => {
    const body = bodyOf(
      await readForged(bodyWith([null, "x", 3, [], live({ file: OTHER })])),
    );
    expect(body.changes).toEqual([live({ file: OTHER })]);
  });

  test.each<[string, Record<string, unknown>]>([
    ["a path that climbs", { path: "../out.md" }],
    ["an absolute path", { path: "/etc/passwd" }],
    ["a path with a backslash", { path: "a\\b.md" }],
    ["an empty path", { path: "" }],
    ["a path that is not composed", { path: "Ide\u0301e.md" }],
    ["no path", { path: undefined }],
    ["a path that is not text", { path: 7 }],
    ["no parents", { parents: undefined }],
    ["parents that are not a list", { parents: PARENT }],
    ["a parent that is not text", { parents: [PARENT, 5] }],
    ["a parent that is not a commit key", { parents: ["01a2"] }],
    ["a parent of another repository", { parents: [`did:web:x/${PARENT}`] }],
    ["a parent in upper case", { parents: [PARENT.toUpperCase()] }],
    ["itself as a parent", { parents: [KEY] }],
    ["a parent made later", { parents: ["01a2b7ea5f01" + "0".repeat(16)] }],
    ["no hash", { hash: undefined }],
    ["a hash that is not sha-256", { hash: "00" }],
    ["a hash in upper case", { hash: HASH.toUpperCase() }],
    ["no size", { size: undefined }],
    ["a size that is not a number", { size: "14" }],
    ["no chunks", { chunks: undefined }],
    ["chunks shorter than the size", { size: 15 }],
    ["chunks longer than the size", { size: 13 }],
    ["an unknown shape of chunk", { chunks: [{ pack: PACK, length: 14 }] }],
    ["a chunk without a length", { chunks: [[PACK, 0]] }],
    ["a chunk with a fourth value", { chunks: [[PACK, 0, 14, 1]] }],
    ["a chunk in no pack", { chunks: [["pack", 0, 14]] }],
    ["a chunk at a negative offset", { chunks: [[PACK, -1, 14]] }],
    ["a chunk at half a byte", { chunks: [[PACK, 0.5, 14]] }],
    [
      "a chunk of negative length",
      {
        chunks: [
          [PACK, 0, 20],
          [PACK, 0, -6],
        ],
      },
    ],
    ["a size that hides nothing", { size: 0, chunks: [] }],
    ["a part before it that is not a commit key", { after: "01a2" }],
    ["a part before it that is not text", { after: null }],
    ["itself as the part before it", { after: KEY }],
    ["chunks longer than the size after a part", { after: PARENT, size: 13 }],
    [
      "both a deletion and a part",
      { ...NO_CONTENT, deleted: true, after: PARENT },
    ],
    ["both a deletion and a content", { deleted: true }],
    [
      "a deletion with an empty list of chunks",
      { deleted: true, hash: undefined, size: undefined },
    ],
  ])("a change with %s is kept as refused, alone", async (_, fields) => {
    const good = live({ file: OTHER, path: "Good.md" });
    const body = bodyOf(await readForged(bodyWith([live(fields), good])));
    expect(flaws(body)).toEqual([]);
    expect(body.changes).toHaveLength(2);
    expect(body.changes[0]?.file).toBe(FILE);
    expect(body.changes[0]?.refused).toEqual(expect.any(String));
    expect(body.changes[1]).toEqual(good);
  });

  test("a refused change keeps its valid parents and path", async () => {
    const [change] = bodyOf(
      await readForged(bodyWith([live({ hash: undefined })])),
    ).changes;
    expect(change?.parents).toEqual([PARENT]);
    expect(change?.path).toBe("Notes/Idea.md");
  });

  test("two changes for one file are both refused", async () => {
    const good = live({ file: OTHER, path: "Good.md" });
    const { changes } = bodyOf(
      await readForged(bodyWith([live(), good, live({ path: "Else.md" })])),
    );
    const twice = changes.filter((change) => change.file === FILE);
    expect(twice.length).toBeGreaterThan(0);
    for (const change of twice) {
      expect(change.refused).toEqual(expect.any(String));
    }
    expect(changes.filter((change) => change.file === OTHER)).toEqual([good]);
  });

  test("a hidden path is not refused, since only this disk avoids it", async () => {
    const change = live({ path: ".trash/Old.md" });
    expect(bodyOf(await readForged(bodyWith([change]))).changes).toEqual([
      change,
    ]);
  });

  test("an unknown origin counts as none", async () => {
    for (const origin of ["teleport", "", 5, null, "toString"]) {
      const [change] = bodyOf(
        await readForged(bodyWith([live({ origin })])),
      ).changes;
      expect(change).toEqual(live());
    }
  });

  test("unknown fields change nothing", async () => {
    const body = bodyOf(
      await readForged({
        ...bodyWith([live({ colour: "red", refused: undefined })]),
        mood: { good: true },
      }),
    );
    expect(body).toMatchObject(bodyWith([live()]));
    expect(body.changes[0]?.refused).toBeUndefined();
  });

  test("a writer cannot mark its own change as refused", async () => {
    const [change] = bodyOf(
      await readForged(bodyWith([live({ refused: "nope" })])),
    ).changes;
    expect(change).toEqual(live());
  });

  test("malformed conflicts and counterpart are dropped, not refused", async () => {
    for (const fields of [
      { conflicts: "many" },
      { conflicts: {} },
      { conflicts: [{ loser: PARENT }] },
      { conflicts: [{ loser: "x", copy: OTHER }] },
      { conflicts: [null] },
      { counterpart: "x" },
      { counterpart: 12 },
      { counterpart: OTHER.toUpperCase() },
    ]) {
      const [change] = bodyOf(
        await readForged(bodyWith([live({ ...fields, origin: "merge" })])),
      ).changes;
      expect(change?.refused, JSON.stringify(fields)).toBeUndefined();
      expect(change?.conflicts ?? []).toEqual([]);
      expect(change?.counterpart).toBeUndefined();
    }
  });

  test("a date that is not a finite number is dropped, not refused", async () => {
    const json = JSON.stringify(bodyWith([live({ mtime: 7 })]));
    for (const mtime of ["1e999", "-1e999", '"7"', "null", "{}"]) {
      const plain = utf8(json.replace('"mtime":7', `"mtime":${mtime}`));
      const reading = await readCommit(KEYS.metaBits, KEY, await forge(plain));
      expect(bodyOf(reading).changes, mtime).toEqual([live()]);
    }
  });

  test("an empty file and a deletion are read as they are", async () => {
    const changes = [
      live({ hash: EMPTY_HASH, size: 0, chunks: [] }),
      { file: OTHER, parents: [PARENT], path: "Old.md", deleted: true },
    ];
    expect(bodyOf(await readForged(bodyWith(changes))).changes).toEqual(
      changes,
    );
  });

  test("a part is read as it is, in a commit without any change", async () => {
    for (const part of [
      { hash: HASH, chunks: [[PACK, 0, 14]] },
      {
        hash: HASH,
        chunks: [
          [PACK, 0, 14],
          [PACK_2, 3, 5],
        ],
        after: PARENT,
      },
    ]) {
      const body = bodyWith([], { part });
      expect(bodyOf(await readForged(body))).toEqual(body);
      const sealed = await sealCommit(KEYS.metaBits, KEY, body);
      expect(bodyOf(await readCommit(KEYS.metaBits, KEY, sealed))).toEqual(
        body,
      );
    }
  });

  test.each<[string, unknown]>([
    ["that is not an object", [HASH]],
    ["that is nothing", null],
    ["without a hash", { chunks: [[PACK, 0, 14]] }],
    ["with a hash in upper case", { hash: "AB".repeat(32), chunks: [] }],
    ["without chunks", { hash: HASH }],
    ["with an empty list of chunks", { hash: HASH, chunks: [] }],
    ["with a chunk in no pack", { hash: HASH, chunks: [["pack", 0, 14]] }],
    ["with an empty chunk", { hash: HASH, chunks: [[PACK, 0, 0]] }],
    [
      "after something that is not a commit",
      { hash: HASH, chunks: [[PACK, 0, 14]], after: "01a2" },
    ],
    ["after itself", { hash: HASH, chunks: [[PACK, 0, 14]], after: KEY }],
    [
      "after a later commit",
      {
        hash: HASH,
        chunks: [[PACK, 0, 14]],
        after: "01a2b7ea5f01" + "0".repeat(16),
      },
    ],
  ])("a part %s is left out, and never sealed", async (_, part) => {
    const body = bodyWith([live()], { part });
    expect(bodyOf(await readForged(body))).toEqual(bodyWith([live()]));
    await expect(sealCommit(KEYS.metaBits, KEY, body)).rejects.toBeInstanceOf(
      CommitError,
    );
  });

  test("a version can start with a part, and end with chunks or with none", async () => {
    const changes = [
      live({ after: PARENT, size: 1000 }),
      live({ file: OTHER, path: "B.mkv", after: PARENT, chunks: [] }),
    ];
    const body = bodyWith(changes);
    expect(bodyOf(await readForged(body))).toEqual(body);
    const sealed = await sealCommit(KEYS.metaBits, KEY, body);
    expect(bodyOf(await readCommit(KEYS.metaBits, KEY, sealed))).toEqual(body);
  });

  test("no body makes the reader reject or return an unsound value", async () => {
    const random = new Random(7);
    const junk = (): unknown =>
      random.pick<unknown>([
        null,
        true,
        0,
        -1,
        1.5,
        1e300,
        "",
        "x",
        KEY,
        PARENT,
        FILE,
        HASH,
        [],
        {},
        [null],
        [[]],
        [[PACK, 0, 14]],
        [{ loser: PARENT, copy: OTHER }],
        { [PACK]: 0 },
        { [PACK]: "0", x: 1 },
        { id: "a" },
        { length: 1 },
      ]);
    const changeFields = [
      "file",
      "parents",
      "path",
      "deleted",
      "hash",
      "size",
      "mtime",
      "chunks",
      "origin",
      "conflicts",
      "counterpart",
    ];
    let read = 0;
    for (let i = 0; i < 3000; i++) {
      const change: Record<string, unknown> = { ...live() };
      const body: Record<string, unknown> = {
        ...bodyWith([live({ file: OTHER, path: "Good.md" }), change]),
      };
      for (let n = random.int(4); n > 0; n--) {
        change[random.pick(changeFields)] = junk();
      }
      if (random.chance(0.3)) {
        body[random.pick(["device", "blobPacks", "changes", "at", "extra"])] =
          junk();
      }
      const reading = await readForged(body);
      if (reading.kind === "commit") {
        read++;
        expect(flaws(reading.body), JSON.stringify(body)).toEqual([]);
      } else {
        expect(reading.kind).toBe("unreadable");
      }
    }
    // A reader that refuses everything would satisfy the loop.
    expect(read).toBeGreaterThan(2000);
  });
});

describe("sealing a commit", () => {
  test("the record opens as the padded json of the body", async () => {
    const sealed = await sealCommit(KEYS.metaBits, KEY, VECTOR_BODY);
    expect(sealed).toHaveLength(VECTOR_COMMIT.length);
    const plain = await open(
      KEYS.metaBits,
      metadataAad("software.mk.obsidian.commit", KEY),
      sealed,
    );
    expect(plain.length % 256).toBe(0);
    const json = new TextDecoder().decode(plain).replace(/\u{fffd}\0*$/u, "");
    expect(JSON.parse(json)).toEqual(VECTOR_BODY);
  });

  test.each<[string, CommitBody]>([
    [
      "a time that is not the one of its key",
      bodyWith([live()], { at: AT + 1 }),
    ],
    ["another version", bodyWith([live()], { v: 2 })],
    ["a malformed file identifier", bodyWith([live({ file: "f1" })])],
    ["a forbidden path", bodyWith([live({ path: "a/../b.md" })])],
    ["a parent that is not older", bodyWith([live({ parents: [KEY] })])],
    ["no hash", bodyWith([live({ hash: undefined })])],
    ["chunks that do not make the size", bodyWith([live({ size: 15 })])],
    ["a deletion that has a content", bodyWith([live({ deleted: true })])],
    [
      "an empty file with the hash of another content",
      bodyWith([live({ size: 0, chunks: [] })]),
    ],
    ["two changes for one file", bodyWith([live(), live({ path: "B.md" })])],
    [
      "one bad change among good ones",
      bodyWith([live(), live({ file: OTHER, path: "" })]),
    ],
    // The reader drops these fields: accepting them would lose data silently.
    ["an unknown origin", bodyWith([live({ origin: "teleport" })])],
    ["a malformed counterpart", bodyWith([live({ counterpart: "x" })])],
    [
      "a malformed conflict",
      bodyWith([live({ conflicts: [{ loser: "x", copy: OTHER }] })]),
    ],
    [
      "a first conflict copy without its original",
      bodyWith([live({ parents: [], origin: "conflict-copy" })]),
    ],
    [
      "a collision without the file that has the path",
      bodyWith([live({ origin: "collision" })]),
    ],
  ])("a commit with %s is never sealed", async (_, body) => {
    await expect(sealCommit(KEYS.metaBits, KEY, body)).rejects.toBeInstanceOf(
      CommitError,
    );
  });

  test("500 changes are sealed and 501 are not", async () => {
    const changes = Array.from({ length: 501 }, (_, i) => ({
      file: i.toString(16).padStart(32, "0"),
      parents: [],
      path: `${i}.md`,
      deleted: true,
    }));
    expect(MAX_CHANGES).toBe(500);
    const full = bodyWith(changes.slice(0, 500));
    const sealed = await sealCommit(KEYS.metaBits, KEY, full);
    expect(bodyOf(await readCommit(KEYS.metaBits, KEY, sealed))).toEqual(full);
    await expect(
      sealCommit(KEYS.metaBits, KEY, bodyWith(changes)),
    ).rejects.toBeInstanceOf(CommitError);
  });

  test("a body of 256 KiB is sealed and one more byte is not", async () => {
    expect(MAX_BODY).toBe(262144);
    const changes = Array.from({ length: 300 }, (_, i) => ({
      file: i.toString(16).padStart(32, "0"),
      parents: [],
      path: `${i}-`,
      deleted: true,
    }));
    const body = bodyWith(changes);
    let missing = MAX_BODY - utf8(JSON.stringify(body)).length;
    for (const change of changes) {
      const added = Math.min(missing, 1000);
      change.path += "x".repeat(added);
      missing -= added;
    }
    expect(utf8(JSON.stringify(body))).toHaveLength(MAX_BODY);
    const sealed = await sealCommit(KEYS.metaBits, KEY, body);
    expect(bodyOf(await readCommit(KEYS.metaBits, KEY, sealed))).toEqual(body);
    const last = changes[changes.length - 1];
    last!.path += "x";
    await expect(sealCommit(KEYS.metaBits, KEY, body)).rejects.toBeInstanceOf(
      CommitError,
    );
  });
});

describe("whatever is written can be read", () => {
  test.each<[string, Record<string, unknown>]>([
    ["the same parent twice", { parents: [PARENT, PARENT] }],
    ["a date before 1970", { mtime: -5 }],
    ["a date with a fraction", { mtime: 1.25 }],
    ["a date that is not a number", { mtime: Number.NaN }],
    ["no parents and no date", { parents: [], mtime: undefined }],
  ])(
    "a change with %s is refused or comes back unchanged",
    async (_, fields) => {
      const body = bodyWith([live(fields)]);
      const sealed = await sealCommit(KEYS.metaBits, KEY, body).catch(
        (error: unknown) => error,
      );
      if (sealed instanceof Uint8Array) {
        const reading = await readCommit(KEYS.metaBits, KEY, sealed);
        expect(bodyOf(reading)).toEqual(body);
      } else {
        expect(sealed).toBeInstanceOf(CommitError);
      }
    },
  );

  test("random names, contents and sizes come back unchanged", async () => {
    const random = new Random(20261227);
    const letters = [
      ..."abcXYZ019 -_.()[]#&'%~$",
      ..."éàüñœßİıſ",
      ..."日本語한국어العربية",
      "🐱",
      "👩‍👩‍👧",
      "e\u0301",
      "\u1112\u1161",
      "\u212b",
      "\u00a0",
      "\u202f",
      "\u200b",
      "\u2028",
      "\u202e",
      "\ufeff",
      "\ud83d",
      "\udc31",
      ...'*?<>"|:\\/',
      "\n",
      "\0",
      "\u007f",
    ];
    const name = (): string => {
      let out = "";
      // Most names use the plain letters, so that both outcomes are frequent.
      const pool = random.chance(0.6) ? letters.slice(0, 40) : letters;
      for (let n = random.int(12) + 1; n > 0; n--) {
        out += random.pick(pool);
      }
      return random.chance(0.8) ? out.normalize("NFC") : out;
    };
    let sealedCount = 0;
    let refusedCount = 0;
    for (let i = 0; i < 400; i++) {
      const packs = new Map<string, Uint8Array>();
      const contents: Uint8Array[] = [];
      const changes: Change[] = [];
      const seenAs: ("record" | "blob")[] = [];
      for (let n = random.int(4) + 1; n > 0; n--) {
        const path = Array.from({ length: random.int(3) + 1 }, name).join("/");
        const base = {
          file: random.hex(32),
          parents: random.chance(0.5) ? [PARENT] : [],
          path: random.chance(0.02) ? path.repeat(200) : path,
        };
        if (random.chance(0.2)) {
          changes.push({ ...base, deleted: true });
          contents.push(new Uint8Array(0));
          continue;
        }
        const content = random.bytes(
          random.chance(0.2) ? 0 : random.int(random.chance(0.1) ? 90000 : 300),
        );
        const cut = random.int(content.length + 1);
        const chunks: [string, number, number][] = [];
        for (const [from, to] of [
          [0, cut],
          [cut, content.length],
        ] as const) {
          if (to > from) {
            const id = newPackId();
            const as = random.pick(["record", "blob"] as const);
            const before = random.bytes(random.int(5));
            packs.set(
              id,
              await openPack(
                KEYS.contentBits,
                id,
                await sealPack(
                  KEYS.contentBits,
                  id,
                  concat(before, content.subarray(from, to)),
                  random.chance(0.5),
                  as,
                ),
                as,
              ),
            );
            seenAs.push(as);
            chunks.push([id, before.length, to - from]);
          }
        }
        contents.push(content);
        changes.push({
          ...base,
          hash: await contentHash(content),
          size: content.length,
          mtime: random.int(2 ** 31),
          chunks,
          ...(random.chance(0.3) && { origin: "restore" as const }),
        });
      }
      const body = bodyWith(changes, {
        device: { id: random.hex(16), name: name() },
      });
      const allowed = changes.every(({ path }) => pathProblem(path) === null);
      const sealed = await sealCommit(KEYS.metaBits, KEY, body).catch(
        (error: unknown) => error,
      );
      if (!(sealed instanceof Uint8Array)) {
        refusedCount++;
        expect(sealed).toBeInstanceOf(CommitError);
        expect(allowed, JSON.stringify(changes)).toBe(false);
        continue;
      }
      sealedCount++;
      expect(allowed, JSON.stringify(changes)).toBe(true);
      const read = bodyOf(await readCommit(KEYS.metaBits, KEY, sealed));
      expect(read).toEqual(body);
      for (const [index, change] of read.changes.entries()) {
        const parts = (change.chunks ?? []).map(([id, offset, length]) =>
          packs.get(id)!.subarray(offset, offset + length),
        );
        expect(hex(concat(...parts))).toBe(hex(contents[index]!));
      }
    }
    expect(sealedCount).toBeGreaterThan(50);
    expect(refusedCount).toBeGreaterThan(50);
  });
});

describe("content hash", () => {
  test("the hash of a content is its sha-256 in hex", async () => {
    expect(await contentHash(new Uint8Array(0))).toBe(EMPTY_HASH);
    expect(await contentHash(concat(RAW_CONTENT, TEXT_CONTENT))).toBe(HASH);
  });
});

describe("packs", () => {
  /**
   * The eight bytes that start a pack stored as a blob.
   */
  const magic = Uint8Array.of(0x41, 0x4f, 0x50, 0x41, 0x43, 0x4b, 0, 1);

  /**
   * Seal a pack plaintext as a record, without any check.
   *
   * @param parts The codec byte, then the stored content.
   * @returns The envelope.
   */
  const forgePack = async (...parts: Uint8Array[]): Promise<Uint8Array> =>
    seal(
      KEYS.contentBits,
      recordAad("software.mk.obsidian.pack", PACK),
      concat(...parts),
    );

  /**
   * Compress zeros with the deflate of the platform.
   *
   * @param length The number of zero bytes.
   * @returns The raw deflate stream.
   */
  const deflatedZeros = async (length: number): Promise<Uint8Array> => {
    let left = length;
    const zeros = new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull: (controller) => {
        if (left === 0) {
          controller.close();
          return;
        }
        const size = Math.min(left, 1024 * 1024);
        controller.enqueue(new Uint8Array(size));
        left -= size;
      },
    });
    const packed = zeros.pipeThrough(new CompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(packed).arrayBuffer());
  };

  test.each<[string, string, "record" | "blob", Uint8Array, string]>([
    [
      "record, as is",
      PACK,
      "record",
      RAW_CONTENT,
      "01101112131415161718191a1b1c1d1e1f20212223242526279c404589eb81c9b8eb67524ca504199aaa9c4cc0a6569ccd7ffc2b0be95ec3",
    ],
    [
      "record, compressed",
      PACK_2,
      "record",
      TEXT_CONTENT,
      "0128292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f434b827173fc85bb6e7c4985a2289497986da9e28bab9300653735101bf6e6eabd963b66fd06bfd7b58062b3a6",
    ],
    [
      "blob, as is",
      PACK,
      "blob",
      RAW_CONTENT,
      "414f5041434b000101404142434445464748494a4b4c4d4e4f50515253545556570712a56b34baebe7856d03620d39d50c2620c24b99d42272905235396e3aa2",
    ],
    [
      "blob, compressed",
      PACK_2,
      "blob",
      TEXT_CONTENT,
      "414f5041434b00010158595a5b5c5d5e5f606162636465666768696a6b6c6d6e6ff1435ff729a163cec021a37070f71b169f3fc4de019ae9a693b344b439857780c8f34d8d4b359e229d9e2b732e",
    ],
  ])(
    "the fixed vector of a %s gives its content",
    async (_, id, as, content, sealed) => {
      const opened = await openPack(KEYS.contentBits, id, unhex(sealed), as);
      expect(hex(opened)).toBe(hex(content));
    },
  );

  test("a pack kept as is holds the codec 0 then the content", async () => {
    const sealed = await sealPack(
      KEYS.contentBits,
      PACK,
      RAW_CONTENT,
      false,
      "record",
    );
    const plain = await open(
      KEYS.contentBits,
      recordAad("software.mk.obsidian.pack", PACK),
      sealed,
    );
    expect(hex(plain)).toBe(`00${hex(RAW_CONTENT)}`);
  });

  test("a compressed blob holds its header, the codec 1 and a deflate stream", async () => {
    const sealed = await sealPack(
      KEYS.contentBits,
      PACK,
      TEXT_CONTENT,
      true,
      "blob",
    );
    expect(hex(sealed.slice(0, 8))).toBe(hex(magic));
    const plain = await open(KEYS.contentBits, blobAad(PACK), sealed.slice(8));
    expect(plain[0]).toBe(1);
    expect(plain.length).toBeLessThan(TEXT_CONTENT.length / 2);
    const stream = new Blob([plain.slice(1)])
      .stream()
      .pipeThrough(new DecompressionStream("deflate-raw"));
    const inflated = await new Response(stream).arrayBuffer();
    expect(hex(new Uint8Array(inflated))).toBe(hex(TEXT_CONTENT));
  });

  test("an empty, a random and a full pack come back unchanged", async () => {
    const random = new Random(3);
    for (const content of [
      new Uint8Array(0),
      random.bytes(100_000),
      new Uint8Array(PACK_TARGET).fill(65),
    ]) {
      for (const as of ["record", "blob"] as const) {
        for (const compress of [true, false]) {
          const id = newPackId();
          expect(id).toMatch(/^[0-9a-f]{32}$/);
          const sealed = await sealPack(
            KEYS.contentBits,
            id,
            content,
            compress,
            as,
          );
          const opened = await openPack(KEYS.contentBits, id, sealed, as);
          expect(await contentHash(opened)).toBe(await contentHash(content));
        }
      }
    }
  });

  test("a content that does not compress never makes a larger pack", async () => {
    const content = new Random(5).bytes(200_000);
    const [asked, plain] = await Promise.all(
      [true, false].map((compress) =>
        sealPack(KEYS.contentBits, PACK, content, compress, "record"),
      ),
    );
    expect(asked!.length).toBeLessThanOrEqual(plain!.length);
  });

  test("a content above 8 MiB is neither sealed nor read, even as is", async () => {
    const over = new Uint8Array(8 * 1024 * 1024 + 1);
    for (const compress of [true, false]) {
      await expect(
        sealPack(KEYS.contentBits, PACK, over, compress, "blob"),
      ).rejects.toBeInstanceOf(PackError);
    }
    const forged = await forgePack(Uint8Array.of(0), over);
    await expect(
      openPack(KEYS.contentBits, PACK, forged, "record"),
    ).rejects.toBeInstanceOf(PackError);
    const fits = await forgePack(Uint8Array.of(0), over.subarray(1));
    expect(await openPack(KEYS.contentBits, PACK, fits, "record")).toHaveLength(
      8 * 1024 * 1024,
    );
  });

  test("a pack opens only under its own identifier, form and key", async () => {
    const record = await sealPack(
      KEYS.contentBits,
      PACK,
      RAW_CONTENT,
      false,
      "record",
    );
    const blob = await sealPack(
      KEYS.contentBits,
      PACK,
      RAW_CONTENT,
      false,
      "blob",
    );
    const noHeader = blob.slice(8);
    const wrongHeader = new Uint8Array(blob);
    wrongHeader[7] = 2;
    const attempts = [
      openPack(KEYS.contentBits, PACK_2, record, "record"),
      openPack(KEYS.contentBits, PACK_2, blob, "blob"),
      openPack(KEYS.contentBits, PACK, record, "blob"),
      openPack(KEYS.contentBits, PACK, concat(magic, record), "blob"),
      openPack(KEYS.contentBits, PACK, blob, "record"),
      openPack(KEYS.contentBits, PACK, noHeader, "record"),
      openPack(KEYS.contentBits, PACK, noHeader, "blob"),
      openPack(KEYS.contentBits, PACK, wrongHeader, "blob"),
      openPack(KEYS.contentBits, PACK, new Uint8Array(0), "blob"),
      openPack(KEYS.metaBits, PACK, record, "record"),
      openPack(KEYS.contentBits, PACK, RAW_CONTENT, "record"),
    ];
    for (const result of await Promise.allSettled(attempts)) {
      expect(result.status).toBe("rejected");
      const reason: unknown = (result as PromiseRejectedResult).reason;
      expect(reason).toBeInstanceOf(Error);
      // A wrong pack must not ask the user to update the plugin.
      expect((reason as Partial<PackError>).newer ?? false).toBe(false);
    }
  });

  test("an unknown codec in an authenticated pack asks for an update", async () => {
    for (const codec of [2, 255]) {
      const sealed = await forgePack(Uint8Array.of(codec), RAW_CONTENT);
      const error: unknown = await openPack(
        KEYS.contentBits,
        PACK,
        sealed,
        "record",
      ).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(PackError);
      expect((error as PackError).newer).toBe(true);
    }
  });

  test("an authenticated pack that does not decode is damaged, not newer", async () => {
    const stream = await deflatedZeros(100_000);
    for (const parts of [
      [],
      [Uint8Array.of(1)],
      [Uint8Array.of(1), stream.slice(0, stream.length - 20)],
      [Uint8Array.of(1), new Uint8Array(50).fill(0xff)],
    ]) {
      const error: unknown = await openPack(
        KEYS.contentBits,
        PACK,
        await forgePack(...parts),
        "record",
      ).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(PackError);
      expect((error as PackError).newer).toBe(false);
    }
  });

  test("a content of 8 MiB is read and one more byte is refused", async () => {
    const limit = 8 * 1024 * 1024;
    const fits = await forgePack(Uint8Array.of(1), await deflatedZeros(limit));
    expect(await openPack(KEYS.contentBits, PACK, fits, "record")).toHaveLength(
      limit,
    );
    const over = await forgePack(
      Uint8Array.of(1),
      await deflatedZeros(limit + 1),
    );
    const error: unknown = await openPack(
      KEYS.contentBits,
      PACK,
      over,
      "record",
    ).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(PackError);
    expect((error as PackError).newer).toBe(false);
  });

  test("a small pack that inflates to 300 MB is refused without inflating it", async () => {
    const { process } = globalThis as unknown as {
      process: { resourceUsage(): { maxRSS: number } };
    };
    const bomb = await forgePack(
      Uint8Array.of(1),
      await deflatedZeros(300_000_000),
    );
    expect(bomb.length).toBeLessThan(350_000);
    // The first run loads and compiles the code outside of the measure.
    await openPack(KEYS.contentBits, PACK, bomb, "record").catch(() => null);
    const peak = process.resourceUsage().maxRSS;
    const start = performance.now();
    await expect(
      openPack(KEYS.contentBits, PACK, bomb, "record"),
    ).rejects.toBeInstanceOf(PackError);
    expect(performance.now() - start).toBeLessThan(1000);
    // The highest memory of the process, in KiB.
    expect(process.resourceUsage().maxRSS - peak).toBeLessThan(64 * 1024);
  });
});

describe("keyring", () => {
  /**
   * The bytes of a value repeated.
   *
   * @param length The number of bytes.
   * @param value The value of each byte.
   * @returns The new array.
   */
  const bytes = (length: number, value: number): Uint8Array<ArrayBuffer> =>
    new Uint8Array(length).fill(value);

  /**
   * Create an Argon2id slot.
   *
   * @param kdf The derivation fields to replace.
   * @param wrapped The wrapped key.
   * @returns The slot, which opens with nothing.
   */
  const slot = (
    kdf: Record<string, unknown> = {},
    wrapped = bytes(60, 9),
  ): Slot => ({
    kdf: {
      name: "argon2id",
      version: 19,
      m: 65536,
      t: 3,
      p: 1,
      salt: bytes(16, 1),
      ...kdf,
    },
    wrapped,
  });

  const recovery: Slot = {
    kdf: { name: "hkdf-sha256", salt: bytes(16, 2) },
    wrapped: bytes(60, 3),
  };
  const info = {
    name: "Mon vault 🗝",
    gen: 3,
    slots: [
      { label: "Passphrase", createdAt: AT },
      { label: "Recovery key", createdAt: AT + 1 },
    ],
  };

  /**
   * Seal the keyring of these tests.
   *
   * @returns The record.
   */
  const sealed = (): Promise<KeyringRecord> =>
    sealKeyring(
      KEYS.metaBits,
      { v: 1, keyId: KEYS.keyId, slots: [slot(), recovery] },
      info,
    );

  test("the fixed vector gives its information", async () => {
    expect(await slotsHashOf(VECTOR_SLOTS)).toBe(VECTOR_SLOTS_HASH);
    const record: KeyringRecord = {
      v: 1,
      keyId: KEYS.keyId,
      slots: VECTOR_SLOTS,
      info: VECTOR_INFO,
    };
    expect(await openKeyring(KEYS.metaBits, record)).toEqual({
      name: "Carnet d’été",
      gen: 1,
      slotsHash: VECTOR_SLOTS_HASH,
      slots: [
        { label: "Passphrase", createdAt: AT },
        { label: "Recovery key", createdAt: AT },
      ],
    });
  });

  test("the hash covers every kind of value that a newer slot may hold", async () => {
    const newer = {
      hint: "é",
      kdf: { name: "scrypt", flag: true, none: null, list: [-1, "1"] },
      wrapped: Uint8Array.of(9),
    };
    expect(await slotsHashOf([newer])).toBe(
      "8133b4f20ef532451e81400e07f86f2396132c8cbbc6b363377062b7b8ac6b16",
    );
    for (const other of [
      { ...newer, hint: "e" },
      { ...newer, kdf: { ...newer.kdf, flag: "true" } },
      { ...newer, kdf: { ...newer.kdf, none: "null" } },
      { ...newer, kdf: { ...newer.kdf, list: [[-1, "1"]] } },
      { ...newer, kdf: { ...newer.kdf, list: [-1, 1] } },
      { ...newer, kdf: { name: "scrypt", flag: true, list: [-1, "1"] } },
    ]) {
      expect(await slotsHashOf([other])).not.toBe(await slotsHashOf([newer]));
    }
  });

  test("a slot of a newer version is sealed as it is, and protected", async () => {
    const newer: Slot = {
      kdf: { name: "scrypt", cost: { n: 14, r: 8 }, pepper: bytes(4, 1) },
      wrapped: bytes(72, 5),
    };
    const record = await sealKeyring(
      KEYS.metaBits,
      { v: 1, keyId: KEYS.keyId, slots: [newer, recovery] },
      info,
    );
    expect(record.slots).toEqual([newer, recovery]);
    expect((await openKeyring(KEYS.metaBits, record))?.gen).toBe(3);
    const altered: Slot = {
      ...newer,
      kdf: { ...newer.kdf, cost: { n: 1, r: 8 } },
    };
    expect(
      await openKeyring(KEYS.metaBits, {
        ...record,
        slots: [altered, recovery],
      }),
    ).toBeNull();
  });

  test("the metadata that a newer version added is kept", async () => {
    const newer = {
      name: "Notes",
      gen: 4,
      color: "blue",
      slots: [{ label: "Recovery key", createdAt: AT, device: "laptop" }],
    };
    const record = await sealKeyring(
      KEYS.metaBits,
      { v: 1, keyId: KEYS.keyId, slots: [recovery] },
      newer,
    );
    expect(await openKeyring(KEYS.metaBits, record)).toEqual({
      ...newer,
      slotsHash: await slotsHashOf([recovery]),
    });
  });

  test("a keyring that a reader would refuse is never sealed", async () => {
    const labels = (count: number) =>
      Array.from({ length: count }, () => ({ label: "", createdAt: AT }));
    const seal = (slots: number, fields: object): Promise<KeyringRecord> =>
      sealKeyring(
        KEYS.metaBits,
        {
          v: 1,
          keyId: KEYS.keyId,
          slots: Array.from({ length: slots }, () => recovery),
        },
        { ...info, slots: labels(slots), ...fields },
      );
    expect((await seal(8, {})).slots).toHaveLength(8);
    for (const [slots, fields] of [
      [0, {}],
      [9, {}],
      [2, { slots: labels(1) }],
      [2, { slots: labels(3) }],
      [2, { gen: 0 }],
      [2, { gen: 1.5 }],
      [1, { slots: [{ label: "", createdAt: Number.NaN }] }],
    ] as const) {
      await expect(
        seal(slots, fields),
        JSON.stringify([slots, fields]),
      ).rejects.toBeInstanceOf(RangeError);
    }
  });

  test("any change to the slots changes their hash", async () => {
    const variants: Slot[][] = [
      [slot(), recovery],
      [recovery, slot()],
      [slot()],
      [recovery],
      [slot(), recovery, recovery],
      [slot({ version: 16 }), recovery],
      [slot({ m: 65537 }), recovery],
      [slot({ t: 4 }), recovery],
      [slot({ p: 2 }), recovery],
      // The same digits, spread over other fields.
      [slot({ t: 1, p: 3 }), recovery],
      [slot({ salt: bytes(16, 7) }), recovery],
      [slot({ name: "argon2ie" }), recovery],
      [slot({}, bytes(60, 8)), recovery],
      [slot(), { ...recovery, kdf: { ...recovery.kdf, salt: bytes(16, 7) } }],
      [slot(), { ...recovery, wrapped: bytes(60, 4) }],
    ];
    const hashes = await Promise.all(variants.map(slotsHashOf));
    for (const hash of hashes) {
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(new Set(hashes).size).toBe(variants.length);
  });

  test("bytes that move from a field to the next change the hash", async () => {
    const hash = await slotsHashOf([
      {
        kdf: { name: "hkdf-sha256", salt: bytes(16, 5) },
        wrapped: bytes(60, 5),
      },
    ]);
    const moved = await slotsHashOf([
      {
        kdf: { name: "hkdf-sha256", salt: bytes(17, 5) },
        wrapped: bytes(59, 5),
      },
    ]);
    expect(moved).not.toBe(hash);
  });

  test("equal slots have the same hash, whatever the order of the fields", async () => {
    const { salt, p, t, m, version, name } = slot().kdf as Extract<
      Slot["kdf"],
      { name: "argon2id" }
    >;
    const shuffled: Slot = {
      wrapped: bytes(60, 9),
      kdf: { salt: new Uint8Array(salt), p, t, m, version, name },
    };
    expect(await slotsHashOf([shuffled])).toBe(await slotsHashOf([slot()]));
  });

  test("a sealed keyring gives its information back", async () => {
    const record = await sealed();
    expect(record.slots).toEqual([slot(), recovery]);
    expect(await openKeyring(KEYS.metaBits, record)).toEqual({
      ...info,
      slotsHash: await slotsHashOf(record.slots),
    });
  });

  test("a keyring with altered slots or information is refused", async () => {
    const record = await sealed();
    const alteredInfo = new Uint8Array(record.info);
    alteredInfo[60] = (alteredInfo[60] ?? 0) ^ 1;
    for (const altered of [
      { ...record, slots: [recovery, slot()] },
      { ...record, slots: [slot()] },
      { ...record, slots: [slot({ t: 1 }), recovery] },
      { ...record, info: alteredInfo },
      { ...record, info: new Uint8Array(0) },
      { ...record, info: utf8(JSON.stringify(info)) },
    ]) {
      expect(await openKeyring(KEYS.metaBits, altered)).toBeNull();
    }
    expect(await openKeyring(KEYS.contentBits, record)).toBeNull();
  });

  test("authenticated information with the wrong shape is refused", async () => {
    const record = await sealed();
    const slotsHash = await slotsHashOf(record.slots);
    const forge = async (value: unknown): Promise<KeyringRecord> => ({
      ...record,
      info: await seal(
        KEYS.metaBits,
        metadataAad("software.mk.obsidian.keyring", "self"),
        pad(utf8(JSON.stringify(value))),
      ),
    });
    // The right shape opens, so the refusals below are due to the shape.
    expect(
      await openKeyring(KEYS.metaBits, await forge({ ...info, slotsHash })),
    ).toEqual({ ...info, slotsHash });
    for (const value of [
      null,
      [],
      { ...info },
      { ...info, slotsHash, gen: "3" },
      { ...info, slotsHash, gen: 0 },
      { ...info, slotsHash, name: 5 },
      { ...info, slotsHash, slots: null },
      { ...info, slotsHash, slots: info.slots.slice(1) },
      { ...info, slotsHash, slots: [null, null] },
      { ...info, slotsHash, slots: [{ label: "a" }, { label: "b" }] },
    ]) {
      expect(
        await openKeyring(KEYS.metaBits, await forge(value)),
        JSON.stringify(value),
      ).toBeNull();
    }
  });

  test("a generation has one marker key", () => {
    expect(generationMarker(1)).toBe("gen-1");
    expect(generationMarker(12)).toBe("gen-12");
  });
});
