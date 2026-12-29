import type {
  ConflictAction,
  OpenConflict,
  UserRequest,
  VersionInfo,
  VersionKind,
} from "../contracts.js";
import { commitTime } from "../format/commit.js";
import { compare, lastOf, sameState, type VersionNode } from "./graph.js";
import type { Journal } from "./journal.js";

/**
 * A commit, for the journal screen.
 */
export interface CommitInfo {
  /**
   * The key that names the commit.
   */
  commit: string;

  /**
   * The time in milliseconds.
   */
  at: number;

  /**
   * The name of the device.
   */
  device: string;

  /**
   * The versions that the commit holds, by path.
   */
  versions: VersionInfo[];
}

/**
 * Get the nature of a version.
 *
 * @param node The version.
 * @param before The version it replaces, if any.
 * @returns What the user would call it.
 */
function kindOf(
  node: VersionNode,
  before: VersionNode | undefined,
): VersionKind {
  const { origin } = node.versions[0]!.change;
  if (node.state.hash === null) {
    return "deleted";
  }
  if (origin === "conflict-copy" || origin === "collision") {
    return "conflict";
  }
  if (origin === "merge") {
    return "merged";
  }
  if (origin === "restore" || before?.state.hash === null) {
    return "restored";
  }
  if (!before) {
    return "created";
  }
  return before.state.hash === node.state.hash &&
    before.state.path !== node.state.path
    ? "renamed"
    : "modified";
}

/**
 * Describe a version.
 *
 * @param journal The received commits.
 * @param file The file identifier.
 * @param node The version.
 * @returns What the screens show.
 */
function describe(
  journal: Journal,
  file: string,
  node: VersionNode,
): VersionInfo {
  const graph = journal.graph(file)!;
  const parents = node.parents
    .map((id) => graph.nodes.get(id)!)
    .sort((a, b) => compare(a.id, b.id));
  const before = parents[parents.length - 1];
  const size = node.versions[0]!.change.size ?? 0;
  return {
    commit: node.id,
    file,
    path: node.state.path,
    ...(before && before.state.path !== node.state.path
      ? { oldPath: before.state.path }
      : {}),
    at: commitTime(node.id),
    device: journal.commits.get(node.id)!.body.device.name,
    kind: kindOf(node, before),
    size,
    sizeDelta: size - (before?.versions[0]!.change.size ?? 0),
    hash: node.state.hash,
    previous: before?.id ?? null,
  };
}

/**
 * Get the versions of a file, the most recent first.
 *
 * @param journal The received commits.
 * @param file The file identifier.
 * @returns The versions, renames included.
 */
export function fileHistory(journal: Journal, file: string): VersionInfo[] {
  const graph = journal.graph(file);
  return graph
    ? [...graph.nodes.values()]
        .filter((node) => node.versions[0]!.change.refused === undefined)
        .map((node) => describe(journal, file, node))
        .reverse()
    : [];
}

/**
 * Get the commits of the vault, the most recent first.
 *
 * @param journal The received commits.
 * @param limit The largest number of commits.
 * @param before The commit to start after, for the next page.
 * @returns The commits.
 */
export function vaultHistory(
  journal: Journal,
  limit: number,
  before?: string,
): CommitInfo[] {
  return (
    [...journal.commits.keys()]
      .filter((key) => before === undefined || key < before)
      // A part of a large file is not a change that the user made.
      .filter((key) => journal.commits.get(key)!.body.changes.length > 0)
      .sort((a, b) => compare(b, a))
      .slice(0, limit)
      .map((key) => {
        const { body } = journal.commits.get(key)!;
        return {
          commit: key,
          at: body.at,
          device: body.device.name,
          versions: body.changes
            .filter((change) => change.refused === undefined)
            .map((change) =>
              describe(
                journal,
                change.file,
                journal.graph(change.file)!.node(key)!,
              ),
            )
            .sort((a, b) => compare(a.path, b.path)),
        };
      })
  );
}

/**
 * Get the deleted files, the last deleted first.
 *
 * @param journal The received commits.
 * @returns The last living version of each one, with the date and the device
 *   of its deletion.
 */
export function deletedFiles(journal: Journal): VersionInfo[] {
  const files: VersionInfo[] = [];
  for (const file of journal.fileIds()) {
    const graph = journal.graph(file)!;
    const groups = graph.groups();
    const head = lastOf(groups[groups.length - 1]!);
    if (groups.length !== 1 || head.state.hash !== null) {
      continue;
    }
    // A duplicate that was removed is not a file that the user lost.
    if (head.versions[0]!.change.origin === "dedupe") {
      continue;
    }
    const alive = [...graph.ancestors(head.id)]
      .map((id) => graph.nodes.get(id)!)
      .filter((node) => node.state.hash !== null)
      .sort((a, b) => compare(b.id, a.id))[0];
    if (alive) {
      const { at, device } = describe(journal, file, head);
      files.push({ ...describe(journal, file, alive), at, device });
    }
  }
  return files.sort((a, b) => b.at - a.at || compare(a.path, b.path));
}

/**
 * Get the conflicts that wait for a decision.
 *
 * A conflict closes when its copy is modified, renamed or deleted.
 *
 * @param journal The received commits.
 * @param requests What the user asked for and is not done yet.
 * @returns The conflicts, by path of the copy.
 */
export function openConflicts(
  journal: Journal,
  requests: Iterable<UserRequest> = [],
): OpenConflict[] {
  const conflicts: OpenConflict[] = [];
  const answers = new Map<string, ConflictAction>();
  for (const request of requests) {
    if (request.kind === "resolve") {
      answers.set(request.copy, request.action);
    }
  }
  for (const copy of journal.fileIds()) {
    const groups = journal.graph(copy)!.groups();
    const head = lastOf(groups[groups.length - 1]!);
    const { origin, counterpart } = head.versions[0]!.change;
    if (
      head.state.hash === null ||
      counterpart === undefined ||
      (origin !== "conflict-copy" && origin !== "collision")
    ) {
      continue;
    }
    const others = journal.graph(counterpart)?.groups() ?? [];
    const original = others[others.length - 1]?.state;
    conflicts.push({
      copy,
      copyPath: head.state.path,
      original: counterpart,
      originalPath:
        original === undefined || original.hash === null ? null : original.path,
      commit: head.id,
      answer: answers.get(copy) ?? null,
    });
  }
  return conflicts.sort((a, b) => compare(a.copyPath, b.copyPath));
}

/**
 * Get the file that has a path.
 *
 * @param journal The received commits.
 * @param path The path to look for.
 * @returns The file identifier, or `null` when no living file has it.
 */
export function fileAt(journal: Journal, path: string): string | null {
  return (
    journal.filesAt(path).find((file) =>
      journal
        .graph(file)!
        .groups()
        .some(
          (group) =>
            sameState(group.state, { path, hash: group.state.hash }) &&
            group.state.hash !== null,
        ),
    ) ?? null
  );
}
