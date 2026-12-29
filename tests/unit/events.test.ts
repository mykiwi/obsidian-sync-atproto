import type { App as RealApp, Component as RealComponent } from "obsidian";
import { describe, expect, test } from "vitest";
import { utf8 } from "../../src/core/crypto/bytes.js";
import { contentHash } from "../../src/core/format/commit.js";
import { watchVault } from "../../src/obsidian/events.js";
import { ObsidianVaultIO } from "../../src/obsidian/vault-io.js";
import {
  App,
  Component,
  pretendSystem,
  type AppOptions,
  type MarkdownView,
} from "../mocks/obsidian.js";

/**
 * A vault whose events are written in a list.
 */
interface Watched {
  /**
   * The app, not started.
   */
  app: App;

  /**
   * The operations of the plugin.
   */
  io: ObsidianVaultIO;

  /**
   * The owner of the subscriptions.
   */
  owner: Component;

  /**
   * What was reported, oldest first.
   */
  seen: string[];
}

/**
 * Watch the vault of an app that did not start.
 *
 * @param options The disk before the start.
 * @returns The vault and the list of what is reported.
 */
function watch(options: AppOptions = {}): Watched {
  const app = new App(options);
  const real = app as unknown as RealApp;
  const io = new ObsidianVaultIO(real, { partials: ".obsidian/partial" });
  const owner = new Component();
  const seen: string[] = [];
  void owner.load();
  watchVault(real, io.own, owner as unknown as RealComponent, {
    onEvent: (event) => {
      seen.push(
        event.kind === "rename"
          ? `rename ${event.from} -> ${event.to}`
          : `delete ${event.path}`,
      );
    },
    onModify: (path) => {
      seen.push(`modify ${path}`);
    },
  });
  return { app, io, owner, seen };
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

describe("what the user does", () => {
  test("the existing files are not reported when the app starts", async () => {
    const { app, seen } = watch({ files: { "a.md": "a", "b/c.md": "c" } });
    await app.start();
    expect(app.vault.getFiles()).toHaveLength(2);
    expect(seen).toEqual([]);
  });

  test("creations, modifications, renames and deletions are reported", async () => {
    const { app, seen } = watch({ files: { "a.md": "a" } });
    await app.start();
    const file = await app.vault.create("b.md", "b");
    await app.vault.modify(file, "longer");
    await app.vault.rename(file, "c.md");
    await app.fileManager.trashFile(file);
    app.disk.put("a.md", "from another program");
    await app.vault.adapter.notice("a.md");
    expect(seen).toEqual([
      "modify b.md",
      "modify b.md",
      "rename b.md -> c.md",
      "delete c.md",
      "modify a.md",
    ]);
  });

  test("a folder is reported by the files that it holds", async () => {
    const { app, seen } = watch({ files: { "a/b.md": "b", "a/c/d.md": "d" } });
    await app.start();
    await app.vault.createFolder("empty");
    await app.vault.rename(app.vault.getFolderByPath("a")!, "z");
    await app.fileManager.trashFile(app.vault.getFolderByPath("z")!);
    expect(seen).toEqual([
      "rename a/b.md -> z/b.md",
      "rename a/c/d.md -> z/c/d.md",
      "delete z/b.md",
      "delete z/c/d.md",
    ]);
  });

  test("nothing is reported once the plugin is unloaded", async () => {
    const { app, owner, seen } = watch();
    await app.start();
    owner.unload();
    await app.vault.create("a.md", "a");
    expect(seen).toEqual([]);
  });

  test("a plugin unloaded before the end of the start reports nothing", async () => {
    const { app, owner, seen } = watch();
    owner.unload();
    await app.start();
    await app.vault.create("a.md", "a");
    expect(seen).toEqual([]);
  });
});

describe("what the plugin does", () => {
  test("its own writes, moves and deletions are not reported", async () => {
    const { app, io, seen } = watch({ files: { "a.md": "a", "x/b.md": "b" } });
    await app.start();
    await io.write("new/folder/c.md", utf8("c"), null);
    await io.write("a.md", utf8("text"), await hash("a"));
    await io.write("a.md", new Uint8Array([255]), await hash("text"));
    await io.move("x/b.md", "y/b.md", await hash("b"));
    await io.remove("y/b.md", await hash("b"));
    expect(app.disk.paths()).toEqual([
      ".obsidian/",
      "a.md",
      "new/",
      "new/folder/",
      "new/folder/c.md",
    ]);
    expect(seen).toEqual([]);
  });

  test("a change of case in two steps is not reported", async () => {
    pretendSystem("android");
    try {
      const { app, io, seen } = watch({
        ignoreCase: true,
        files: { "a.md": "a" },
      });
      await app.start();
      await io.move("a.md", "A.md", await hash("a"));
      expect(app.disk.paths()).toContain("A.md");
      expect(seen).toEqual([]);
    } finally {
      pretendSystem("linux");
    }
  });

  test("the user is still heard after an operation of the plugin", async () => {
    const { app, io, seen } = watch({ files: { "a.md": "a" } });
    await app.start();
    await io.write("a.md", utf8("b"), await hash("a"));
    await app.vault.modify(app.vault.getFileByPath("a.md")!, "typed");
    await io.write("a.md", utf8("c"), await hash("not this"));
    await app.vault.modify(app.vault.getFileByPath("a.md")!, "again");
    expect(seen).toEqual(["modify a.md", "modify a.md"]);
  });

  test("the user is heard during an operation of the plugin", async () => {
    const { app, io, seen } = watch({ files: { "a.md": "a", "b.md": "b" } });
    await app.start();
    const written = io.own.during({ kind: "write", path: "a.md" }, async () => {
      const file = app.vault.getFileByPath("a.md")!;
      await app.vault.modify(file, "plugin");
      await app.vault.modify(app.vault.getFileByPath("b.md")!, "other note");
      await app.vault.modify(file, "typed meanwhile");
      await app.vault.rename(file, "c.md");
    });
    await written;
    expect(seen).toEqual(["modify b.md", "modify a.md", "rename a.md -> c.md"]);
  });

  test("what an editor saves before an operation belongs to the user", async () => {
    const { app, io, seen } = watch({ files: { "a.md": "a" } });
    await app.start();
    const leaf = app.workspace.getLeaf();
    await leaf.openFile(app.vault.getFileByPath("a.md")!);
    (leaf.view as MarkdownView).editor.setValue("typed");
    await io.write("a.md", utf8("b"), await hash("a"));
    expect(app.disk.text("a.md")).toBe("typed");
    expect(seen).toEqual(["modify a.md"]);
  });

  test("an operation that fails does not hide the next event", async () => {
    const { app, io, seen } = watch({ files: { "a.md": "a" } });
    await app.start();
    app.disk.faults.set("a.md", "trash");
    await io.remove("a.md", await hash("a"));
    app.disk.faults.clear();
    await app.fileManager.trashFile(app.vault.getFileByPath("a.md")!);
    expect(seen).toEqual(["delete a.md"]);
  });
});
