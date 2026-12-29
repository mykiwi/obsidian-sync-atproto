import type { App as RealApp } from "obsidian";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { utf8 } from "../../src/core/crypto/bytes.js";
import { contentHash } from "../../src/core/format/commit.js";
import { ObsidianVaultIO } from "../../src/obsidian/vault-io.js";
import {
  App,
  MarkdownView,
  pretendSystem,
  type AppOptions,
  type SystemName,
} from "../mocks/obsidian.js";

/**
 * A date far from the ones that the disk gives.
 */
const DATE = 1_600_000_000_000;

/**
 * Start an app, and open its vault.
 *
 * @param options The disk before the start.
 * @returns The app, and the vault under test.
 */
async function open(
  options: AppOptions = {},
): Promise<{ app: App; io: ObsidianVaultIO }> {
  const app = await new App(options).start();
  const io = new ObsidianVaultIO(app as unknown as RealApp, {
    partials: ".obsidian/partial",
  });
  return { app, io };
}

/**
 * Open a note in a tab, and type without saving.
 *
 * @param app The app that shows the note.
 * @param path The note to open.
 * @param text What the user types.
 * @returns The view of the note.
 */
async function type(
  app: App,
  path: string,
  text: string,
): Promise<MarkdownView> {
  const leaf = app.workspace.getLeaf(true);
  await leaf.openFile(app.vault.getFileByPath(path)!);
  const view = leaf.view as MarkdownView;
  view.editor.setValue(text);
  return view;
}

/**
 * Get the hash that an operation expects.
 *
 * @param text The content of the file.
 * @returns The SHA-256.
 */
function hash(text: string): Promise<string> {
  return contentHash(utf8(text));
}

/**
 * List the paths of the vault, without its configuration folder.
 *
 * @param app The app that has the vault.
 * @returns The sorted paths. A folder ends with a slash.
 */
function paths(app: App): string[] {
  return app.disk.paths().filter((path) => !path.startsWith(".obsidian/"));
}

beforeEach(() => {
  pretendSystem("linux");
});

afterEach(() => {
  pretendSystem("linux");
});

describe("reading the vault", () => {
  test("the indexed files are listed with their size and date", async () => {
    const { app, io } = await open({
      files: { "a.md": "one", "notes/b.md": "", ".hidden/c.md": "x" },
    });
    app.disk.put("d.md", "four", DATE);
    await app.vault.adapter.notice("d.md");
    const files = await io.list();
    expect(files.map(({ path }) => path).sort()).toEqual([
      "a.md",
      "d.md",
      "notes/b.md",
    ]);
    expect(files).toContainEqual({ path: "d.md", size: 4, mtime: DATE });
  });

  test("the bytes of a file come back raw, byte order mark included", async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0xff, 0x00]);
    const { io } = await open({ files: { "a.md": bytes } });
    expect(await io.read("a.md")).toEqual(bytes);
  });

  test("a missing file, a folder and a file under a file read as nothing", async () => {
    const { io } = await open({ files: { "notes/a.md": "x" } });
    for (const path of ["b.md", "notes", "notes/a.md/b.md", "x".repeat(300)]) {
      expect(await io.read(path), path).toBeNull();
      expect(await io.stat(path), path).toBeNull();
    }
    expect(await io.exists("notes")).toBe(true);
    expect(await io.exists("notes/a.md/b.md")).toBe(false);
    expect(await io.exists("b.md")).toBe(false);
  });

  test("a file that the disk refuses to read is an error, not an absence", async () => {
    const { app, io } = await open({ files: { "a.md": "x" } });
    app.disk.faults.set("a.md", "read");
    await expect(io.read("a.md")).rejects.toThrow("EACCES");
    expect(await io.exists("a.md")).toBe(true);
  });

  test("a folder that does not answer anymore does not pass for deleted files", async () => {
    const { app, io } = await open({ files: { "share/a.md": "x" } });
    app.disk.faults.set("share", "lost");
    await app.vault.adapter.notice("share");
    expect(await io.list()).toEqual([]);
    expect(await io.exists("share/a.md")).toBe(true);
    await expect(io.read("share/a.md")).rejects.toThrow("EIO");
  });

  test("a path that names a place outside of the vault leads nowhere", async () => {
    const { app, io } = await open();
    app.disk.put("file:/secret.txt", "outside");
    expect(await io.read("file:/secret.txt")).toBeNull();
    expect(await io.stat("file:/secret.txt")).toBeNull();
    expect(await io.exists("file:/secret.txt")).toBe(false);
  });

  test("a file that iCloud did not download is a placeholder", async () => {
    const { io } = await open({
      files: { ".a.md.icloud": "", "notes/.b.md.icloud": "" },
    });
    expect(await io.isPlaceholder("a.md")).toBe(true);
    expect(await io.isPlaceholder("notes/b.md")).toBe(true);
    expect(await io.isPlaceholder("notes/a.md")).toBe(false);
  });
});

describe("creating a file", () => {
  test("a new file gets its bytes, its date and its missing folders", async () => {
    const { app, io } = await open();
    const bytes = new Uint8Array([0, 255, 1]);
    const result = await io.write("a/b/c.png", bytes, null, DATE);
    expect(result).toEqual({ done: true, stat: { size: 3, mtime: DATE } });
    expect(app.disk.bytes("a/b/c.png")).toEqual(bytes);
    expect(await io.list()).toEqual([
      { path: "a/b/c.png", size: 3, mtime: DATE },
    ]);
  });

  test("a part of a larger buffer is written without the rest", async () => {
    const { app, io } = await open();
    const whole = utf8("before-middle-after");
    await io.write("a.md", whole.subarray(7, 13), null);
    expect(app.disk.text("a.md")).toBe("middle");
  });

  test("an empty file can be created", async () => {
    const { app, io } = await open();
    expect(await io.write("a.md", utf8(""), null)).toMatchObject({
      done: true,
    });
    expect(app.disk.bytes("a.md")).toEqual(new Uint8Array());
  });

  test("a folder that Obsidian did not see yet is used as it is", async () => {
    const { app, io } = await open();
    app.disk.put("notes/other.md", "other");
    expect(await io.write("notes/a.md", utf8("x"), null)).toMatchObject({
      done: true,
    });
    expect(paths(app)).toContain("notes/a.md");
  });

  test("a taken path is left alone, even by a file that Obsidian ignores", async () => {
    const { app, io } = await open({ files: { "a.md": "mine", "b/c.md": "" } });
    app.disk.put("unseen.md", "from another program");
    for (const path of ["a.md", "b", "unseen.md"]) {
      expect(await io.write(path, utf8("new"), null), path).toMatchObject({
        done: false,
        reason: "changed",
      });
    }
    expect(app.disk.text("a.md")).toBe("mine");
    expect(app.disk.text("unseen.md")).toBe("from another program");
  });

  test("a file in the place of a folder makes the creation fail", async () => {
    const { app, io } = await open({ files: { a: "file" } });
    expect(await io.write("a/b.md", utf8("x"), null)).toMatchObject({
      done: false,
      reason: "failed",
    });
    expect(paths(app)).toEqual(["a"]);
  });

  test("a hidden, relative or impossible path is refused before any write", async () => {
    const { app, io } = await open();
    for (const path of [
      ".obsidian/plugins/x/main.js",
      "notes/.hidden.md",
      "../outside.md",
      "a:b.md",
      "folder/a:b.md",
      "file:/etc/passwd",
      "a\u00a0b.md",
    ]) {
      expect(await io.write(path, utf8("x"), null), path).toMatchObject({
        done: false,
        reason: "failed",
      });
    }
    expect(app.disk.paths()).toEqual([".obsidian/"]);
  });

  test("a full disk is a failure with its reason", async () => {
    const { app, io } = await open();
    app.disk.faults.set("a.md", "partial");
    const result = await io.write("a.md", utf8("hello"), null);
    expect(result).toMatchObject({ done: false, reason: "failed" });
    expect((result as { detail: string }).detail).toContain("ENOSPC");
  });
});

describe("replacing a file", () => {
  test("a text gets its new content and its date", async () => {
    const { app, io } = await open({ files: { "a.md": "old" } });
    const result = await io.write(
      "a.md",
      utf8("new\r\n"),
      await hash("old"),
      DATE,
    );
    expect(result).toEqual({ done: true, stat: { size: 5, mtime: DATE } });
    expect(app.disk.text("a.md")).toBe("new\r\n");
  });

  test("a byte order mark is kept, on either side of a replacement", async () => {
    const { app, io } = await open({ files: { "a.md": "\ufeffold" } });
    await io.write("a.md", utf8("\ufeffnew"), await hash("\ufeffold"));
    expect(app.disk.bytes("a.md")).toEqual(utf8("\ufeffnew"));
    await io.write("a.md", utf8("plain"), await hash("\ufeffnew"));
    expect(app.disk.bytes("a.md")).toEqual(utf8("plain"));
    await io.write("a.md", utf8("\ufeffback"), await hash("plain"));
    expect(app.disk.bytes("a.md")).toEqual(utf8("\ufeffback"));
  });

  test("a content that is not text is replaced byte for byte", async () => {
    const before = new Uint8Array([0xff, 0xfe, 0x00]);
    const after = new Uint8Array([0xc3, 0x28, 0x80]);
    const { app, io } = await open({ files: { "a.md": before } });
    const first = await io.write("a.md", after, await contentHash(before));
    expect(first).toMatchObject({ done: true });
    expect(app.disk.bytes("a.md")).toEqual(after);
    await io.write("a.md", utf8("text"), await contentHash(after));
    expect(app.disk.text("a.md")).toBe("text");
    // A decoder turns this cut character into another one of the same length.
    const cut = new Uint8Array([0xf0, 0x9f, 0x98]);
    await io.write("a.md", cut, await hash("text"));
    expect(app.disk.bytes("a.md")).toEqual(cut);
  });

  test("nothing changes when the content is not the expected one", async () => {
    const { app, io } = await open({ files: { "a.md": "mine" } });
    const before = await io.stat("a.md");
    expect(await io.write("a.md", utf8("new"), await hash("old"))).toEqual({
      done: false,
      reason: "changed",
    });
    expect(app.disk.text("a.md")).toBe("mine");
    expect(await io.stat("a.md")).toEqual(before);
  });

  test("a missing file is not created again", async () => {
    const { app, io } = await open();
    expect(await io.write("a.md", utf8("new"), await hash("old"))).toEqual({
      done: false,
      reason: "absent",
    });
    expect(paths(app)).toEqual([]);
  });

  test("a text modified after the comparison is not overwritten", async () => {
    const { app, io } = await open({ files: { "a.md": "old" } });
    const process = app.vault.process.bind(app.vault);
    app.vault.process = (...args) => {
      app.disk.put("a.md", "typed meanwhile");
      return process(...args);
    };
    expect(await io.write("a.md", utf8("new"), await hash("old"))).toEqual({
      done: false,
      reason: "changed",
    });
    expect(app.disk.text("a.md")).toBe("typed meanwhile");
  });

  test("a content altered by the disk is not reported as written", async () => {
    const { app, io } = await open({ files: { "a.md": "old" } });
    app.vault.on("modify", () => app.disk.put("a.md", "altered"));
    expect(await io.write("a.md", utf8("new"), await hash("old"))).toEqual({
      done: false,
      reason: "changed",
    });
  });

  test("a refused writing is a failure, and the file stays", async () => {
    const { app, io } = await open({ files: { "a.md": "old" } });
    app.disk.faults.set("a.md", "write");
    expect(
      await io.write("a.md", utf8("new"), await hash("old")),
    ).toMatchObject({ done: false, reason: "failed" });
    expect(app.disk.text("a.md")).toBe("old");
  });

  test("an open note shows a new content that has the same size and date", async () => {
    const { app, io } = await open();
    app.disk.put("a.md", "old", DATE);
    await app.vault.adapter.notice("a.md");
    const view = await type(app, "a.md", "old");
    await io.write("a.md", utf8("new"), await hash("old"), DATE);
    await app.vault.adapter.exists("");
    expect(view.editor.getValue()).toBe("new");
  });
});

describe("a note with unsaved modifications", () => {
  test("a replacement gives way to what the user typed", async () => {
    const { app, io } = await open({ files: { "a.md": "old" } });
    await type(app, "a.md", "old, and typed");
    expect(await io.write("a.md", utf8("new"), await hash("old"))).toEqual({
      done: false,
      reason: "changed",
    });
    expect(app.disk.text("a.md")).toBe("old, and typed");
  });

  test("a move and a deletion give way to what the user typed", async () => {
    const { app, io } = await open({ files: { "a.md": "old", "b.md": "old" } });
    await type(app, "a.md", "typed a");
    await type(app, "b.md", "typed b");
    const refusal = { done: false, reason: "changed" };
    expect(await io.move("a.md", "c.md", await hash("old"))).toEqual(refusal);
    expect(await io.remove("b.md", await hash("old"))).toEqual(refusal);
    expect(app.disk.text("a.md")).toBe("typed a");
    expect(app.disk.text("b.md")).toBe("typed b");
    expect(paths(app)).toEqual(["a.md", "b.md"]);
  });

  test("a modification that is saved then expected is replaced", async () => {
    const { app, io } = await open({ files: { "a.md": "old" } });
    const view = await type(app, "a.md", "typed");
    expect(
      await io.write("a.md", utf8("merged"), await hash("typed")),
    ).toMatchObject({ done: true });
    await app.vault.adapter.exists("");
    expect(view.editor.getValue()).toBe("merged");
    await view.save();
    expect(app.disk.text("a.md")).toBe("merged");
  });

  test("an editor that cannot save makes the operation fail", async () => {
    const { app, io } = await open({ files: { "a.md": "old" } });
    await type(app, "a.md", "typed");
    app.disk.faults.set("a.md", "write");
    expect(await io.remove("a.md", await hash("old"))).toMatchObject({
      done: false,
      reason: "failed",
    });
    expect(app.disk.text("a.md")).toBe("old");
  });
});

describe("moving a file", () => {
  test("a file moves to a new folder with its content and its date", async () => {
    const { app, io } = await open();
    app.disk.put("a.md", "text", DATE);
    await app.vault.adapter.notice("a.md");
    expect(await io.move("a.md", "x/y/b.md", await hash("text"))).toEqual({
      done: true,
      stat: { size: 4, mtime: DATE },
    });
    expect(app.disk.text("x/y/b.md")).toBe("text");
    expect(paths(app)).toEqual(["x/", "x/y/", "x/y/b.md"]);
  });

  test("a taken path is left alone, and so is the file", async () => {
    const { app, io } = await open({ files: { "a.md": "a", "b.md": "b" } });
    app.disk.put("unseen.md", "u");
    for (const path of ["b.md", "unseen.md"]) {
      expect(await io.move("a.md", path, await hash("a"))).toMatchObject({
        done: false,
        reason: "changed",
      });
    }
    expect(app.disk.text("a.md")).toBe("a");
    expect(app.disk.text("b.md")).toBe("b");
    expect(app.disk.text("unseen.md")).toBe("u");
  });

  test("a file that changed or left does not move", async () => {
    const { app, io } = await open({ files: { "a.md": "mine" } });
    expect(await io.move("a.md", "b.md", await hash("old"))).toEqual({
      done: false,
      reason: "changed",
    });
    expect(await io.move("c.md", "b.md", await hash("old"))).toEqual({
      done: false,
      reason: "absent",
    });
    expect(paths(app)).toEqual(["a.md"]);
  });

  test("the links of the other notes are not rewritten", async () => {
    const { app, io } = await open({
      files: { "a.md": "text", "index.md": "[[a]]" },
    });
    await io.move("a.md", "b.md", await hash("text"));
    expect(app.disk.text("index.md")).toBe("[[a]]");
  });

  test("a move to a hidden or impossible path is refused", async () => {
    const { app, io } = await open({ files: { "a.md": "x" } });
    for (const path of [".trash/a.md", "a:b.md", "../a.md"]) {
      expect(await io.move("a.md", path, await hash("x")), path).toMatchObject({
        done: false,
        reason: "failed",
      });
    }
    expect(paths(app)).toEqual(["a.md"]);
  });

  test("a rename that the disk refuses is a failure", async () => {
    const { app, io } = await open({ files: { "a.md": "x" } });
    app.disk.faults.set("a.md", "write");
    expect(await io.move("a.md", "b.md", await hash("x"))).toMatchObject({
      done: false,
      reason: "failed",
    });
    expect(paths(app)).toEqual(["a.md"]);
  });

  for (const system of ["macos", "android"] satisfies SystemName[]) {
    test(`only the case of a name changes, on ${system}`, async () => {
      pretendSystem(system);
      const { app, io } = await open({
        ignoreCase: true,
        files: { "notes/readme.md": "x" },
      });
      expect(
        await io.move("notes/readme.md", "notes/README.md", await hash("x")),
      ).toMatchObject({ done: true });
      expect(paths(app)).toEqual(["notes/", "notes/README.md"]);
      expect((await io.list()).map(({ path }) => path)).toEqual([
        "notes/README.md",
      ]);
    });
  }

  test("the case of a name changes on a disk that tells case apart", async () => {
    const { app, io } = await open({ files: { "a.md": "x" } });
    expect(await io.move("a.md", "A.md", await hash("x"))).toMatchObject({
      done: true,
    });
    expect(paths(app)).toEqual(["A.md"]);
  });

  test("another file that differs only by case blocks a move", async () => {
    const { app, io } = await open({ files: { "a.md": "a", "A.md": "b" } });
    expect(await io.move("a.md", "A.md", await hash("a"))).toMatchObject({
      done: false,
      reason: "changed",
    });
    expect(paths(app)).toEqual(["A.md", "a.md"]);
  });
});

describe("deleting a file", () => {
  test("a file goes to the trash that the user chose", async () => {
    const { app, io } = await open({ files: { "a.md": "x", "b.md": "y" } });
    app.fileManager.trashOption = "local";
    expect(await io.remove("a.md", await hash("x"))).toEqual({
      done: true,
      stat: null,
    });
    expect(app.disk.text("a.md")).toBeNull();
    expect(app.disk.text(".trash/a.md")).toBe("x");
    expect(app.disk.text("b.md")).toBe("y");
  });

  test("a trash that fails without an error is a failure", async () => {
    const { app, io } = await open({ files: { "notes/a.md": "x" } });
    app.disk.faults.set("notes/a.md", "trash");
    expect(await io.remove("notes/a.md", await hash("x"))).toMatchObject({
      done: false,
      reason: "failed",
    });
    expect(app.disk.text("notes/a.md")).toBe("x");
    expect((await io.list()).map(({ path }) => path)).toEqual(["notes/a.md"]);
  });

  test("a file that changed or left is not deleted", async () => {
    const { app, io } = await open({ files: { "a.md": "mine" } });
    expect(await io.remove("a.md", await hash("old"))).toEqual({
      done: false,
      reason: "changed",
    });
    expect(await io.remove("b.md", await hash("old"))).toEqual({
      done: false,
      reason: "absent",
    });
    expect(paths(app)).toEqual(["a.md"]);
  });
});

describe("folders that an operation empties", () => {
  test("they leave with their parents, after a deletion or a move", async () => {
    const { app, io } = await open({
      files: { "a/b/c.md": "x", "d/e/f.md": "y", "keep/g.md": "z" },
    });
    app.disk.makeFolder("keep/empty");
    await io.remove("a/b/c.md", await hash("x"));
    await io.move("d/e/f.md", "keep/f.md", await hash("y"));
    expect(paths(app)).toEqual([
      "keep/",
      "keep/empty/",
      "keep/f.md",
      "keep/g.md",
    ]);
  });

  test("a hidden file or folder keeps them", async () => {
    const { app, io } = await open({
      files: { "a/b.md": "x", "a/.keep": "", "c/d.md": "y", "c/.git/head": "" },
    });
    await io.remove("a/b.md", await hash("x"));
    await io.remove("c/d.md", await hash("y"));
    expect(paths(app)).toEqual([
      "a/",
      "a/.keep",
      "c/",
      "c/.git/",
      "c/.git/head",
    ]);
  });

  test("a file that Obsidian did not see yet keeps them", async () => {
    const { app, io } = await open({ files: { "a/b.md": "x" } });
    app.disk.put("a/new.md", "from another program");
    await io.remove("a/b.md", await hash("x"));
    expect(app.disk.text("a/new.md")).toBe("from another program");
  });

  test("a folder that resists does not make the deletion fail", async () => {
    const { app, io } = await open({ files: { "a/b.md": "x" } });
    const trashFile = app.fileManager.trashFile.bind(app.fileManager);
    app.fileManager.trashFile = (file) =>
      file.path === "a" ? Promise.reject(new Error("EBUSY")) : trashFile(file);
    expect(await io.remove("a/b.md", await hash("x"))).toMatchObject({
      done: true,
    });
    expect(paths(app)).toEqual(["a/"]);
  });
});

describe("the case of the paths", () => {
  // The mobile adapter never says that its disk ignores case.
  for (const system of ["windows", "android"] satisfies SystemName[]) {
    test(`existing folders keep their case, on ${system}`, async () => {
      pretendSystem(system);
      const { app, io } = await open({
        ignoreCase: true,
        files: { "Notes/Daily/a.md": "x" },
      });
      expect(await io.localPath("notes/daily/b.md")).toBe("Notes/Daily/b.md");
      expect(await io.localPath("notes/new/b.md")).toBe("Notes/new/b.md");
      expect(await io.write("notes/daily/b.md", utf8("y"), null)).toMatchObject(
        { done: true },
      );
      expect((await io.list()).map(({ path }) => path).sort()).toEqual([
        "Notes/Daily/a.md",
        "Notes/Daily/b.md",
      ]);
      expect(paths(app)).toContain("Notes/Daily/b.md");
    });

    test(`a file with a name of another case is a clash, on ${system}`, async () => {
      pretendSystem(system);
      const { app, io } = await open({
        ignoreCase: true,
        files: { "Notes/a.md": "x", "Notes/Sub/b.md": "" },
      });
      expect(await io.caseClash("Notes/A.md")).toBe("Notes/a.md");
      expect(await io.caseClash("notes/a.md")).toBe("Notes/a.md");
      expect(await io.caseClash("Notes/a.md")).toBeNull();
      expect(await io.caseClash("Notes/c.md")).toBeNull();
      expect(await io.caseClash("Notes/sub")).toBeNull();
      const before = paths(app);
      expect(await io.write("Notes/A.md", utf8("y"), null)).toMatchObject({
        done: false,
        reason: "changed",
      });
      expect(paths(app)).toEqual(before);
      expect(app.disk.text("Notes/a.md")).toBe("x");
    });
  }

  test("two cases are two places on a disk that tells them apart", async () => {
    const { app, io } = await open({ files: { "Notes/a.md": "x" } });
    expect(await io.localPath("notes/b.md")).toBe("notes/b.md");
    expect(await io.caseClash("Notes/A.md")).toBeNull();
    expect(await io.write("notes/a.md", utf8("y"), null)).toMatchObject({
      done: true,
    });
    expect(paths(app)).toEqual([
      "Notes/",
      "Notes/a.md",
      "notes/",
      "notes/a.md",
    ]);
  });

  test("asking about case leaves nothing on the disk", async () => {
    const { app, io } = await open({
      ignoreCase: true,
      files: { "Notes/a.md": "x" },
    });
    const before = app.disk.paths();
    await io.localPath("notes/b.md");
    await io.caseClash("notes/A.md");
    expect(app.disk.paths()).toEqual(before);
  });
});

describe("the names that a system refuses", () => {
  const cases: [SystemName, string[], string[]][] = [
    ["windows", ["a?.md", "a|b.md", "dir./a.md", "nul.md", "a "], ["é.md"]],
    ["android", ["a?.md", 'a"b.md', "a<b.md"], ["a|b.md", "con.md"]],
    ["macos", ["a:b.md"], ["a?.md", "con.md"]],
    ["ios", ["a:b.md"], ["a?.md"]],
    ["linux", ["a:b.md"], ["a?.md", "end."]],
  ];
  test.each(cases)("%s", async (system, refused, accepted) => {
    pretendSystem(system);
    const { app, io } = await open();
    for (const path of refused) {
      expect(io.nameProblem(path), path).toEqual(expect.any(String));
      expect(await io.write(path, utf8("x"), null), path).toMatchObject({
        done: false,
        reason: "failed",
      });
    }
    expect(paths(app)).toEqual([]);
    for (const path of accepted) {
      expect(io.nameProblem(path), path).toBeNull();
      expect(await io.write(path, utf8("x"), null), path).toMatchObject({
        done: true,
      });
    }
  });
});
