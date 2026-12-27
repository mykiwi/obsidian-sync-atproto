import { describe, expect, test } from "vitest";
import type { Change } from "../../src/core/format/commit.js";
import type { Version } from "../../src/core/history/history.js";
import { planFile, type DiskEntry } from "../../src/core/sync/plan.js";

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

/**
 * The versions keyed by commit.
 */
function mapOf(versions: Version[]): Map<string, Version> {
  return new Map(versions.map((v) => [v.commit, v]));
}

describe("planFile", () => {
  test("does nothing when unchanged and alone at the base", () => {
    const root = version("000000000001", []);
    const entry: DiskEntry = {
      file: "f1",
      base: "000000000001",
      path: "a.md",
      hash: "h1",
      size: 1,
    };
    expect(planFile(entry, mapOf([root]), [root])).toEqual({ file: "f1" });
  });

  test("sends a local version for a modification", () => {
    const root = version("000000000001", []);
    const entry: DiskEntry = {
      file: "f1",
      base: "000000000001",
      path: "a.md",
      hash: "h2",
      size: 2,
    };
    const plan = planFile(entry, mapOf([root]), [root]);
    expect(plan.local?.parents).toEqual(["000000000001"]);
    expect(plan.local?.hash).toBe("h2");
  });

  test("creates a parentless version for a new file", () => {
    const entry: DiskEntry = {
      file: "f2",
      base: null,
      path: "new.md",
      hash: "h9",
      size: 3,
    };
    expect(planFile(entry, new Map(), []).local?.parents).toEqual([]);
  });

  test("sends a deletion citing every head", () => {
    const root = version("000000000001", []);
    const entry: DiskEntry = {
      file: "f1",
      base: "000000000001",
      path: "a.md",
      hash: null,
      size: 0,
    };
    const plan = planFile(entry, mapOf([root]), [root]);
    expect(plan.local?.deleted).toBe(true);
    expect(plan.local?.parents).toEqual(["000000000001"]);
  });

  test("advances to a descendant head", () => {
    const root = version("000000000001", [], "a.md", "h1");
    const child = version("000000000002", ["000000000001"], "a.md", "h2");
    const entry: DiskEntry = {
      file: "f1",
      base: "000000000001",
      path: "a.md",
      hash: "h1",
      size: 1,
    };
    expect(planFile(entry, mapOf([root, child]), [root, child]).write).toEqual({
      path: "a.md",
      hash: "h2",
    });
  });
});
