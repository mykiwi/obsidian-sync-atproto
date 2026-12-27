import type { Change } from "../format/commit.js";
import {
  descendsFrom,
  heads,
  stateOf,
  type Version,
} from "../history/history.js";
import type { Plan } from "../contracts.js";

/**
 * The disk state of a tracked file.
 */
export interface DiskEntry {
  /**
   * The file identifier.
   */
  file: string;

  /**
   * The base commit, or `null` when there is none.
   */
  base: string | null;

  /**
   * The path on disk.
   */
  path: string;

  /**
   * The content hash on disk, or `null` when absent.
   */
  hash: string | null;

  /**
   * The size on disk.
   */
  size: number;
}

/**
 * Plan one tracked file.
 *
 * @param entry The disk entry.
 * @param versions The versions of the file, keyed by commit.
 * @param all The versions of the file.
 * @returns The plan for the file.
 */
export function planFile(
  entry: DiskEntry,
  versions: Map<string, Version>,
  all: Version[],
): Plan {
  const headList = heads(all);
  const baseVersion = entry.base ? versions.get(entry.base) : undefined;
  const diskState = {
    path: entry.path,
    deleted: entry.hash === null,
    hash: entry.hash,
  };
  if (
    baseVersion &&
    entry.hash !== null &&
    entry.base !== null &&
    !diskState.deleted
  ) {
    const sameAsBase = stateOf(baseVersion.change).hash === entry.hash;
    if (
      sameAsBase &&
      headList.length === 1 &&
      headList[0]?.commit === entry.base
    ) {
      return { file: entry.file };
    }
    if (sameAsBase && headList.length === 1 && headList[0]) {
      const head = headList[0];
      if (descendsFrom(versions, head, entry.base)) {
        return {
          file: entry.file,
          writePath: head.change.path,
          writeBytes: undefined,
        };
      }
    }
    if (!sameAsBase) {
      const change: Change = {
        file: entry.file,
        parents: [
          entry.base,
          ...headList
            .filter((h) => h.commit !== entry.base)
            .map((h) => h.commit),
        ],
        path: entry.path,
        hash: entry.hash,
        size: entry.size,
        chunks: [],
        origin: "edit",
      };
      return { file: entry.file, change };
    }
  }
  if (entry.hash === null && baseVersion && entry.base !== null) {
    const change: Change = {
      file: entry.file,
      parents: [entry.base],
      path: entry.path,
      deleted: true,
      origin: "edit",
    };
    return { file: entry.file, change };
  }
  return { file: entry.file };
}
