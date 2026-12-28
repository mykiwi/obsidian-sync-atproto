import { sha256 } from "@noble/hashes/sha2.js";
import { hex, utf8 } from "../crypto/bytes.js";
import { mergeText } from "../merge/text.js";
import { type FileGraph, sameState, type VersionNode } from "./graph.js";
import { commonState, type Contents, NeedsContent, textOf } from "./merge.js";

/**
 * A content, by its SHA-256.
 */
export interface Taken {
  /**
   * The SHA-256 of the content.
   */
  hash: string;

  /**
   * The text, when it is neither the current content nor the one of the copy.
   */
  text?: string;
}

/**
 * Find the merge that made a conflict copy.
 *
 * @param graph The history of the original file.
 * @param copy The file identifier of the copy.
 * @returns The merge and the version that lost, or `null` when the copy does
 *   not come from a merge.
 */
function originOf(
  graph: FileGraph,
  copy: string,
): { merge: VersionNode; loser: VersionNode } | null {
  for (const merge of [...graph.nodes.values()].reverse()) {
    for (const { change } of merge.versions) {
      const conflict = change.conflicts?.find((one) => one.copy === copy);
      const loser = conflict && graph.node(conflict.loser);
      if (loser) {
        return { merge, loser };
      }
    }
  }
  return null;
}

/**
 * Compute what a file becomes when the user prefers the other version.
 *
 * Only the lines that the merge could not settle come from the copy, with what
 * was written in the copy since. Everything else stays as it is now. A file
 * that was never merged line by line takes the whole content of the copy.
 *
 * @param graph The history of the original file.
 * @param copy The file identifier of the copy.
 * @param path The path of the original file.
 * @param current The SHA-256 of the content of the file.
 * @param other The SHA-256 of the content of the copy.
 * @param contents The loaded contents.
 * @returns The content that the file gets.
 *
 * @throws {NeedsContent} When a content has to be loaded first.
 */
export function takeOther(
  graph: FileGraph,
  copy: string,
  path: string,
  current: string,
  other: string,
  contents: Contents,
): Taken {
  const whole: Taken = { hash: other };
  const origin = originOf(graph, copy);
  if (!origin) {
    return whole;
  }
  const { merge, loser } = origin;
  const parents = merge.parents.map((id) => graph.nodes.get(id)!);
  const ancestorsOf = (nodes: VersionNode[]): Set<string> =>
    new Set(nodes.flatMap(({ id }) => [...graph.ancestors(id)]));
  const base = commonState(
    graph,
    ancestorsOf(parents.filter(({ state }) => sameState(state, loser.state))),
    ancestorsOf(parents.filter(({ state }) => !sameState(state, loser.state))),
    contents,
  );
  const states = [
    base,
    loser.state,
    merge.state,
    { path, hash: current },
    { path, hash: other },
  ];
  if (states.some((state) => state === null || state.hash === null)) {
    return whole;
  }
  const texts = states.map((state) => textOf(state!, path, contents));
  const needed = states.filter((_, index) => texts[index] === undefined);
  if (needed.length > 0) {
    throw new NeedsContent(needed.map((state) => state!.hash!));
  }
  if (texts.includes(null)) {
    return whole;
  }
  const [common, lost, merged, now, edited] = texts as [
    string,
    string,
    string,
    string,
    string,
  ];
  // These two only differ by the lines in conflict.
  const kept = mergeText(path, common, lost, merged).text;
  const taken = mergeText(path, common, lost, merged, "older").text;
  const wanted = mergeText(path, lost, taken, edited).text;
  const { text } = mergeText(path, kept, now, wanted);
  const hash = hex(sha256(utf8(text)));
  return hash === other || hash === current ? { hash } : { hash, text };
}
