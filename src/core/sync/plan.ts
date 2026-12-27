import type { IndexEntry } from "../contracts.js";
import type { Change, Origin } from "../format/commit.js";
import { conflictPath } from "../format/paths.js";
import {
  compare,
  type FileGraph,
  type FileState,
  type HeadGroup,
  sameState,
  type VersionNode,
} from "../history/graph.js";
import { type Contents, mergeHeads } from "../history/merge.js";
import type { DiskFile } from "./scan.js";

/**
 * Where the content of a new version comes from.
 *
 * - `disk`: a local file, read when the batch is built.
 * - `known`: a content that the journal already has.
 * - `text`: the result of a merge.
 */
export type Source =
  | { kind: "disk"; localPath: string }
  | { kind: "known" }
  | { kind: "text"; text: string };

/**
 * A version to send.
 */
export interface Draft {
  /**
   * The file identifier.
   */
  file: string;

  /**
   * The commits that the version replaces.
   */
  parents: string[];

  /**
   * The path of the version.
   */
  path: string;

  /**
   * The content, or `null` for a deletion.
   */
  content: {
    hash: string;
    size: number;
    mtime?: number;
    source: Source;
  } | null;

  /**
   * What made the version.
   */
  origin: Origin;

  /**
   * The copies that a merge created.
   */
  conflicts?: Change["conflicts"];

  /**
   * The file that a copy comes from.
   */
  counterpart?: string;

  /**
   * The index entry once the version arrived, for a version that the disk
   * already has. `null` forgets the file.
   */
  entry?: IndexEntry | null;
}

/**
 * The versions to send together: the ones of the disk first, then the ones
 * computed from them.
 */
export interface Unit {
  /**
   * The versions that record what the disk has.
   */
  local: Draft[];

  /**
   * The versions computed from the journal and from the local ones.
   */
  computed: Draft[];

  /**
   * The user requests that the unit carries out.
   */
  requests: string[];
}

/**
 * The commit keys reserved for the next batch.
 */
export interface ReservedKeys {
  /**
   * The commit of the versions that the disk has.
   */
  local: string;

  /**
   * The commit of the computed versions, which comes after.
   */
  computed: string;
}

/**
 * What the plan of one file needs to know.
 */
export interface FileInput {
  /**
   * The index entry of the file.
   */
  entry: IndexEntry;

  /**
   * The file on the disk, or `null` when the user deleted it.
   */
  disk: DiskFile | null;

  /**
   * The path that the version of the disk would have.
   */
  path: string;

  /**
   * The history of the file.
   */
  graph: FileGraph;

  /**
   * Indicates if a pack that holds the content was lost.
   */
  contentLost: boolean;

  /**
   * The commit keys of the next batch.
   */
  keys: ReservedKeys;

  /**
   * The contents loaded so far.
   */
  contents: Contents;
}

/**
 * What to do with one file.
 */
export interface FilePlan {
  /**
   * The index entry to record right away, when the disk already has a later
   * version. `null` forgets the file.
   */
  adopt?: IndexEntry | null;

  /**
   * The version that records what the disk has.
   */
  local?: Draft;

  /**
   * The history of the file, with the version of the disk.
   */
  graph: FileGraph;
}

/**
 * Get the commits that a new version replaces.
 *
 * @param nodes The versions to replace.
 * @returns The commit keys, without duplicates.
 */
export function parentsOf(nodes: Iterable<VersionNode>): string[] {
  return [...new Set([...nodes].map((node) => node.id))].sort(compare);
}

/**
 * Get the change of a draft, for a graph that includes it.
 *
 * @param draft The version to send.
 * @returns The change, whose chunks are not known yet.
 */
export function toChange(draft: Draft): Change {
  return {
    file: draft.file,
    parents: draft.parents,
    path: draft.path,
    origin: draft.origin,
    ...(draft.content === null
      ? { deleted: true as const }
      : {
          hash: draft.content.hash,
          size: draft.content.size,
          chunks: [],
          ...(draft.content.mtime === undefined
            ? {}
            : { mtime: draft.content.mtime }),
        }),
    ...(draft.conflicts ? { conflicts: draft.conflicts } : {}),
    ...(draft.counterpart === undefined
      ? {}
      : { counterpart: draft.counterpart }),
  };
}

/**
 * Determine if two versions are results of the same merge.
 *
 * Two devices that do not know the same contents may merge differently. One
 * result replaces the other without being its descendant.
 *
 * @param a The first version.
 * @param b The second version.
 * @returns Whether both merge the same versions.
 */
function isSameMerge(a: VersionNode, b: VersionNode): boolean {
  const key = ({ parents }: VersionNode): string =>
    [...parents].sort(compare).join();
  return (
    [a, b].every(({ versions }) => versions[0]!.change.origin === "merge") &&
    key(a) === key(b)
  );
}

/**
 * Determine if one of the heads of a group replaces a version.
 *
 * @param graph The history of the file.
 * @param group The heads with the same state.
 * @param base The version that may be replaced.
 * @returns The head to go to, or `null` when none replaces it.
 */
export function advanceTo(
  graph: FileGraph,
  group: HeadGroup,
  base: VersionNode,
): VersionNode | null {
  const later = group.nodes.filter((node) => graph.descends(node, base));
  if (later.length > 0) {
    return later[later.length - 1]!;
  }
  return (
    group.nodes.find((node) => node.id > base.id && isSameMerge(node, base)) ??
    null
  );
}

/**
 * Plan a tracked file, from what the disk has.
 *
 * @param input The file, its history and the disk.
 * @returns The version to adopt, or the version to send.
 */
export function planTracked(input: FileInput): FilePlan {
  const { entry, disk, path, graph, keys } = input;
  const base = graph.node(entry.base!)!;
  const state: FileState = disk
    ? { path, hash: disk.hash }
    : { path: base.state.path, hash: null };

  // The disk may already have a later version.
  const later = [...graph.nodes.values()].filter(
    (node) => graph.descends(node, base) && sameState(node.state, state),
  );
  const newest = later[later.length - 1];
  if (newest) {
    return {
      graph,
      adopt: disk
        ? {
            file: entry.file,
            path: newest.state.path,
            localPath: disk.localPath,
            base: newest.id,
            hash: disk.hash,
            size: disk.size,
            mtime: disk.mtime,
          }
        : null,
    };
  }
  const changed = !sameState(state, base.state);
  if (!changed && !input.contentLost) {
    return { graph };
  }
  const equal = graph
    .heads()
    .filter(
      (head) => sameState(head.state, base.state) || isSameMerge(head, base),
    );
  const local: Draft = {
    file: entry.file,
    parents: parentsOf([base, ...equal]),
    path: state.path,
    content: disk
      ? {
          hash: disk.hash,
          size: disk.size,
          ...(disk.mtime < 0 ? {} : { mtime: disk.mtime }),
          source: { kind: "disk", localPath: disk.localPath },
        }
      : null,
    origin: "edit",
    entry: disk
      ? {
          file: entry.file,
          path: state.path,
          localPath: disk.localPath,
          base: keys.local,
          hash: disk.hash,
          size: disk.size,
          mtime: disk.mtime,
        }
      : null,
  };
  return {
    local,
    graph: graph.with({ commit: keys.local, change: toChange(local) }),
  };
}

/**
 * What gives its name to a conflict copy.
 */
export interface CopyNaming {
  /**
   * Compute the hidden identifier of a copy.
   *
   * @param value The value that every device computes the same way.
   * @returns The file identifier.
   */
  copyId(value: string): string;

  /**
   * Get the time and the device of a commit.
   *
   * @param commit The commit key.
   * @returns The time in milliseconds and the name of the device.
   */
  author(commit: string): { at: number; device: string };

  /**
   * Determine if a file is already in the journal.
   *
   * @param file The file identifier.
   * @returns Whether it has a version.
   */
  exists(file: string): boolean;
}

/**
 * Plan the merge of the heads of a file.
 *
 * @param file The file identifier.
 * @param graph The history of the file, local version included.
 * @param contents The contents loaded so far.
 * @param naming The names and identifiers of the copies.
 * @returns The merge first, then its conflict copies.
 *
 * @throws {NeedsContent} When a content has to be loaded first.
 */
export function planMerge(
  file: string,
  graph: FileGraph,
  contents: Contents,
  naming: CopyNaming,
): Draft[] {
  const { state, losers } = mergeHeads(graph, graph.groups(), contents);
  const conflicts: { loser: string; copy: string }[] = [];
  const copies: Draft[] = [];
  for (const loser of losers) {
    const copy = naming.copyId(`${file}:${loser.id}`);
    conflicts.push({ loser: loser.id, copy });
    if (naming.exists(copy)) {
      continue;
    }
    const { at, device } = naming.author(loser.id);
    copies.push({
      file: copy,
      parents: [],
      path: conflictPath(state.path, at, device, copy),
      content: contentOf(loser),
      origin: "conflict-copy",
      counterpart: file,
    });
  }
  const holder = graph
    .heads()
    .find((head) => state.hash !== null && head.state.hash === state.hash);
  const merge: Draft = {
    file,
    parents: parentsOf(graph.heads()),
    path: state.path,
    content: null,
    origin: "merge",
    ...(conflicts.length > 0 ? { conflicts } : {}),
  };
  if (state.text !== undefined) {
    merge.content = {
      hash: state.hash!,
      size: new TextEncoder().encode(state.text).length,
      source: { kind: "text", text: state.text },
    };
  } else if (state.hash !== null) {
    merge.content = contentOf(holder ?? holderOf(graph, state.hash));
  }
  return [merge, ...copies];
}

/**
 * Find a version that has a content.
 *
 * @param graph The history of the file.
 * @param hash The SHA-256 of the content.
 * @returns The first version that has it.
 */
function holderOf(graph: FileGraph, hash: string): VersionNode {
  return [...graph.nodes.values()].find((node) => node.state.hash === hash)!;
}

/**
 * Get the content of a version, to use it again in a new one.
 *
 * @param node The version, not a deletion.
 * @returns The content of a draft.
 */
export function contentOf(node: VersionNode): NonNullable<Draft["content"]> {
  const { hash, size, mtime } = node.versions[0]!.change;
  return {
    hash: hash!,
    size: size!,
    ...(mtime === undefined ? {} : { mtime }),
    source: { kind: "known" },
  };
}

/**
 * A live file, as it will be once everything planned is sent.
 */
export interface LiveFile {
  /**
   * The file identifier.
   */
  file: string;

  /**
   * The path and content that the file will have.
   */
  state: FileState;

  /**
   * The commit of its first version.
   */
  first: string;

  /**
   * The versions that a new one would replace.
   */
  heads: string[];

  /**
   * What a copy of the file would hold.
   */
  content: NonNullable<Draft["content"]>;
}

/**
 * Plan what to do with different files that have the same path.
 *
 * The file with the oldest first version keeps the path. The same content
 * twice leaves one file, and another content becomes a copy.
 *
 * @param files The live files at one path, at least two.
 * @param naming The names of the copies.
 * @returns The versions to send.
 */
export function planCollision(files: LiveFile[], naming: CopyNaming): Draft[] {
  const copyPath = ({ file, first, state }: LiveFile): string => {
    const { at, device } = naming.author(first);
    return conflictPath(state.path, at, device, file);
  };
  // A file that already has the name of its copy cannot get another one.
  const isNamed = (file: LiveFile): number =>
    copyPath(file) === file.state.path ? 0 : 1;
  const [kept, ...others] = [...files].sort(
    (a, b) =>
      isNamed(a) - isNamed(b) ||
      compare(a.first, b.first) ||
      compare(a.file, b.file),
  );
  return others.map((other): Draft => {
    if (other.state.hash === kept!.state.hash) {
      return {
        file: other.file,
        parents: other.heads,
        path: other.state.path,
        content: null,
        origin: "dedupe",
        counterpart: kept!.file,
      };
    }
    const { at, device } = naming.author(other.first);
    return {
      file: other.file,
      parents: other.heads,
      path: conflictPath(other.state.path, at, device, other.file),
      content: other.content,
      origin: "collision",
      counterpart: kept!.file,
    };
  });
}
