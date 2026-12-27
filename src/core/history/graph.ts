import type { ReadChange } from "../format/commit.js";

/**
 * A version of a file: the change that one commit holds for it.
 */
export interface Version {
  /**
   * The key of the commit.
   */
  commit: string;

  /**
   * The change, as it was read.
   */
  change: ReadChange;
}

/**
 * The state that a version gives to its file.
 */
export interface FileState {
  /**
   * The path of the file, also kept for a deletion.
   */
  path: string;

  /**
   * The SHA-256 of the content, or `null` when the file is deleted.
   */
  hash: string | null;
}

/**
 * A version of a file, with the versions that say the same thing.
 *
 * Twins have the same state and the same parents. Two devices that merge the
 * same heads produce twins, and everything counts them as a single version.
 */
export interface VersionNode {
  /**
   * The smallest commit key of the twins.
   */
  id: string;

  /**
   * The twins, by commit key.
   */
  versions: Version[];

  /**
   * The state that every twin gives to the file.
   */
  state: FileState;

  /**
   * The identifiers of the nodes that this one replaces.
   */
  parents: string[];

  /**
   * The parent commits that are not in the graph.
   */
  missing: string[];
}

/**
 * The heads of a file that have the same state: there is nothing to merge.
 */
export interface HeadGroup {
  /**
   * The state that the heads share.
   */
  state: FileState;

  /**
   * The heads, by identifier.
   */
  nodes: VersionNode[];
}

/**
 * Compare two strings by their code units.
 *
 * @param a The first string.
 * @param b The second string.
 * @returns A negative, null or positive number.
 */
export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Get the state that a change gives to its file.
 *
 * @param change The change to read.
 * @returns The path, and the content unless the file is deleted.
 */
export function stateOf(change: ReadChange): FileState {
  return {
    path: change.path,
    hash: change.deleted === true ? null : (change.hash ?? null),
  };
}

/**
 * Determine if two states are the same.
 *
 * Two deletions are the same whatever the path that the file had.
 *
 * @param a The first state.
 * @param b The second state.
 * @returns Whether nothing distinguishes them.
 */
export function sameState(a: FileState, b: FileState): boolean {
  return a.hash === b.hash && (a.hash === null || a.path === b.path);
}

/**
 * The history of one file, as a graph of versions.
 */
export class FileGraph {
  /**
   * The nodes, by identifier, parents before children.
   */
  readonly nodes = new Map<string, VersionNode>();

  /**
   * The node of each commit.
   */
  private readonly byCommit = new Map<string, VersionNode>();

  /**
   * The identifiers of the nodes that a later one replaces.
   */
  private readonly cited = new Set<string>();

  /**
   * The groups of heads, once computed.
   */
  private grouped?: HeadGroup[];

  /**
   * The missing commits, once computed.
   */
  private missing?: string[];

  /**
   * The ancestors already computed, by node.
   */
  private readonly ancestry = new Map<string, Set<string>>();

  /**
   * Create a new file graph instance.
   *
   * @param versions The versions of one file, in any order.
   */
  constructor(readonly versions: readonly Version[]) {
    const twins = new Map<string, VersionNode>();
    // A parent always has a smaller key: reading by key sees parents first.
    for (const version of [...versions].sort((a, b) =>
      compare(a.commit, b.commit),
    )) {
      const parents = new Set<string>();
      const missing = new Set<string>();
      for (const parent of version.change.parents) {
        const node = this.byCommit.get(parent);
        if (node) {
          parents.add(node.id);
        } else {
          missing.add(parent);
        }
      }
      const state = stateOf(version.change);
      const identity = JSON.stringify([
        state.path,
        state.hash,
        version.change.refused ?? "",
        [...parents].sort(compare),
        [...missing].sort(compare),
      ]);
      const twin = twins.get(identity);
      if (twin) {
        twin.versions.push(version);
        this.byCommit.set(version.commit, twin);
        continue;
      }
      const node: VersionNode = {
        id: version.commit,
        versions: [version],
        state,
        parents: [...parents],
        missing: [...missing],
      };
      twins.set(identity, node);
      this.nodes.set(node.id, node);
      this.byCommit.set(version.commit, node);
      for (const parent of parents) {
        this.cited.add(parent);
      }
    }
  }

  /**
   * Get the node that holds the version of a commit.
   *
   * @param commit The commit key.
   * @returns The node, or `undefined` when the commit has no such version.
   */
  node(commit: string): VersionNode | undefined {
    return this.byCommit.get(commit);
  }

  /**
   * Get the first version of the file.
   *
   * @returns The node with the smallest key.
   */
  first(): VersionNode {
    return this.nodes.values().next().value!;
  }

  /**
   * Get every head: the nodes that no other one replaces.
   *
   * @returns The heads, by identifier.
   */
  heads(): VersionNode[] {
    return [...this.nodes.values()].filter((node) => !this.cited.has(node.id));
  }

  /**
   * Get the heads that count, grouped by state.
   *
   * Two merges of the same heads with different results come from two versions
   * of the merge code. The one with the largest key wins, without a new merge.
   *
   * @returns The groups, by the largest identifier that each one holds.
   */
  groups(): HeadGroup[] {
    return (this.grouped ??= this.computeGroups());
  }

  /**
   * Compute the groups of heads.
   *
   * @returns The groups, by the largest identifier that each one holds.
   */
  private computeGroups(): HeadGroup[] {
    const merges = new Map<string, VersionNode>();
    const kept: VersionNode[] = [];
    for (const head of this.heads()) {
      if (head.versions[0]!.change.origin !== "merge") {
        kept.push(head);
        continue;
      }
      merges.set(JSON.stringify([...head.parents].sort(compare)), head);
    }
    kept.push(...merges.values());
    kept.sort((a, b) => compare(a.id, b.id));
    const groups: HeadGroup[] = [];
    for (const head of kept) {
      const group = groups.find((other) => sameState(other.state, head.state));
      if (group) {
        group.nodes.push(head);
      } else {
        groups.push({ state: head.state, nodes: [head] });
      }
    }
    return groups.sort((a, b) => compare(lastOf(a).id, lastOf(b).id));
  }

  /**
   * Get the ancestors of a node, itself included.
   *
   * @param id The node to start from.
   * @returns The identifiers of the nodes.
   */
  ancestors(id: string): Set<string> {
    const known = this.ancestry.get(id);
    if (known) {
      return known;
    }
    const seen = new Set<string>();
    const stack = [id];
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (!seen.has(next)) {
        seen.add(next);
        stack.push(...this.nodes.get(next)!.parents);
      }
    }
    this.ancestry.set(id, seen);
    return seen;
  }

  /**
   * Determine if a node comes after another one.
   *
   * @param node The node that may be the later one.
   * @param other The node that may be the earlier one.
   * @returns Whether the first one is a strict descendant of the second one.
   */
  descends(node: VersionNode, other: VersionNode): boolean {
    return node.id !== other.id && this.ancestors(node.id).has(other.id);
  }

  /**
   * Get the maximal common ancestors of two sets of nodes.
   *
   * @param left The nodes on one side, with all their ancestors.
   * @param right The nodes on the other side, with all their ancestors.
   * @returns The common ancestors that no other one descends from, by key.
   */
  commonAncestors(left: Set<string>, right: Set<string>): VersionNode[] {
    const common = [...left].filter((id) => right.has(id));
    const covered = new Set<string>();
    for (const id of common) {
      for (const parent of this.nodes.get(id)!.parents) {
        covered.add(parent);
      }
    }
    // Every ancestor of a common ancestor is common too: looking at the
    // direct parents is enough to drop the ones that are not maximal.
    return common
      .filter((id) => !covered.has(id))
      .sort(compare)
      .map((id) => this.nodes.get(id)!);
  }

  /**
   * Get the missing commits that make the history unusable.
   *
   * A missing commit is harmless once a later version was made on purpose to
   * replace both the known versions and the missing one.
   *
   * @returns The keys of the commits.
   */
  gaps(): string[] {
    return (this.missing ??= this.computeGaps());
  }

  /**
   * Compute the missing commits that make the history unusable.
   *
   * @returns The keys of the commits.
   */
  private computeGaps(): string[] {
    const citing = new Map<string, VersionNode[]>();
    for (const node of this.nodes.values()) {
      // The parents of a refused version prove nothing.
      if (node.versions[0]!.change.refused !== undefined) {
        continue;
      }
      for (const key of node.missing) {
        citing.set(key, [...(citing.get(key) ?? []), node]);
      }
    }
    const gaps: string[] = [];
    for (const [key, nodes] of citing) {
      const repaired = nodes.every((node) =>
        nodes.some(
          (other) => this.descends(other, node) || this.descends(node, other),
        ),
      );
      if (!repaired) {
        gaps.push(key);
      }
    }
    return gaps.sort(compare);
  }

  /**
   * Get the same history with one more version.
   *
   * @param version The version to add.
   * @returns The new graph.
   */
  with(version: Version): FileGraph {
    return new FileGraph([...this.versions, version]);
  }
}

/**
 * Get the head of a group that represents it for every device.
 *
 * @param group The heads with the same state.
 * @returns The head with the largest key.
 */
export function lastOf(group: HeadGroup): VersionNode {
  return group.nodes[group.nodes.length - 1]!;
}
