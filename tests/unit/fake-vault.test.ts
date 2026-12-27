import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, test } from "vitest";
import type { DiskEvent } from "../../src/core/contracts.js";
import { FakeVault, type FakeVaultOptions } from "../helpers/fake-vault.js";
import type { HookPoint } from "../helpers/hook.js";

/**
 * Encode a text.
 *
 * @param text The text to encode.
 * @returns Its bytes in UTF-8.
 */
function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * Compute the fingerprint of a text.
 *
 * @param text The content of a file.
 * @returns The SHA-256, lower-case hex.
 */
function hashOf(text: string): string {
  return bytesToHex(sha256(utf8(text)));
}

/**
 * Create a vault that notes the events of the user.
 *
 * @param options The settings to use.
 * @returns The vault, and the events in order.
 */
function listened(options?: FakeVaultOptions): {
  vault: FakeVault;
  events: DiskEvent[];
} {
  const vault = new FakeVault(options);
  const events: DiskEvent[] = [];
  vault.onEvent = (event) => events.push(event);
  return { vault, events };
}

/**
 * Create a vault whose hook throws at one point.
 *
 * @param when The point of the `write` method to throw at.
 * @param turn The number of times that this point passes before the throw.
 * @returns The vault.
 */
function crashing(when: HookPoint["when"], turn = 0): FakeVault {
  let left = turn;
  return new FakeVault({
    hook: (point) => {
      if (point.method === "write" && point.when === when && left-- === 0) {
        throw new Error("killed");
      }
    },
  });
}

describe("reading a fake vault", () => {
  test("gives null for what is not there", async () => {
    const vault = new FakeVault();
    vault.put("dir/a.md", "a");
    for (const path of ["b.md", "dir", "dir/A.md"]) {
      expect(await vault.read(path)).toBeNull();
      expect(await vault.stat(path)).toBeNull();
    }
    expect(await vault.exists("dir")).toBe(true);
    expect(await vault.exists("dir/A.md")).toBe(false);
  });

  test("lists the files that Obsidian indexes, not the hidden ones", async () => {
    const vault = new FakeVault({ now: () => 1000 });
    vault.put("dir/a.md", "abc");
    vault.put(".obsidian/app.json", "{}");
    vault.put("dir/.hidden/b.md", "b");
    expect(await vault.list()).toEqual([
      { path: "dir/a.md", size: 3, mtime: 1000 },
    ]);
    expect([...vault.snapshot()]).toEqual([["dir/a.md", hashOf("abc")]]);
    expect(await vault.exists(".obsidian/app.json")).toBe(true);
  });

  test("gives bytes that the caller may change", async () => {
    const vault = new FakeVault();
    const content = utf8("\uFEFFabc");
    vault.put("a.md", content);
    content.fill(0);
    (await vault.read("a.md"))?.fill(0);
    expect(vault.text("a.md")).toBe("\uFEFFabc");
  });

  test("throws when the disk refuses to read", async () => {
    const vault = new FakeVault();
    vault.put("a.md", "a");
    vault.faults.set("a.md", "read");
    await expect(vault.read("a.md")).rejects.toThrow("EACCES");
    expect(await vault.stat("a.md")).not.toBeNull();
  });

  test("rounds the dates down to the precision of the disk", async () => {
    const vault = new FakeVault({ now: () => 5999.7, granularity: 2000 });
    vault.put("a.md", "a");
    vault.put("b.md", "b", 7001);
    expect((await vault.stat("a.md"))?.mtime).toBe(4000);
    expect((await vault.stat("b.md"))?.mtime).toBe(6000);
  });

  test("never gives the same date to two edits without a given clock", async () => {
    const vault = new FakeVault();
    const dates = new Set<number | undefined>();
    for (const text of ["a", "b", "c"]) {
      vault.put("a.md", text);
      dates.add((await vault.stat("a.md"))?.mtime);
    }
    expect(dates.size).toBe(3);
  });
});

describe("writing in a fake vault", () => {
  test("creates a file and its folders where nothing was expected", async () => {
    const vault = new FakeVault();
    const result = await vault.write("x/y/a.md", utf8("abc"), null, 1234);
    expect(result).toEqual({ done: true, stat: { size: 3, mtime: 1234 } });
    expect(vault.text("x/y/a.md")).toBe("abc");
    expect(await vault.exists("x/y")).toBe(true);
  });

  test("replaces only the content that was expected", async () => {
    const vault = new FakeVault();
    vault.put("a.md", "old");
    const reasons: unknown[] = [];
    for (const [path, expected] of [
      ["a.md", null],
      ["a.md", hashOf("other")],
      ["b.md", hashOf("old")],
    ] as const) {
      const result = await vault.write(path, utf8("new"), expected);
      reasons.push(!result.done && result.reason);
    }
    expect(reasons).toEqual(["changed", "changed", "absent"]);
    expect([...vault.snapshot()]).toEqual([["a.md", hashOf("old")]]);
    const result = await vault.write("a.md", utf8("new"), hashOf("old"));
    expect(result.done).toBe(true);
    expect(vault.text("a.md")).toBe("new");
  });

  test("leaves an empty, then a partial file when the app is killed", async () => {
    const states: (string | null)[] = [];
    for (const vault of [
      crashing("before"),
      crashing("during", 0),
      crashing("during", 1),
      crashing("after"),
    ]) {
      vault.put("a.md", "old");
      await expect(
        vault.write("a.md", utf8("abcdef"), hashOf("old")),
      ).rejects.toThrow("killed");
      states.push(vault.text("a.md"));
    }
    expect(states).toEqual(["old", "", "abc", "abcdef"]);
  });

  test("lets a change made by the user meanwhile win", async () => {
    const act = async (change: (vault: FakeVault) => void) => {
      const vault: FakeVault = new FakeVault({
        hook: ({ when }) => {
          if (when === "during") {
            change(vault);
          }
        },
      });
      const result = await vault.write("a.md", utf8("abcdef"), null);
      return { result, text: vault.text("a.md") };
    };
    expect(await act((vault) => vault.put("a.md", "mine"))).toEqual({
      result: { done: false, reason: "changed" },
      text: "mine",
    });
    expect(await act((vault) => vault.delete("a.md"))).toEqual({
      result: { done: false, reason: "absent" },
      text: null,
    });
  });

  test("fails without any change, or in the middle when the disk is full", async () => {
    const vault = new FakeVault();
    vault.put("a.md", "old");
    vault.put("file", "x");
    vault.faults.set("a.md", "write");
    const write = () => vault.write("a.md", utf8("abcdef"), hashOf("old"));
    expect(await write()).toMatchObject({ done: false, reason: "failed" });
    expect(vault.text("a.md")).toBe("old");
    vault.faults.set("a.md", "partial");
    expect(await write()).toMatchObject({ done: false, reason: "failed" });
    expect(vault.text("a.md")).toBe("abc");
    const below = await vault.write("file/b.md", utf8("b"), null);
    expect(below).toMatchObject({ done: false, reason: "failed" });
  });

  test("refuses a name that is impossible on its system", async () => {
    const windows = new FakeVault({ system: "windows" });
    expect(windows.nameProblem("what?.md")).not.toBeNull();
    expect(windows.nameProblem("what.md")).toBeNull();
    const result = await windows.write("what?.md", utf8("a"), null);
    expect(result).toMatchObject({ done: false, reason: "failed" });
    expect(windows.snapshot().size).toBe(0);
    expect(new FakeVault().nameProblem("what?.md")).toBeNull();
  });
});

describe("moving and removing in a fake vault", () => {
  test("moves a file with its date, and removes the folder left empty", async () => {
    const vault = new FakeVault();
    vault.put("x/y/a.md", "abc", 1234);
    const result = await vault.move("x/y/a.md", "z/b.md", hashOf("abc"));
    expect(result).toEqual({ done: true, stat: { size: 3, mtime: 1234 } });
    expect([...vault.snapshot().keys()]).toEqual(["z/b.md"]);
    expect(await vault.exists("x")).toBe(false);
  });

  test("refuses a path that is taken, even by the same content", async () => {
    const vault = new FakeVault();
    vault.put("a.md", "abc");
    vault.put("b.md", "abc");
    vault.makeFolder("dir");
    for (const to of ["b.md", "dir"]) {
      const result = await vault.move("a.md", to, hashOf("abc"));
      expect(result).toMatchObject({ done: false, reason: "changed" });
    }
    expect([...vault.snapshot().keys()]).toEqual(["a.md", "b.md"]);
  });

  test("moves or removes only the content that was expected", async () => {
    const vault = new FakeVault();
    vault.put("a.md", "abc");
    const results = [
      await vault.move("a.md", "b.md", hashOf("old")),
      await vault.move("c.md", "b.md", hashOf("abc")),
      await vault.remove("a.md", hashOf("old")),
      await vault.remove("c.md", hashOf("abc")),
    ];
    expect(results.map((result) => !result.done && result.reason)).toEqual([
      "changed",
      "absent",
      "changed",
      "absent",
    ]);
    expect(vault.text("a.md")).toBe("abc");
    expect(vault.trash).toEqual([]);
  });

  test("puts a removed file in the trash, from where the user restores it", async () => {
    const { vault, events } = listened();
    vault.put("dir/a.md", "abc", 1234);
    const result = await vault.remove("dir/a.md", hashOf("abc"));
    expect(result).toEqual({ done: true, stat: null });
    expect(vault.snapshot().size).toBe(0);
    expect(await vault.exists("dir")).toBe(false);
    vault.restore("dir/a.md");
    expect(await vault.stat("dir/a.md")).toEqual({ size: 3, mtime: 1234 });
    expect(vault.trash).toEqual([]);
    expect(events).toEqual([]);
  });

  test("keeps the file when the trash fails", async () => {
    const vault = new FakeVault();
    vault.put("a.md", "abc");
    vault.faults.set("a.md", "write");
    const result = await vault.remove("a.md", hashOf("abc"));
    expect(result).toMatchObject({ done: false, reason: "failed" });
    expect(vault.text("a.md")).toBe("abc");
  });

  test("keeps a folder that still holds a hidden file", async () => {
    const vault = new FakeVault();
    vault.put("dir/a.md", "abc");
    vault.put("dir/.keep", "");
    await vault.remove("dir/a.md", hashOf("abc"));
    expect(await vault.exists("dir/.keep")).toBe(true);
  });
});

describe("a fake vault that ignores the case", () => {
  test("finds a file whatever the case of its path", async () => {
    const vault = new FakeVault({ ignoreCase: true });
    vault.put("Dir/Note.md", "abc");
    expect(await vault.read("dir/NOTE.md")).toEqual(utf8("abc"));
    expect(await vault.exists("DIR")).toBe(true);
    const created = await vault.write("dir/note.md", utf8("new"), null);
    expect(created).toMatchObject({ done: false, reason: "changed" });
    await vault.write("dir/note.md", utf8("new"), hashOf("abc"));
    expect([...vault.snapshot()]).toEqual([["Dir/Note.md", hashOf("new")]]);
  });

  test("creates a file in the folder that exists with another case", async () => {
    const vault = new FakeVault({ ignoreCase: true });
    vault.makeFolder("Dir/Sub");
    expect(await vault.localPath("dir/sub/NEW/a.md")).toBe("Dir/Sub/NEW/a.md");
    await vault.write("dir/sub/a.md", utf8("a"), null);
    vault.put("b.md", "b");
    await vault.move("b.md", "DIR/b.md", hashOf("b"));
    expect([...vault.snapshot().keys()]).toEqual(["Dir/Sub/a.md", "Dir/b.md"]);
  });

  test("tells which file stands in the way because of the case", async () => {
    const vault = new FakeVault({ ignoreCase: true });
    vault.put("Note.md", "abc");
    expect(await vault.caseClash("note.md")).toBe("Note.md");
    expect(await vault.caseClash("Note.md")).toBeNull();
    expect(await vault.caseClash("other.md")).toBeNull();
  });

  test("renames a file when only the case changes", async () => {
    const { vault, events } = listened({ ignoreCase: true });
    vault.put("note.md", "abc");
    const result = await vault.move("note.md", "Note.md", hashOf("abc"));
    expect(result.done).toBe(true);
    expect([...vault.snapshot().keys()]).toEqual(["Note.md"]);
    vault.rename("Note.md", "NOTE.md");
    expect([...vault.snapshot().keys()]).toEqual(["NOTE.md"]);
    expect(events).toEqual([
      { kind: "rename", from: "Note.md", to: "NOTE.md" },
    ]);
  });

  test("differs from a disk that tells the two paths apart", async () => {
    const vault = new FakeVault();
    vault.put("Dir/Note.md", "abc");
    vault.put("dir/note.md", "def");
    expect([...vault.snapshot().keys()]).toEqual([
      "Dir/Note.md",
      "dir/note.md",
    ]);
    expect(await vault.caseClash("Dir/note.md")).toBeNull();
    expect(await vault.localPath("DIR/a.md")).toBe("DIR/a.md");
  });
});

describe("the user of a fake vault", () => {
  test("announces renames and deletions, and nothing that the engine does", async () => {
    const { vault, events } = listened();
    vault.put("a.md", "a");
    vault.rename("a.md", "b.md");
    vault.delete("b.md");
    await vault.write("c.md", utf8("c"), null);
    await vault.move("c.md", "d.md", hashOf("c"));
    await vault.remove("d.md", hashOf("c"));
    expect(events).toEqual([
      { kind: "rename", from: "a.md", to: "b.md" },
      { kind: "delete", path: "b.md" },
    ]);
  });

  test("moves a folder with an event for each file", () => {
    const { vault, events } = listened();
    vault.put("x/a.md", "a");
    vault.put("x/y/b.md", "b");
    vault.put("xx/c.md", "c");
    vault.rename("x", "z/w");
    expect([...vault.snapshot().keys()]).toEqual([
      "xx/c.md",
      "z/w/a.md",
      "z/w/y/b.md",
    ]);
    expect(events).toEqual([
      { kind: "rename", from: "x/a.md", to: "z/w/a.md" },
      { kind: "rename", from: "x/y/b.md", to: "z/w/y/b.md" },
    ]);
    vault.delete("z");
    expect([...vault.snapshot().keys()]).toEqual(["xx/c.md"]);
    expect(events).toHaveLength(4);
  });

  test("renames a folder when only the case changes", async () => {
    const vault = new FakeVault({ ignoreCase: true });
    vault.put("dir/sub/a.md", "a");
    vault.rename("dir", "Dir");
    expect([...vault.snapshot().keys()]).toEqual(["Dir/sub/a.md"]);
    expect(await vault.localPath("DIR/SUB/b.md")).toBe("Dir/sub/b.md");
  });

  test("cannot rename to a taken path, nor act on nothing", () => {
    const vault = new FakeVault();
    vault.put("a.md", "a");
    vault.put("b.md", "b");
    expect(() => vault.rename("a.md", "b.md")).toThrow();
    expect(() => vault.rename("c.md", "d.md")).toThrow();
    expect(() => vault.delete("c.md")).toThrow();
    expect(() => vault.put("a.md/c.md", "c")).toThrow();
    expect([...vault.snapshot().keys()]).toEqual(["a.md", "b.md"]);
  });

  test("never calls the hook", () => {
    const points: HookPoint[] = [];
    const vault = new FakeVault({
      hook: (point) => {
        points.push(point);
      },
    });
    vault.put("a.md", "a");
    vault.rename("a.md", "b.md");
    vault.delete("b.md");
    vault.restore("b.md");
    vault.snapshot();
    expect(points).toEqual([]);
  });

  test("acts between the reading and the writing of the engine", async () => {
    const vault: FakeVault = new FakeVault({
      hook: ({ method, when }) => {
        if (method === "write" && when === "before") {
          vault.put("a.md", "mine");
        }
      },
    });
    vault.put("a.md", "old");
    const result = await vault.write("a.md", utf8("new"), hashOf("old"));
    expect(result).toEqual({ done: false, reason: "changed" });
    expect(vault.text("a.md")).toBe("mine");
  });

  test("sees a file go to the cloud and come back", async () => {
    const { vault, events } = listened();
    vault.put("a.md", "abc", 1234);
    vault.evict("a.md");
    expect(await vault.isPlaceholder("a.md")).toBe(true);
    expect(await vault.exists("a.md")).toBe(false);
    expect(await vault.list()).toEqual([]);
    vault.download("a.md");
    expect(await vault.isPlaceholder("a.md")).toBe(false);
    expect(await vault.stat("a.md")).toEqual({ size: 3, mtime: 1234 });
    expect(events).toEqual([]);
  });
});
