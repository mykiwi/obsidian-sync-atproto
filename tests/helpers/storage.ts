import type { MirrorCommit } from "../../src/core/contracts.js";
import { Journal } from "../../src/core/history/journal.js";
import {
  measureStorage,
  type StorageNode,
  type StorageReport,
} from "../../src/core/history/storage.js";
import { hashOf, keyAt } from "./story.js";

/**
 * The bytes in the largest unit of these tests.
 */
export const MEGABYTE = 1024 * 1024;

/**
 * A file, as its path then the size of its versions, the oldest first. Instead
 * of a size, a deletion is `null`, or `"dedupe"` when the sync removed a
 * duplicate.
 */
export type StoredFile = [
  path: string,
  ...versions: (number | "dedupe" | null)[],
];

/**
 * Add up what something takes, whatever the reason.
 *
 * @param node The file or the folder.
 * @returns The bytes.
 */
export function weightOf({ size }: StorageNode): number {
  return size.current + size.old + size.deleted;
}

/**
 * Write the history of some files, whose contents are all different.
 *
 * Every version has its own commit and its own blob, one minute after the
 * other, so that each one takes what the test says and a few hundred bytes.
 *
 * @param files The files, in the order of their first version.
 * @returns What a device that received this history knows.
 */
export function journalOf(...files: StoredFile[]): Journal {
  const journal = new Journal();
  let at = Date.UTC(2026, 11, 20, 12);
  files.forEach(([path, ...versions], index) => {
    const file = index.toString(16).padStart(32, "0");
    let parents: string[] = [];
    for (const size of versions) {
      at += 60_000;
      const key = keyAt(at);
      const packId = hashOf(key).slice(0, 32);
      const commit: MirrorCommit = {
        key,
        cid: key,
        blobs: [],
        body: {
          v: 1,
          device: { id: "00".repeat(8), name: "Laptop" },
          at,
          changes: [{ file, parents, path, deleted: true }],
        },
      };
      if (size === "dedupe") {
        commit.body.changes[0]!.origin = size;
      } else if (size !== null) {
        commit.blobs.push({ cid: packId, mimeType: "", size });
        commit.body.blobPacks = { [packId]: 0 };
        commit.body.changes = [
          {
            file,
            parents,
            path,
            hash: hashOf(packId),
            size,
            chunks: [[packId, 0, size]],
          },
        ];
      }
      journal.add(commit);
      parents = [key];
    }
  });
  return journal;
}

/**
 * Measure the history of some files.
 *
 * @param files The files, as `journalOf` takes them.
 * @returns What the settings show.
 */
export function reportOf(...files: StoredFile[]): StorageReport {
  return measureStorage(journalOf(...files));
}
