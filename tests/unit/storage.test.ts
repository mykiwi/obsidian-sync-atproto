import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { utf8 } from "../../src/core/crypto/bytes.js";
import type { Chunk, ReadChange } from "../../src/core/format/commit.js";
import { sealPack } from "../../src/core/format/pack.js";
import { Journal } from "../../src/core/history/journal.js";
import {
  measureStorage,
  type StorageNode,
  type StorageReport,
} from "../../src/core/history/storage.js";
import { newId, vaultKeys } from "../helpers/journal.js";
import { Random } from "../helpers/random.js";
import { weightOf } from "../helpers/storage.js";
import { keyAt, Story } from "../helpers/story.js";

/**
 * The most that a commit of one change takes, in these tests.
 */
const COMMIT = 1000;

/**
 * The files of the tests, by the letter that names them.
 */
const [A, B] = ["a1".repeat(16), "b2".repeat(16)] as const;

/**
 * Gather some stories in a journal.
 *
 * @param stories The histories of the files, each with its own commits.
 * @returns What a device that received them knows.
 */
function journalOf(...stories: Story[]): Journal {
  const journal = new Journal();
  for (const commit of stories.flatMap((story) => story.commits())) {
    journal.add(commit);
  }
  return journal;
}

/**
 * Measure some stories.
 *
 * @param stories The histories of the files, each with its own commits.
 * @returns The report.
 */
function measure(...stories: Story[]): StorageReport {
  return measureStorage(journalOf(...stories));
}

/**
 * Create a content that nothing compresses.
 *
 * @param size The number of bytes.
 * @param seed The number that makes it different from the others.
 * @returns The bytes.
 */
function photo(size: number, seed = size): Uint8Array {
  return new Random(seed).bytes(size);
}

/**
 * Find something in a report.
 *
 * @param node Where to look.
 * @param names The names to follow, from the vault.
 * @returns What has the last name.
 *
 * @throws {Error} When a name does not exist.
 */
function find(node: StorageNode, ...names: string[]): StorageNode {
  let found = node;
  for (const name of names) {
    const child = found.children.find((item) => item.name === name);
    if (!child) {
      throw new Error(`There is no ${name} in ${found.name || "the vault"}.`);
    }
    found = child;
  }
  return found;
}

/**
 * Get what each version of a file takes, without the few bytes of its commit.
 *
 * @param report The report to read.
 * @param file The file identifier.
 * @returns The thousands of bytes and the reason, the most recent first.
 */
function versions(report: StorageReport, file: string): string[] {
  return report
    .versionsOf(file)
    .map(({ stored, part }) => `${Math.floor(stored / COMMIT)} ${part}`);
}

describe("what the versions of a file take", () => {
  test("each version counts for its own content", () => {
    const story = new Story(A)
      .tell(1, { path: "a.jpg", content: photo(20_000) })
      .tell(2, { path: "a.jpg", after: [1], content: photo(30_000) })
      .tell(3, { path: "a.jpg", after: [2], content: photo(50_000) });
    const report = measure(story);
    expect(versions(report, A)).toEqual(["50 current", "30 old", "20 old"]);
    const { size, files, versions: count } = find(report.root, "a.jpg");
    expect(Math.floor(size.current / COMMIT)).toBe(50);
    expect(Math.floor(size.old / COMMIT)).toBe(51);
    expect({ files, count, deleted: size.deleted }).toEqual({
      files: 1,
      count: 3,
      deleted: 0,
    });
  });

  test("a content that came back is not an old version", () => {
    const report = measure(
      new Story(A)
        .tell(1, { path: "a.jpg", content: photo(20_000) })
        .tell(2, { path: "a.jpg", after: [1], content: photo(30_000) })
        .tell(3, { path: "a.jpg", after: [2], content: photo(20_000) }),
    );
    expect(versions(report, A)).toEqual(["20 current", "30 old", "0 old"]);
  });

  test("a rename sends nothing again", () => {
    const report = measure(
      new Story(A)
        .tell(1, { path: "a.jpg", content: photo(20_000) })
        .tell(2, { path: "New/b.jpg", after: [1], content: photo(20_000) }),
    );
    expect(versions(report, A)).toEqual(["20 current", "0 old"]);
    expect(report.root.children.map(({ name }) => name)).toEqual(["New"]);
    expect(find(report.root, "New", "b.jpg").folder).toBe("New");
  });

  test("the two sides of a conflict are both current", () => {
    const report = measure(
      new Story(A)
        .tell(1, { path: "a.jpg", content: photo(20_000) })
        .tell(2, { path: "a.jpg", after: [1], content: photo(30_000) })
        .tell(3, { path: "a.jpg", after: [1], content: photo(50_000) }),
    );
    expect(versions(report, A)).toEqual(["50 current", "30 current", "20 old"]);
  });

  test("a file modified here and deleted there still exists", () => {
    const report = measure(
      new Story(A)
        .tell(1, { path: "a.jpg", content: photo(20_000) })
        .tell(2, { path: "a.jpg", after: [1], content: photo(30_000) })
        .tell(3, { path: "a.jpg", after: [1], content: null }),
    );
    expect(versions(report, A)).toEqual(["0 old", "30 current", "20 old"]);
    expect(find(report.root, "a.jpg").kind).toBe("file");
  });

  test("a version that two devices sent counts once, with its two packs", () => {
    const content = photo(30_000);
    const story = new Story(A)
      .tell(1, { path: "a.jpg", content: photo(20_000) })
      .tell(2, { path: "a.jpg", after: [1], content })
      .tell(3, { path: "a.jpg", after: [1], content });
    story.versions[2]!.change.chunks = [[newId(), 0, content.length]];
    const report = measure(story);
    expect(versions(report, A)).toEqual(["61 current", "20 old"]);
    expect(report.root.versions).toBe(2);
  });

  test("a version that came after the measure is not listed", () => {
    const journal = journalOf(
      new Story(A).tell(1, { path: "a.jpg", content: photo(20_000) }),
    );
    const report = measureStorage(journal);
    const [later] = new Story(A)
      .tell(2, { path: "a.jpg", after: [1], content: photo(30_000) })
      .commits();
    journal.add(later!);
    expect(versions(report, A)).toEqual(["20 current"]);
    expect(versions(measureStorage(journal), A)).toHaveLength(2);
    expect(report.versionsOf(B)).toEqual([]);
  });

  test("a version that cannot be read is left out", () => {
    const refused = { refused: "The path is not valid." };
    const report = measure(
      new Story(A).tell(1, { path: "a.jpg", content: photo(20_000) }).tell(2, {
        path: "a.jpg",
        after: [1],
        content: photo(30_000),
        more: refused,
      }),
      new Story(B).tell(3, { path: "", content: photo(5000), more: refused }),
    );
    expect(versions(report, A)).toEqual(["20 current"]);
    expect(report.root.children.map(({ name }) => name)).toEqual(["a.jpg"]);
    expect(report.root.size.deleted).toBe(0);
  });
});

describe("what the files share", () => {
  test("a content in two files counts for the one that still exists", () => {
    const content = photo(20_000);
    const report = measure(
      new Story(A)
        .tell(1, { path: "a.jpg", content })
        .tell(3, { path: "a.jpg", after: [1], content: null }),
      new Story(B).tell(2, { path: "b.jpg", content }),
    );
    expect(versions(report, B)).toEqual(["20 current"]);
    expect(versions(report, A)).toEqual(["0 deleted", "0 deleted"]);
  });

  test("a pack is shared by the size of what each file has in it", () => {
    const packId = newId();
    const chunk = (offset: number, length: number): { chunks: Chunk[] } => ({
      chunks: [[packId, offset, length]],
    });
    const journal = journalOf(
      new Story(A).tell(1, {
        path: "a.md",
        content: photo(10_000),
        more: {},
      }),
      new Story(B).tell(2, { path: "b.md", content: photo(30_000) }),
    );
    const [first, second] = [...journal.commits.values()];
    Object.assign(first!.body.changes[0]!, chunk(0, 10_000));
    Object.assign(second!.body.changes[0]!, chunk(10_000, 30_000));
    const blob = { cid: "blob", mimeType: "application/octet-stream" };
    const shared = new Journal();
    shared.add({
      ...first!,
      body: { ...first!.body, blobPacks: { [packId]: 0 } },
      blobs: [{ ...blob, size: 200_000 }],
    });
    shared.add(second!);
    const report = measureStorage(shared);
    expect(versions(report, A)).toEqual(["50 current"]);
    expect(versions(report, B)).toEqual(["150 current"]);
  });

  test("a commit is shared by its changes", () => {
    const [commit] = new Story(A).tell(1, { content: "a" }).commits();
    const [change] = commit!.body.changes;
    const alone = measureStorage(
      journalOf(new Story(A).tell(1, { content: "a" })),
    );
    const journal = new Journal();
    journal.add({
      ...commit!,
      body: {
        ...commit!.body,
        changes: [change!, { ...change!, file: B, path: "b.md" }],
      },
    });
    const { root, versionsOf } = measureStorage(journal);
    expect(root.files).toBe(2);
    expect(versionsOf(B)[0]!.stored).toBeLessThan(
      alone.versionsOf(A)[0]!.stored,
    );
    expect(versionsOf(A)[0]!.commit).toBe(keyAt(1));
  });
});

describe("what is easy to count wrong", () => {
  test("a change that cannot be read leaves its commit to the others", () => {
    const [commit] = new Story(A)
      .tell(1, { path: "a.jpg", content: "a" })
      .commits();
    const [change] = commit!.body.changes;
    const refused = { ...change!, file: B, refused: "The path is not valid." };
    const total = (...changes: ReadChange[]): number => {
      const journal = new Journal();
      journal.add({ ...commit!, body: { ...commit!.body, changes } });
      return weightOf(measureStorage(journal).root);
    };
    // Two halves are rounded on one side only.
    const both = total(change!, { ...change!, file: B, path: "b".repeat(29) });
    expect(Math.abs(total(change!, refused) - both)).toBeLessThanOrEqual(1);
  });

  test("a pack stays compressed or not when its file changes of kind", () => {
    const content = photo(20_000);
    const report = measure(
      new Story(A)
        .tell(1, { path: "a.zip", content })
        .tell(2, { path: "a.md", after: [1], content }),
    );
    expect(versions(report, A)).toEqual(["20 current", "0 old"]);
  });

  test("a commit takes more with each blob that it names", () => {
    const [commit] = new Story(A).tell(1, { content: "a" }).commits();
    const total = (count: number): number => {
      const journal = new Journal();
      const blob = { cid: "blob", mimeType: "", size: 5000 };
      const blobs = Array.from({ length: count }, () => blob);
      journal.add({ ...commit!, blobs });
      return weightOf(measureStorage(journal).root);
    };
    expect(total(5) - total(0)).toBe(505);
  });

  test("a content in two old versions counts for the one that sent it", () => {
    const [a, b, c] = [photo(20_000), photo(30_000), photo(50_000)];
    const report = measure(
      new Story(A)
        .tell(1, { path: "a.jpg", content: a })
        .tell(2, { path: "a.jpg", after: [1], content: b })
        .tell(3, { path: "a.jpg", after: [2], content: a })
        .tell(4, { path: "a.jpg", after: [3], content: c }),
    );
    expect(versions(report, A)).toEqual([
      "50 current",
      "0 old",
      "30 old",
      "20 old",
    ]);
  });

  test("a pack that the server lost takes nothing", () => {
    const journal = journalOf(
      new Story(A)
        .tell(1, { path: "a.jpg", content: photo(20_000) })
        .tell(2, { path: "a.jpg", after: [1], content: photo(30_000) }),
    );
    const [first] = journal.commits.values();
    const [[lost]] = first!.body.changes[0]!.chunks as [Chunk];
    const report = measureStorage(journal, (packId) => packId === lost);
    expect(versions(report, A)).toEqual(["30 current", "0 old"]);
  });
});

describe("the folders", () => {
  test("a folder adds up what it contains", () => {
    const { root } = measure(
      new Story(A)
        .tell(1, { path: "Photos/2026/a.jpg", content: photo(20_000) })
        .tell(2, {
          path: "Photos/2026/a.jpg",
          after: [1],
          content: photo(30_000),
        }),
      new Story(B).tell(3, { path: "Photos/b.jpg", content: photo(50_000) }),
      new Story().tell(4, { path: "note.md", content: "text" }),
    );
    const check = (node: StorageNode): void => {
      if (node.kind !== "file") {
        for (const child of node.children) {
          check(child);
        }
        const sum = (read: (child: StorageNode) => number): number =>
          node.children.reduce((total, child) => total + read(child), 0);
        expect(weightOf(node)).toBe(sum(weightOf));
        expect(node.files).toBe(sum(({ files }) => files));
        expect(node.versions).toBe(sum((child) => child.versions));
      }
    };
    check(root);
    expect(root).toMatchObject({ kind: "vault", files: 3, versions: 4 });
    expect(find(root, "Photos")).toMatchObject({ kind: "folder", files: 2 });
    expect(find(root, "Photos", "2026")).toMatchObject({
      key: "Photos/2026/",
      folder: "Photos",
      versions: 2,
    });
  });

  test("the deleted files are together, and tell where they were", () => {
    const { root } = measure(
      new Story(A)
        .tell(1, { path: "Old/a.jpg", content: photo(20_000) })
        .tell(2, { path: "Old/a.jpg", after: [1], content: null }),
      new Story(B).tell(3, { path: "b.jpg", content: photo(30_000) }),
    );
    expect(root.children.map(({ kind }) => kind)).toEqual(["deleted", "file"]);
    const [deleted] = root.children;
    expect(deleted!.children).toMatchObject([
      { key: A, kind: "file", name: "a.jpg", folder: "Old", versions: 2 },
    ]);
    expect(root.size.deleted).toBe(weightOf(deleted!));
    expect(root.size.old).toBe(0);
  });

  test("a duplicate that the sync removed is not a deleted file", () => {
    const { root, versionsOf } = measure(
      new Story(A).tell(1, { path: "In/a.jpg", content: photo(20_000) }),
      new Story(B)
        .tell(2, { path: "In/a.jpg", content: photo(20_000) })
        .tell(3, {
          path: "In/a.jpg",
          after: [2],
          content: null,
          more: { origin: "dedupe", counterpart: A },
        }),
    );
    expect(root.size.deleted).toBe(0);
    expect(root.children.map(({ kind, files }) => [kind, files])).toEqual([
      ["folder", 1],
      ["duplicates", 1],
    ]);
    expect(root.children[1]!.children).toMatchObject([
      { key: B, name: "a.jpg", folder: "In", versions: 2 },
    ]);
    expect(versionsOf(B).map(({ part }) => part)).toEqual(["old", "old"]);
  });

  test("an empty history has no size", () => {
    expect(measure().root).toMatchObject({
      size: { current: 0, old: 0, deleted: 0 },
      files: 0,
      versions: 0,
      children: [],
    });
  });
});

describe("the size of a pack", () => {
  test("a text counts for about what it takes once compressed", async () => {
    const text = readFileSync("docs/format.md", "utf8");
    const { contentBits } = await vaultKeys();
    const total = (path: string, content: Uint8Array): number =>
      weightOf(measure(new Story(A).tell(1, { path, content })).root);
    for (const length of [500, 2000, 8000, text.length]) {
      const content = utf8(text.slice(0, length));
      const sealed = await sealPack(contentBits, A, content, true, "record");
      // Only the pack differs: a file with another extension is not compressed.
      const saved = total("a.zip", content) - total("a.txt", content);
      const envelope = 42;
      const ratio = (content.length - saved + envelope) / sealed.length;
      expect(ratio).toBeGreaterThan(0.8);
      expect(ratio).toBeLessThan(1.2);
    }
  });
});
