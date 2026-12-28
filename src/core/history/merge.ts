import { sha256 } from "@noble/hashes/sha2.js";
import { hex, utf8 } from "../crypto/bytes.js";
import { isCompressible } from "../format/paths.js";
import { asText, mergeText } from "../merge/text.js";
import {
  type FileGraph,
  type FileState,
  type HeadGroup,
  lastOf,
  sameState,
  type VersionNode,
} from "./graph.js";

/**
 * The bytes of the contents that a merge reads, by SHA-256.
 *
 * A `null` stands for a content that nobody has anymore.
 */
export type Contents = ReadonlyMap<string, Uint8Array | null>;

/**
 * The signal that a merge needs contents that were not given.
 *
 * It lets the plan stay a pure function: the caller loads them and asks again.
 */
export class NeedsContent extends Error {
  /**
   * Create a new needs content instance.
   *
   * @param hashes The SHA-256 of the contents to load.
   */
  constructor(readonly hashes: string[]) {
    super("The merge needs contents that are not loaded.");
  }
}

/**
 * The result of a merge.
 */
export interface MergedState extends FileState {
  /**
   * The text of the content, when no version holds it yet.
   */
  text?: string;
}

/**
 * What a merge of heads gives.
 */
export interface MergeOutcome {
  /**
   * The merged state.
   */
  state: MergedState;

  /**
   * The heads whose content was lost in part, each one worth a copy.
   */
  losers: VersionNode[];
}

/**
 * The state that is being merged, with everything it already contains.
 */
interface Side {
  /**
   * The state of this side.
   */
  state: MergedState;

  /**
   * The nodes that this side contains, with their ancestors.
   */
  ancestors: Set<string>;

  /**
   * The heads that this side comes from.
   */
  heads: Head[];
}

/**
 * A head to merge, with the ones that have the same state.
 */
type Head = [node: VersionNode, ...equal: VersionNode[]];

/**
 * Get a content as text.
 *
 * @param state The state that has the content.
 * @param path The path that says if the file holds text.
 * @param contents The loaded contents.
 * @returns The text, `null` when it is not one, or `undefined` when the
 *   content is not loaded.
 */
export function textOf(
  state: MergedState,
  path: string,
  contents: Contents,
): string | null | undefined {
  if (state.text !== undefined) {
    return state.text;
  }
  const bytes = contents.get(state.hash!);
  return bytes ? asText(path, bytes) : bytes;
}

/**
 * Merge two states of a file.
 *
 * @param older The state of the side with the smaller key.
 * @param newer The state of the side with the larger key.
 * @param base The common state, or `null` when there is none.
 * @param contents The loaded contents.
 * @returns The merged state, and whether the older side lost something.
 *
 * @throws {NeedsContent} When a content has to be loaded first.
 */
export function mergeStates(
  older: MergedState,
  newer: MergedState,
  base: MergedState | null,
  contents: Contents,
): { state: MergedState; conflict: boolean } {
  if (older.hash === null || newer.hash === null) {
    if (older.hash === newer.hash) {
      return { state: newer, conflict: false };
    }
    const [live, gone] = older.hash === null ? [newer, older] : [older, newer];
    // A modification or a rename wins over a deletion, which loses nothing.
    return base !== null && sameState(live, base)
      ? { state: gone, conflict: false }
      : { state: live, conflict: false };
  }
  const path =
    base !== null && base.hash !== null && newer.path === base.path
      ? older.path
      : newer.path;
  const pickFrom = (side: MergedState): MergedState => ({
    path,
    hash: side.hash,
    ...(side.text === undefined ? {} : { text: side.text }),
  });
  if (older.hash === newer.hash || older.hash === base?.hash) {
    return { state: pickFrom(newer), conflict: false };
  }
  if (newer.hash === base?.hash) {
    return { state: pickFrom(older), conflict: false };
  }
  if (base === null || base.hash === null || !isCompressible(path)) {
    return { state: pickFrom(newer), conflict: true };
  }
  const texts = [base, older, newer].map((state) =>
    textOf(state, path, contents),
  );
  const needed = [base, older, newer].filter(
    (_, index) => texts[index] === undefined,
  );
  if (needed.length > 0) {
    throw new NeedsContent(needed.map((state) => state.hash!));
  }
  const [baseText, olderText, newerText] = texts as (string | null)[];
  if (baseText === null || olderText === null || newerText === null) {
    return { state: pickFrom(newer), conflict: true };
  }
  const merged = mergeText(path, baseText!, olderText!, newerText!);
  const hash = hex(sha256(utf8(merged.text)));
  if (hash === newer.hash || hash === older.hash) {
    const same = hash === newer.hash ? newer : older;
    return { state: pickFrom(same), conflict: merged.conflict };
  }
  return {
    state: { path, hash, text: merged.text },
    conflict: merged.conflict,
  };
}

/**
 * Get the common state of two sides.
 *
 * Several common ancestors, which a crossed history gives, are first merged
 * together. That merge is never written.
 *
 * @param graph The history of the file.
 * @param left The nodes that one side contains.
 * @param right The nodes that the other side contains.
 * @param contents The loaded contents.
 * @returns The common state, or `null` when there is none.
 *
 * @throws {NeedsContent} When a content has to be loaded first.
 */
export function commonState(
  graph: FileGraph,
  left: Set<string>,
  right: Set<string>,
  contents: Contents,
): MergedState | null {
  const common = graph
    .commonAncestors(left, right)
    .filter((node) => node.versions[0]!.change.refused === undefined);
  if (common.length === 0) {
    return null;
  }
  return fold(
    graph,
    common.map((node): Head => [node]),
    contents,
  ).state;
}

/**
 * Merge nodes one after the other, in the order given.
 *
 * @param graph The history of the file.
 * @param heads What to merge, at least one head, the most recent last.
 * @param contents The loaded contents.
 * @returns The merged state and the nodes that lost something.
 *
 * @throws {NeedsContent} When a content has to be loaded first.
 */
function fold(
  graph: FileGraph,
  heads: Head[],
  contents: Contents,
): MergeOutcome {
  const sideOf = (head: Head): Side => ({
    state: head[0].state,
    ancestors: new Set(head.flatMap(({ id }) => [...graph.ancestors(id)])),
    heads: [head],
  });
  let side = sideOf(heads[0]!);
  const losers = new Set<VersionNode>();
  for (const head of heads.slice(1)) {
    const next = sideOf(head);
    const base = commonState(graph, side.ancestors, next.ancestors, contents);
    const { state, conflict } = mergeStates(
      side.state,
      next.state,
      base,
      contents,
    );
    if (conflict) {
      // A side that deleted the file, or never changed the content, has
      // nothing to lose here.
      const changed = side.heads.filter(
        ([{ state: own }]) => own.hash !== null && own.hash !== base?.hash,
      );
      for (const other of changed) {
        // With several heads, only some of them may have lost the conflict:
        // those that the merged content does not already contain.
        const { ancestors } = sideOf(other);
        const common = commonState(graph, ancestors, next.ancestors, contents);
        const again = mergeStates(other[0].state, state, common, contents);
        if (
          changed.length === 1 ||
          again.conflict ||
          again.state.hash !== state.hash
        ) {
          losers.add(other[0]);
        }
      }
    }
    side = {
      state,
      ancestors: new Set([...side.ancestors, ...next.ancestors]),
      heads: [...side.heads, head],
    };
  }
  return { state: side.state, losers: [...losers] };
}

/**
 * Merge the heads of a file.
 *
 * @param graph The history of the file.
 * @param groups The heads, grouped by state, at least two groups.
 * @param contents The loaded contents.
 * @returns The merged state and the heads that deserve a copy.
 *
 * @throws {NeedsContent} When a content has to be loaded first.
 */
export function mergeHeads(
  graph: FileGraph,
  groups: HeadGroup[],
  contents: Contents,
): MergeOutcome {
  const outcome = fold(
    graph,
    // Whatever one head of a group contains, the group contains.
    groups.map((group): Head => [lastOf(group), ...group.nodes]),
    contents,
  );
  // The final content may still be the one of a head that lost on the way.
  return {
    state: outcome.state,
    losers: outcome.losers.filter(
      (head) => head.state.hash !== outcome.state.hash,
    ),
  };
}
