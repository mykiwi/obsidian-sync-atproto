import { describe, expect, test } from "vitest";
import type { Change } from "../../src/core/format/commit.js";
import {
  commonAncestor,
  heads,
  mergeStates,
  stateOf,
  twinGroups,
  type Version,
} from "../../src/core/history/history.js";

/**
 * Build a version.
 */
function version(
  commit: string,
  parents: string[],
  path = "a.md",
  hash: string | null = "h1",
): Version {
  const change: Change = {
    file: "f1",
    parents,
    path,
    ...(hash === null
      ? { deleted: true as const }
      : { hash, size: 1, chunks: [] }),
  };
  return { commit, file: "f1", change };
}

describe("twins", () => {
  test("merges two versions with the same state and parents", () => {
    const a = version("000000000001", []);
    const b = version("000000000002", []);
    expect(twinGroups([a, b])).toHaveLength(1);
    expect(heads([a, b])).toHaveLength(1);
  });

  test("keeps distinct states apart", () => {
    const a = version("000000000001", [], "a.md", "h1");
    const b = version("000000000002", [], "a.md", "h2");
    expect(twinGroups([a, b])).toHaveLength(2);
  });
});

describe("heads", () => {
  test("finds the un-cited version", () => {
    const root = version("000000000001", []);
    const child = version("000000000002", ["000000000001"]);
    expect(heads([root, child]).map((v) => v.commit)).toEqual(["000000000002"]);
  });
});

describe("common ancestor", () => {
  test("finds the shared root", () => {
    const root = version("000000000001", []);
    const left = version("000000000002", ["000000000001"]);
    const right = version("000000000003", ["000000000001"]);
    const map = new Map([root, left, right].map((v) => [v.commit, v]));
    expect(commonAncestor(map, left, right)?.commit).toBe("000000000001");
  });

  test("returns null without a common ancestor", () => {
    const a = version("000000000001", []);
    const b = version("000000000002", []);
    const map = new Map([
      [a.commit, a],
      [b.commit, b],
    ]);
    expect(commonAncestor(map, a, b)).toBeNull();
  });
});

describe("merge states", () => {
  test("deletion wins over an unchanged side", () => {
    const merged = mergeStates(
      { path: "a.md", deleted: true, hash: null },
      { path: "a.md", deleted: false, hash: "h1" },
      { path: "a.md", deleted: false, hash: "h1" },
    );
    expect(merged.state.deleted).toBe(true);
    expect(merged.conflict).toBe(false);
  });

  test("modification wins over deletion", () => {
    const merged = mergeStates(
      { path: "a.md", deleted: true, hash: null },
      { path: "a.md", deleted: false, hash: "h2" },
      { path: "a.md", deleted: false, hash: "h1" },
    );
    expect(merged.state.deleted).toBe(false);
    expect(merged.state.hash).toBe("h2");
  });

  test("both changed content is a conflict", () => {
    const merged = mergeStates(
      { path: "a.md", deleted: false, hash: "h2" },
      { path: "a.md", deleted: false, hash: "h3" },
      { path: "a.md", deleted: false, hash: "h1" },
    );
    expect(merged.conflict).toBe(true);
    expect(merged.state.hash).toBe("h3");
  });

  test("stateOf reflects deletion", () => {
    expect(
      stateOf(version("000000000001", [], "a.md", null).change).deleted,
    ).toBe(true);
  });
});
