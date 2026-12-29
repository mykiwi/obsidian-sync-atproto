import type { App as RealApp, Component as RealComponent } from "obsidian";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { DiskResult } from "../../src/core/contracts.js";
import { contentHash } from "../../src/core/format/commit.js";
import { watchVault } from "../../src/obsidian/events.js";
import { ObsidianVaultIO } from "../../src/obsidian/vault-io.js";
import { Random } from "../helpers/random.js";
import { WebView, type WebViewKind } from "../helpers/web-view.js";
import {
  App,
  Component,
  pretendSystem,
  type AppOptions,
  type TFile,
} from "../mocks/obsidian.js";

/**
 * A date far from the ones that the disk gives.
 */
const DATE = 1_600_000_000_000;

/**
 * The folder of the files that are being received.
 */
const HIDDEN = ".obsidian/plugins/atproto/partial";

/**
 * The largest file that these tests hold as a whole, in bytes.
 */
const WHOLE = 40;

/**
 * A content that is read in three pieces.
 */
const BYTES = new Random(1).bytes(100);

/**
 * Another content, longer than the first one.
 */
const OTHER = new Random(2).bytes(130);

/**
 * Start an app whose files are read and written in pieces.
 *
 * @param options The disk before the start.
 * @param kind How the web view answers.
 * @returns The app, its web view and the vault under test.
 */
async function open(
  options: AppOptions = {},
  kind: WebViewKind = "ranges",
): Promise<{ app: App; web: WebView; io: ObsidianVaultIO }> {
  const app = await new App(options).start();
  const web = new WebView(app, kind);
  const io = new ObsidianVaultIO(app as unknown as RealApp, {
    partials: HIDDEN,
    wholeLimit: WHOLE,
    fetchLocal: web.fetch,
  });
  return { app, web, io };
}

/**
 * Read a file of the vault in pieces of 30 bytes.
 *
 * @param io The vault.
 * @param path The file to read.
 * @returns The whole content.
 */
async function readAll(io: ObsidianVaultIO, path: string): Promise<Uint8Array> {
  const file = (await io.open(path))!;
  const bytes = new Uint8Array(file.size);
  for (let at = 0; at < file.size; at += 30) {
    bytes.set(await file.read(at, Math.min(30, file.size - at)), at);
  }
  await file.close();
  return bytes;
}

/**
 * Receive a content in three parts, then give it its place.
 *
 * @param io The vault.
 * @param bytes The content.
 * @param path The file to write.
 * @param expected The content expected there, or `null` for an absence.
 * @returns The result.
 */
async function receive(
  io: ObsidianVaultIO,
  bytes: Uint8Array,
  path: string,
  expected: Uint8Array | null,
): Promise<DiskResult> {
  const hash = await contentHash(bytes);
  for (let at = 0; at < bytes.length; at += 50) {
    await io.partials.append(hash, bytes.subarray(at, at + 50));
  }
  const before = expected && (await contentHash(expected));
  return io.adopt(hash, hash, path, before, DATE);
}

/**
 * List the hidden files.
 *
 * @param app The app that has the vault.
 * @returns The paths of the files.
 */
function hidden(app: App): string[] {
  return app.disk
    .paths()
    .filter((path) => path.startsWith(`${HIDDEN}/`) && !path.endsWith("/"));
}

beforeEach(() => {
  pretendSystem("linux");
});

afterEach(() => {
  pretendSystem("linux");
});

describe("reading a large file", () => {
  test("only asks for the parts that are wanted", async () => {
    const { web, io } = await open({ files: { "a.mkv": BYTES } });
    expect(await readAll(io, "a.mkv")).toEqual(BYTES);
    expect(web.asked.map((line) => line.split("=")[1])).toEqual([
      "0-63",
      "32-64",
      "0-29",
      "0-59",
      "30-89",
      "60-99",
    ]);
  });

  test("a small file is read as a whole", async () => {
    const { web, io } = await open({ files: { "a.md": "small" } });
    const file = (await io.open("a.md"))!;
    expect(file.size).toBe(5);
    expect(new TextDecoder().decode(await file.read(1, 3))).toBe("mal");
    await expect(file.read(3, 3)).rejects.toThrow("too early");
    expect(web.asked).toEqual([]);
    expect(await io.open("b.md")).toBeNull();
  });

  for (const kind of ["whole", "start"] as const) {
    test(`a device that gives the ${kind} of the file is not trusted`, async () => {
      const { app, web, io } = await open({ files: { "a.mkv": BYTES } });
      const file = (await io.open("a.mkv"))!;
      await file.read(0, 64);
      web.kind = kind;
      await expect(file.read(64, 30)).rejects.toThrow("This device");
      // Without parts, a file that fits in the memory is read at once.
      expect(await readAll(io, "a.mkv")).toEqual(BYTES);
      expect(web.largest).toBeLessThanOrEqual(70);
      expect(hidden(app)).toEqual([]);
    });
  }

  test("an iPhone reads any file through a copy that has the name of a sound", async () => {
    const { app, web, io } = await open(
      { files: { "a.mkv": BYTES, "b.m4a": OTHER } },
      "media",
    );
    pretendSystem("ios");
    expect(await readAll(io, "b.m4a")).toEqual(OTHER);
    expect(web.asked.every((line) => line.startsWith("b.m4a "))).toBe(true);
    // A crash left this copy.
    await io.partials.append("copy-old", BYTES);
    const file = (await io.open("a.mkv"))!;
    expect(hidden(app)).toHaveLength(1);
    expect(hidden(app)).not.toContain(`${HIDDEN}/copy-old.m4a`);
    await file.close();
    expect(await readAll(io, "a.mkv")).toEqual(BYTES);
    expect(hidden(app)).toEqual([]);
  });

  test("a file that the disk refuses to read is an error, not an absence", async () => {
    const { app, io } = await open({ files: { "a.mkv": BYTES } }, "whole");
    app.disk.faults.set("a.mkv", "read");
    await expect(io.open("a.mkv")).rejects.toThrow("EACCES");
  });
});

describe("receiving a large file", () => {
  test("a new file arrives with its date and its folders", async () => {
    const { app, io } = await open();
    expect(await receive(io, BYTES, "in/a.mkv", null)).toEqual({
      done: true,
      stat: { size: 100, mtime: DATE },
    });
    expect(app.disk.bytes("in/a.mkv")).toEqual(BYTES);
    expect(app.vault.getFileByPath("in/a.mkv")!.stat.mtime).toBe(DATE);
    expect(hidden(app)).toEqual([]);
  });

  test("a new file arrives when the hidden folder is on another disk", async () => {
    const { app, io } = await open();
    app.vault.adapter.rename = () => Promise.reject(new Error("EXDEV"));
    expect((await receive(io, BYTES, "a.mkv", null)).done).toBe(true);
    expect(app.disk.bytes("a.mkv")).toEqual(BYTES);
    expect(app.vault.getFileByPath("a.mkv")!.stat.mtime).toBe(DATE);
    expect(hidden(app)).toEqual([]);
  });

  for (const action of ["deleted", "moved", "replaced"]) {
    test(`a new file that is ${action} as soon as it arrives stays so`, async () => {
      const { app, io } = await open();
      const { adapter } = app.vault;
      const rename = adapter.rename.bind(adapter);
      adapter.rename = async (from, to) => {
        await rename(from, to);
        if (action === "deleted") {
          app.disk.drop(to);
        } else if (action === "moved") {
          app.disk.rename(to, "sorted.mkv");
        } else {
          app.disk.put(to, new Random(9).bytes(BYTES.length));
        }
      };
      const result = await receive(io, BYTES, "a.mkv", null);
      expect(result).toMatchObject({
        done: false,
        reason: action === "replaced" ? "changed" : "absent",
      });
      expect(app.disk.bytes("a.mkv")).toEqual(
        action === "replaced" ? new Random(9).bytes(BYTES.length) : null,
      );
    });
  }

  for (const moment of ["before", "after"]) {
    test(`a new file that is deleted just ${moment} it gets its date stays so`, async () => {
      const { app, io } = await open();
      const { adapter } = app.vault;
      const append = adapter.appendBinary.bind(adapter);
      adapter.appendBinary = async (path, data, options) => {
        if (path === "a.mkv" && moment === "before") {
          app.disk.drop(path);
        }
        await append(path, data, options);
        if (path === "a.mkv" && moment === "after") {
          app.disk.drop(path);
        }
      };
      expect(await receive(io, BYTES, "a.mkv", null)).toMatchObject({
        done: false,
        reason: "absent",
      });
      expect(app.disk.bytes("a.mkv")).toBeNull();
    });
  }

  test("a taken path is left alone, and the content stays for later", async () => {
    const { app, io } = await open({ files: { "a.mkv": "mine" } });
    expect(await receive(io, BYTES, "a.mkv", null)).toMatchObject({
      done: false,
      reason: "changed",
    });
    expect(app.disk.text("a.mkv")).toBe("mine");
    expect(hidden(app)).toHaveLength(1);
  });

  test("a file is replaced in its place", async () => {
    const { app, io } = await open({ files: { "a.mkv": BYTES } });
    const file = app.vault.getFileByPath("a.mkv");
    expect((await receive(io, OTHER, "a.mkv", BYTES)).done).toBe(true);
    expect(app.disk.bytes("a.mkv")).toEqual(OTHER);
    expect(app.vault.getFileByPath("a.mkv")).toBe(file);
    expect(file!.stat.mtime).toBe(DATE);
    expect(hidden(app)).toEqual([]);
  });

  test("a file that is not the expected one is not replaced", async () => {
    const { app, io } = await open({ files: { "a.mkv": BYTES } });
    expect(await receive(io, OTHER, "a.mkv", OTHER)).toMatchObject({
      done: false,
      reason: "changed",
    });
    expect(app.disk.bytes("a.mkv")).toEqual(BYTES);
  });

  for (const system of ["linux", "ios"] as const) {
    test(`a file that changes while it is compared is kept, on ${system}`, async () => {
      const { app, web, io } = await open({ files: { "a.m4a": BYTES } });
      pretendSystem(system);
      const longer = new Uint8Array([...BYTES, 1, 2, 3]);
      let left = 5;
      web.onAsk = (path) => {
        left -= path === "a.m4a" ? 1 : 0;
        if (left === 0) {
          app.disk.put("a.m4a", longer);
        }
      };
      const changed = { done: false, reason: "changed" };
      expect(await receive(io, OTHER, "a.m4a", BYTES)).toMatchObject(changed);
      expect(left).toBe(0);
      expect(app.disk.bytes("a.m4a")).toEqual(longer);
      left = 5;
      app.disk.put("a.m4a", BYTES);
      expect(await io.remove("a.m4a", await contentHash(BYTES))).toMatchObject(
        changed,
      );
      expect(left).toBeLessThanOrEqual(0);
      expect(app.disk.bytes("a.m4a")).toEqual(longer);
    });
  }

  test("a file that changes right before it is replaced is kept", async () => {
    const { app, web, io } = await open({ files: { "a.mkv": BYTES } });
    let isRead = false;
    web.onAsk = (path) => {
      isRead ||= path === "a.mkv";
      if (isRead && path !== "a.mkv") {
        app.disk.put("a.mkv", "mine");
      }
    };
    expect(await receive(io, OTHER, "a.mkv", BYTES)).toMatchObject({
      done: false,
      reason: "changed",
    });
    expect(app.disk.text("a.mkv")).toBe("mine");
  });

  test("a text is replaced at once, because an editor may show it", async () => {
    const { app, io } = await open({ files: { "a.md": BYTES } });
    const sizes: number[] = [];
    app.vault.on("modify", (file: TFile) => {
      sizes.push(app.disk.bytes(file.path)!.length);
    });
    expect((await receive(io, OTHER, "a.md", BYTES)).done).toBe(true);
    expect(app.disk.bytes("a.md")).toEqual(OTHER);
    expect(sizes).toEqual([OTHER.length]);
    expect(hidden(app)).toEqual([]);
  });

  test("a file that leaves during its replacement does not come back", async () => {
    const { app, io } = await open({ files: { "a.mkv": BYTES } });
    const { adapter } = app.vault;
    const append = adapter.appendBinary.bind(adapter);
    adapter.appendBinary = async (path, data, options) => {
      await append(path, data, options);
      if (path === "a.mkv") {
        app.disk.rename("a.mkv", "b.mkv");
      }
    };
    expect(await receive(io, OTHER, "a.mkv", BYTES)).toMatchObject({
      done: false,
      reason: "changed",
    });
    expect(app.disk.bytes("a.mkv")).toBeNull();
    expect(hidden(app)).toHaveLength(1);
  });

  test("a piece never becomes a file when the other ones just left", async () => {
    const { app, io } = await open({ files: { "a.mkv": BYTES } });
    const { adapter } = app.vault;
    const append = adapter.appendBinary.bind(adapter);
    let isFirst = true;
    adapter.appendBinary = async (path, data, options) => {
      if (path === "a.mkv" && isFirst) {
        // The user renames it once the plugin has looked at it.
        isFirst = false;
        app.disk.rename("a.mkv", "b.mkv");
      }
      await append(path, data, options);
    };
    expect(await receive(io, OTHER, "a.mkv", BYTES)).toMatchObject({
      done: false,
      reason: "changed",
    });
    expect(app.disk.bytes("a.mkv")).toBeNull();
    expect(app.disk.bytes("b.mkv")).toEqual(OTHER.slice(0, WHOLE));
    expect(hidden(app)).toHaveLength(1);
  });

  test("a full disk leaves the received content whole", async () => {
    const { app, io } = await open({ files: { "a.mkv": BYTES } });
    app.disk.faults.set("a.mkv", "partial");
    expect(await receive(io, OTHER, "a.mkv", BYTES)).toMatchObject({
      done: false,
      reason: "failed",
    });
    app.disk.faults.clear();
    const left = app.disk.bytes("a.mkv")!;
    expect(left).toEqual(OTHER.slice(0, left.length));
    const hash = await contentHash(OTHER);
    const before = await contentHash(left);
    expect((await io.adopt(hash, hash, "a.mkv", before, DATE)).done).toBe(true);
    expect(app.disk.bytes("a.mkv")).toEqual(OTHER);
  });

  test("a received content that the disk damaged never reaches the vault", async () => {
    const { app, io } = await open();
    const hash = await contentHash(OTHER);
    await io.partials.append(hash, BYTES);
    expect(await io.adopt(hash, hash, "a.mkv", null)).toMatchObject({
      done: false,
      reason: "failed",
    });
    expect(app.disk.bytes("a.mkv")).toBeNull();
    expect(hidden(app)).toEqual([]);
  });

  test("nothing of it passes for a change of the user", async () => {
    const { app, io } = await open({ files: { "a.mkv": BYTES } });
    const seen: string[] = [];
    const owner = new Component();
    void owner.load();
    watchVault(
      app as unknown as RealApp,
      io.own,
      owner as unknown as RealComponent,
      {
        onEvent: ({ kind }) => seen.push(kind),
        onModify: (path) => seen.push(path),
      },
    );
    await receive(io, OTHER, "a.mkv", BYTES);
    await receive(io, BYTES, "b.mkv", null);
    expect(app.vault.getFiles()).toHaveLength(2);
    expect(seen).toEqual([]);
  });

  test("the hidden files are listed, completed and deleted", async () => {
    const { io } = await open();
    const { partials } = io;
    expect(await partials.list()).toEqual([]);
    expect(await partials.open("x")).toBeNull();
    await partials.append("x", new Uint8Array());
    expect((await partials.open("x"))!.size).toBe(0);
    await partials.append("x", BYTES);
    expect((await partials.open("x"))!.size).toBe(100);
    expect(await partials.list()).toEqual(["x"]);
    await partials.remove("x");
    await partials.remove("x");
    expect(await partials.list()).toEqual([]);
  });
});
