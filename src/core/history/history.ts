import type { Change } from "../format/commit.js";

/**
 * A version of a file: one commit and one file identifier.
 */
export interface Version {
  /**
   * The commit key.
   */
  commit: string;

  /**
   * The file identifier.
   */
  file: string;

  /**
   * The change of this version.
   */
  change: Change;
}

/**
 * The state of a version: path, deletion and content hash.
 */
export interface State {
  /**
   * The vault-relative path.
   */
  path: string;

  /**
   * Whether the version deletes the file.
   */
  deleted: boolean;

  /**
   * The content hash, or `null` when deleted.
   */
  hash: string | null;
}

/**
 * Get the state of a change.
 *
 * @param change The change to inspect.
 * @returns The state of the change.
 */
export function stateOf(change: Change): State {
  return {
    path: change.path,
    deleted: change.deleted === true,
    hash: change.deleted === true ? null : (change.hash ?? null),
  };
}

/**
 * Determine if two states are equal.
 *
 * @param a The first state to compare.
 * @param b The second state to compare.
 * @returns Whether the states match.
 */
export function sameState(a: State, b: State): boolean {
  return a.path === b.path && a.deleted === b.deleted && a.hash === b.hash;
}

/**
 * The key of a version, for ordering and identity.
 *
 * @param version The version to inspect.
 * @returns The commit key.
 */
export function versionKey(version: Version): string {
  return version.commit;
}

/**
 * Group versions that are twins: same state and same parent set.
 *
 * @param versions The versions of one file.
 * @returns The twin groups, sorted by their smallest key.
 */
export function twinGroups(versions: Version[]): Version[][] {
  const groups = new Map<string, Version[]>();
  for (const version of versions) {
    const state = stateOf(version.change);
    const key = JSON.stringify([
      state.path,
      state.deleted,
      state.hash,
      [...version.change.parents].sort(),
    ]);
    const group = groups.get(key);
    if (group) {
      group.push(version);
    } else {
      groups.set(key, [version]);
    }
  }
  return [...groups.values()]
    .map((group) =>
      [...group].sort((a, b) => versionKey(a).localeCompare(versionKey(b))),
    )
    .sort((a, b) => versionKey(a[0]!).localeCompare(versionKey(b[0]!)));
}

/**
 * The representative of a twin group: its smallest key.
 *
 * @param group The twin group.
 * @returns The version with the smallest commit key.
 */
export function representative(group: Version[]): Version {
  return group.reduce((best, version) =>
    versionKey(version) < versionKey(best) ? version : best,
  );
}

/**
 * The heads of a file: versions cited by no other version.
 *
 * @param versions The versions of one file.
 * @returns The head versions, twins merged.
 */
export function heads(versions: Version[]): Version[] {
  const cited = new Set<string>();
  for (const version of versions) {
    for (const parent of version.change.parents) {
      cited.add(parent);
    }
  }
  const free = versions.filter((version) => !cited.has(version.commit));
  return twinGroups(free).map(representative);
}

/**
 * The ancestors of a version, including itself.
 *
 * @param versions The versions of one file, keyed by commit.
 * @param version The version to inspect.
 * @returns The ancestor versions.
 */
export function ancestors(
  versions: Map<string, Version>,
  version: Version,
): Set<string> {
  const seen = new Set<string>();
  const stack = [version.commit];
  while (stack.length > 0) {
    const key = stack.pop()!;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const parent = versions.get(key);
    if (parent) {
      stack.push(...parent.change.parents);
    }
  }
  return seen;
}

/**
 * Determine if a version descends from another.
 *
 * @param versions The versions of one file, keyed by commit.
 * @param version The version to inspect.
 * @param ancestor The candidate ancestor key.
 * @returns Whether the version descends from the ancestor.
 */
export function descendsFrom(
  versions: Map<string, Version>,
  version: Version,
  ancestor: string,
): boolean {
  return ancestors(versions, version).has(ancestor);
}

/**
 * The common ancestor of two versions.
 *
 * @param versions The versions of one file, keyed by commit.
 * @param a The first version.
 * @param b The second version to compare.
 * @returns The common ancestor, or `null` when there is none.
 */
export function commonAncestor(
  versions: Map<string, Version>,
  a: Version,
  b: Version,
): Version | null {
  const common = [...ancestors(versions, a)].filter((key) =>
    ancestors(versions, b).has(key),
  );
  const maximal = common.filter(
    (key) =>
      !common.some(
        (other) =>
          other !== key &&
          versions.get(other) !== undefined &&
          ancestors(versions, versions.get(other)!).has(key),
      ),
  );
  if (maximal.length === 0) {
    return null;
  }
  maximal.sort();
  // Several maximal common ancestors: merge them recursively in key order.
  // A merge with conflicts keeps the lines of the larger key.
  let winner = versions.get(maximal[0]!)!;
  for (const key of maximal.slice(1)) {
    const other = versions.get(key)!;
    const merged = mergeStates(
      stateOf(winner.change),
      stateOf(other.change),
      null,
    );
    winner = {
      commit: key,
      file: winner.file,
      change: {
        file: winner.change.file,
        parents: [winner.commit, other.commit],
        path: merged.state.path,
        ...(merged.state.deleted
          ? { deleted: true as const }
          : { hash: merged.state.hash ?? "", size: 0, chunks: [] }),
        origin: "merge",
      },
    };
  }
  return winner;
}

/**
 * Merge the states of two versions against a common ancestor.
 *
 * @param a The version with the smaller key.
 * @param b The version with the larger key.
 * @param ancestor The common ancestor, or `null`.
 * @returns The merged state and whether a conflict remains.
 */
export function mergeStates(
  a: State,
  b: State,
  ancestor: State | null,
): { state: State; conflict: boolean } {
  if (a.deleted && b.deleted) {
    return { state: a, conflict: false };
  }
  if (a.deleted || b.deleted) {
    const live = a.deleted ? b : a;
    if (ancestor === null) {
      return { state: live, conflict: false };
    }
    if (sameState(live, ancestor)) {
      return { state: { ...live, deleted: true, hash: null }, conflict: false };
    }
    return { state: live, conflict: false };
  }
  const path =
    a.path === b.path
      ? a.path
      : ancestor === null
        ? b.path
        : a.path === ancestor.path
          ? b.path
          : b.path === ancestor.path
            ? a.path
            : b.path;
  if (a.hash === b.hash) {
    return { state: { path, deleted: false, hash: a.hash }, conflict: false };
  }
  if (ancestor === null) {
    return { state: { path, deleted: false, hash: b.hash }, conflict: true };
  }
  if (a.hash === ancestor.hash) {
    return { state: { path, deleted: false, hash: b.hash }, conflict: false };
  }
  if (b.hash === ancestor.hash) {
    return { state: { path, deleted: false, hash: a.hash }, conflict: false };
  }
  return { state: { path, deleted: false, hash: b.hash }, conflict: true };
}
