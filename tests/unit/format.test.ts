import { describe, expect, test } from "vitest";
import { hex } from "../../src/core/crypto/bytes.js";
import { openVaultKeys } from "../../src/core/crypto/keys.js";
import {
  commitKey,
  nextCommitTime,
  openCommit,
  sealCommit,
  validateBody,
} from "../../src/core/format/commit.js";
import {
  buildPack,
  decodePack,
  openBlobPack,
  openRecordPack,
} from "../../src/core/format/pack.js";
import { isCompressible, validatePath } from "../../src/core/format/paths.js";

/**
 * The fixed master key of the specification vector.
 */
const MK = Uint8Array.from({ length: 32 }, (_, i) => i);

describe("paths", () => {
  test("accepts a normal path", () => {
    expect(validatePath("Notes/Idées.md", ".obsidian").ok).toBe(true);
  });

  test("rejects hidden, absolute and traversal paths", () => {
    expect(validatePath(".hidden/note.md", ".obsidian").ok).toBe(false);
    expect(validatePath("/abs.md", ".obsidian").ok).toBe(false);
    expect(validatePath("a/../b.md", ".obsidian").ok).toBe(false);
    expect(validatePath("a\\b.md", ".obsidian").ok).toBe(false);
    expect(validatePath(".obsidian/plugins/x.js", ".obsidian").ok).toBe(false);
  });

  test("detects compressible text", () => {
    expect(isCompressible("note.md")).toBe(true);
    expect(isCompressible("photo.png")).toBe(false);
  });
});

describe("commit", () => {
  test("builds monotonic keys", () => {
    expect(
      commitKey(
        0x1234,
        Uint8Array.from({ length: 8 }, (_, i) => i),
      ),
    ).toBe("0000000012340001020304050607");
    expect(nextCommitTime(100, [99], 50)).toBe(100);
    expect(nextCommitTime(50, [99], 50)).toBe(100);
  });

  test("validates a live change and a deletion", () => {
    const key = commitKey(1000, new Uint8Array(8));
    expect(
      validateBody(
        {
          v: 1,
          device: { id: "d", name: "Laptop" },
          at: 1000,
          changes: [
            {
              file: "f1",
              parents: [],
              path: "a.md",
              hash: "00",
              size: 3,
              chunks: [["p", 0, 3]],
            },
          ],
        },
        key,
      ).changes,
    ).toHaveLength(1);
    expect(() =>
      validateBody(
        {
          v: 1,
          device: { id: "d", name: "Laptop" },
          at: 1000,
          changes: [
            { file: "f1", parents: [], path: "a.md", deleted: true, size: 1 },
          ],
        },
        key,
      ),
    ).toThrow();
  });

  test("seals and opens a commit", async () => {
    const keys = await openVaultKeys(MK);
    const key = commitKey(2000, new Uint8Array(8));
    const sealed = await sealCommit(keys.metaBits, key, {
      v: 1,
      device: { id: "d", name: "Laptop" },
      at: 2000,
      changes: [{ file: "f1", parents: [], path: "a.md", deleted: true }],
    });
    expect(
      (await openCommit(keys.metaBits, key, sealed)).changes[0]?.deleted,
    ).toBe(true);
  });
});

describe("pack", () => {
  test("round-trips a record pack", async () => {
    const keys = await openVaultKeys(MK);
    const pack = await buildPack(
      keys.contentBits,
      new TextEncoder().encode("hello world"),
      false,
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    expect(pack.blob).toBe(false);
    expect(
      new TextDecoder().decode(
        await openRecordPack(
          keys.contentBits,
          "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          pack.bytes,
        ),
      ),
    ).toBe("hello world");
  });

  test("round-trips a blob pack", async () => {
    const keys = await openVaultKeys(MK);
    const pack = await buildPack(
      keys.contentBits,
      new Uint8Array(600 * 1024).fill(7),
      false,
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    );
    expect(pack.blob).toBe(true);
    expect(
      (
        await openBlobPack(
          keys.contentBits,
          "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          pack.bytes,
        )
      ).length,
    ).toBe(600 * 1024);
  });

  test("compresses compressible content", async () => {
    const keys = await openVaultKeys(MK);
    const pack = await buildPack(
      keys.contentBits,
      new TextEncoder().encode("aaaa".repeat(1000)),
      true,
      "cccccccccccccccccccccccccccccccc",
    );
    expect(
      decodePack(new Uint8Array([0x01, ...new Uint8Array(0)])).length,
    ).toBe(0);
    expect(pack.bytes.length).toBeLessThan(200);
    expect(
      hex(
        await openRecordPack(
          keys.contentBits,
          "cccccccccccccccccccccccccccccccc",
          pack.bytes,
        ),
      ).length,
    ).toBe(8000);
  });
});
