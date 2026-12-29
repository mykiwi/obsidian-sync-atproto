import { describe, expect, test } from "vitest";
import type { Chunk, Part, ReadChange } from "../../src/core/format/commit.js";
import { Journal } from "../../src/core/history/journal.js";
import { measureStorage } from "../../src/core/history/storage.js";
import { vaultHistory } from "../../src/core/history/view.js";
import { weightOf } from "../helpers/storage.js";
import { hashOf, keyAt } from "../helpers/story.js";

/**
 * The file of the tests.
 */
const FILE = "f1".repeat(16);

/**
 * The hash of the content of the file.
 */
const HASH = hashOf("the movie");

/**
 * Create the chunk that holds a pack as a whole.
 *
 * @param name What tells the pack from the others.
 * @param length The size of the pack.
 * @returns The place of all its bytes.
 */
function chunk(name: string, length = 10): Chunk {
  return [hashOf(name).slice(0, 32), 0, length];
}

/**
 * Add a commit to a journal.
 *
 * @param journal The journal to complete.
 * @param at The time of the commit.
 * @param body The part or the changes that it holds.
 * @param blobs The size of the blobs of its packs, when they are not records.
 */
function add(
  journal: Journal,
  at: number,
  body: { part?: Part; changes?: ReadChange[] },
  blobs?: number,
): void {
  const { part, changes = [] } = body;
  const packs = [part, ...changes]
    .flatMap((holder) => holder?.chunks ?? [])
    .map(([packId]) => packId);
  const size = blobs ?? 0;
  journal.add({
    key: keyAt(at),
    cid: `cid-${at}`,
    blobs:
      blobs === undefined
        ? []
        : packs.map((cid) => ({ cid, mimeType: "", size })),
    body: {
      v: 1,
      device: { id: "00".repeat(8), name: "Other" },
      at,
      ...(part ? { part } : {}),
      ...(blobs === undefined
        ? {}
        : { blobPacks: Object.fromEntries(packs.map((id, i) => [id, i])) }),
      changes,
    },
  });
}

/**
 * Create a part.
 *
 * @param name What tells its bytes from the others.
 * @param after The time of the commit of the part before it.
 * @returns The part, of one chunk.
 */
function part(name: string, after?: number): Part {
  return {
    hash: hashOf(name),
    chunks: [chunk(name)],
    ...(after === undefined ? {} : { after: keyAt(after) }),
  };
}

/**
 * Create the version that ends the movie.
 *
 * @param fields The fields to add or replace.
 * @returns The change, whose content has 25 bytes.
 */
function movie(fields: Partial<ReadChange> = {}): ReadChange {
  return {
    file: FILE,
    parents: [],
    path: "movie.mkv",
    hash: HASH,
    size: 25,
    chunks: [chunk("end", 5)],
    after: keyAt(2),
    ...fields,
  };
}

/**
 * Say that every pack can be read.
 *
 * @returns Always the same answer.
 */
const all = (): boolean => true;

describe("a content that starts with parts", () => {
  test("is put together from the oldest part to the chunks of the version", () => {
    const journal = new Journal();
    // The order of reception changes nothing.
    add(journal, 3, { changes: [movie()] });
    expect(journal.chunksOf(HASH, all)).toBeNull();
    expect(journal.missingParts()).toEqual([keyAt(2)]);
    add(journal, 2, { part: part("b", 1) });
    expect(journal.chunksOf(HASH, all)).toBeNull();
    expect(journal.missingParts()).toEqual([keyAt(1)]);
    add(journal, 1, { part: part("a") });
    expect(journal.missingParts()).toEqual([]);
    const chunks = [chunk("a"), chunk("b"), chunk("end", 5)];
    expect(journal.chunksOf(HASH, all)).toEqual(chunks);
    expect(journal.chunksOf(HASH, all)).toBe(journal.chunksOf(HASH, all));
    expect(journal.placeOf(HASH, all)).toEqual({
      after: keyAt(2),
      chunks: [chunk("end", 5)],
    });
  });

  test("cannot be read when the sum is wrong, or when a commit has no part", () => {
    for (const fields of [
      { size: 26 },
      { size: 24 },
      { after: keyAt(1) },
      { after: keyAt(3) },
    ]) {
      const journal = new Journal();
      add(journal, 1, { part: part("a") });
      add(journal, 2, { part: part("b", 1) });
      add(journal, 3, {});
      add(journal, 4, { changes: [movie(fields)] });
      expect(journal.chunksOf(HASH, all)).toBeNull();
      expect(journal.placeOf(HASH, all)).toBeNull();
      add(journal, 5, { changes: [movie({ parents: [keyAt(4)] })] });
      expect(journal.chunksOf(HASH, all)).toHaveLength(3);
    }
  });

  test("cannot be read when a pack of a part is lost", () => {
    const journal = new Journal();
    add(journal, 1, { part: part("a") });
    add(journal, 2, { part: part("b", 1) });
    add(journal, 3, { changes: [movie()] });
    const [lost] = chunk("a");
    expect(journal.chunksOf(HASH, (id) => id !== lost)).toBeNull();
    expect(journal.chunksOf(HASH, all)).not.toBeNull();
  });
});

describe("the parts that a writer can cite", () => {
  test("are found by their bytes and by the part before them", () => {
    const journal = new Journal();
    add(journal, 1, { part: part("a") });
    add(journal, 2, { part: part("b", 1) });
    const find = (after: number | undefined, name: string): string | null =>
      journal.partAfter(
        after === undefined ? undefined : keyAt(after),
        hashOf(name),
        all,
      );
    expect(find(undefined, "a")).toBe(keyAt(1));
    expect(find(1, "b")).toBe(keyAt(2));
    expect(find(undefined, "b")).toBeNull();
    expect(find(2, "b")).toBeNull();
    expect(find(1, "a")).toBeNull();
  });

  test("have all their packs, and all the parts before them", () => {
    const journal = new Journal();
    add(journal, 2, { part: part("b", 1) });
    const find = (lost?: string): string | null =>
      journal.partAfter(keyAt(1), hashOf("b"), (id) => id !== lost);
    expect(find()).toBeNull();
    add(journal, 1, { part: part("a") });
    expect(find()).toBe(keyAt(2));
    expect(find(chunk("a")[0])).toBeNull();
    expect(find(chunk("b")[0])).toBeNull();
    // Another device sent the same bytes in other packs.
    add(journal, 3, {
      part: { ...part("b", 1), chunks: [chunk("b again")] },
    });
    expect(find(chunk("b")[0])).toBe(keyAt(3));
  });
});

describe("a commit that only holds a part", () => {
  test("is not in the history of the vault", () => {
    const journal = new Journal();
    add(journal, 1, { part: part("a") });
    add(journal, 2, { part: part("b", 1) });
    add(journal, 3, { changes: [movie()] });
    expect(vaultHistory(journal, 1).map(({ commit }) => commit)).toEqual([
      keyAt(3),
    ]);
    expect(vaultHistory(journal, 10)).toHaveLength(1);
  });

  test("counts for the file that needs it, once", () => {
    const journal = new Journal();
    add(journal, 1, { part: part("a") }, 5000);
    add(journal, 2, { part: part("b", 1) }, 5000);
    // Nothing says which file it is for.
    expect(weightOf(measureStorage(journal).root)).toBe(0);
    add(journal, 3, { changes: [movie()] }, 5000);
    const alone = weightOf(measureStorage(journal).root);
    // Three blobs, and three commits of a few hundred bytes.
    expect(alone).toBeGreaterThan(16_000);
    expect(alone).toBeLessThan(18_000);
    const copy = movie({ parents: [keyAt(3)], path: "film.mkv" });
    add(journal, 4, { changes: [copy] });
    const { root, versionsOf } = measureStorage(journal);
    expect(weightOf(root) - alone).toBeLessThan(1000);
    expect(root.size.current).toBeGreaterThan(16_000);
    expect(versionsOf(FILE).map(({ part: why }) => why)).toEqual([
      "current",
      "old",
    ]);
  });
});
