import type { Change } from "../format/commit.js";
import {
  descendsFrom,
  heads,
  sameState,
  stateOf,
  type Version,
} from "../history/history.js";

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
 * The content to write on disk, when the plan advances or merges.
 */
export interface WriteRequest {
  /**
   * The path to write.
   */
  path: string;

  /**
   * The content hash expected after writing.
   */
  hash: string;
}

/**
 * The plan of one tracked file.
 */
export interface FilePlan {
  /**
   * The file identifier.
   */
  file: string;

  /**
   * The local version `L` to send, when any.
   */
  local?: Change;

  /**
   * The merge version `M` to send, when any.
   */
  merge?: Change;

  /**
   * The state to write on disk, when any.
   */
  write?: WriteRequest;

  /**
   * Whether to delete the file on disk.
   */
  delete?: boolean;

  /**
   * Whether the base advances to a known version.
   */
  adopt?: string;
}

/**
 * Plan one tracked file from its disk entry and journal versions.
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
): FilePlan {
  const headList = heads(all);
  const disk = {
    path: entry.path,
    deleted: entry.hash === null,
    hash: entry.hash,
  };
  const baseVersion = entry.base ? versions.get(entry.base) : undefined;
  if (!baseVersion) {
    if (entry.hash === null) {
      return { file: entry.file };
    }
    return {
      file: entry.file,
      local: {
        file: entry.file,
        parents: [],
        path: entry.path,
        hash: entry.hash,
        size: entry.size,
        chunks: [],
        origin: "edit",
      },
    };
  }
  const base = stateOf(baseVersion.change);
  const sameAsBase = sameState(disk, base);
  const sameStateHeads = headList.filter((head) =>
    sameState(stateOf(head.change), base),
  );
  if (sameAsBase) {
    if (headList.length === 1 && headList[0]?.commit === entry.base) {
      return { file: entry.file };
    }
    if (headList.length === 1 && headList[0]) {
      const head = headList[0];
      if (descendsFrom(versions, head, entry.base!)) {
        return {
          file: entry.file,
          write: { path: head.change.path, hash: head.change.hash ?? "" },
        };
      }
    }
    if (headList.length > 1) {
      return {
        file: entry.file,
        merge: {
          file: entry.file,
          parents: headList.map((head) => head.commit),
          path: headList[headList.length - 1]!.change.path,
          hash: headList[headList.length - 1]!.change.hash ?? "",
          size: 0,
          chunks: [],
          origin: "merge",
        },
      };
    }
    return { file: entry.file };
  }
  if (disk.deleted) {
    return {
      file: entry.file,
      local: {
        file: entry.file,
        parents: headList.map((head) => head.commit),
        path: entry.path,
        deleted: true,
        origin: "edit",
      },
    };
  }
  const local: Change = {
    file: entry.file,
    parents: [
      entry.base!,
      ...sameStateHeads
        .filter((head) => head.commit !== entry.base)
        .map((head) => head.commit),
    ],
    path: entry.path,
    hash: entry.hash!,
    size: entry.size,
    chunks: [],
    origin: "edit",
  };
  if (headList.length <= sameStateHeads.length) {
    return { file: entry.file, local };
  }
  return {
    file: entry.file,
    local,
    merge: {
      file: entry.file,
      parents: headList.map((head) => head.commit),
      path: entry.path,
      hash: entry.hash!,
      size: entry.size,
      chunks: [],
      origin: "merge",
    },
  };
}
