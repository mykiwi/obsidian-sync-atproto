// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { App as SyncApp } from "../../src/core/app/app.js";
import AtprotoPlugin from "../../src/obsidian/main.js";
import {
  breathe,
  CREATION,
  enable,
  quiet,
  reopen,
  server,
  setUp,
  startLinked,
  sync,
  untilSynced,
} from "../helpers/plugin.js";
import { App, type Plugin } from "../mocks/obsidian.js";

vi.mock("../../src/core/auth/gateway.js", () => import("../helpers/plugin.js"));

/**
 * One second, in milliseconds.
 */
const SECOND = 1_000;

/**
 * The application of the test, whose timers are fake.
 */
let app: App;

/**
 * The plugin of the test.
 */
let plugin: Plugin;

/**
 * What the page says of its visibility.
 */
let visibility: DocumentVisibilityState;

beforeEach(async () => {
  server.reset();
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(
    () => visibility,
  );
  vi.spyOn(window, "open").mockReturnValue(null);
  await start({ "Note.md": "first line\n", "Other.md": "other\n" });
});

afterEach(async () => {
  plugin.unload();
  await breathe();
  vi.useRealTimers();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

/**
 * Restart a linked device with fake timers, and wait for its first cycle.
 *
 * The assistant needs real timers, so the vault is created before.
 *
 * @param files The content of the disk, by path.
 */
async function start(files: Record<string, string>): Promise<void> {
  const device = await startLinked(AtprotoPlugin, files);
  device.plugin.unload();
  await breathe();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  app = reopen(device.app);
  plugin = await enable(app, AtprotoPlugin);
  await app.start();
  await untilSynced(app);
  await breathe();
  server.calls = [];
}

/**
 * Get the controller of the plugin.
 *
 * @returns What the screens use.
 */
function controller(): SyncApp {
  return plugin["sync" as never];
}

/**
 * Let the time pass, then let the plugin work.
 *
 * @param seconds How long to wait.
 */
async function pass(seconds: number): Promise<void> {
  vi.advanceTimersByTime(seconds * SECOND);
  await quiet(60);
}

/**
 * Count the cycles since the last look.
 *
 * @returns The number of times that the plugin asked for the head.
 */
function cycles(): number {
  const count = server.calls.filter((name) => name === "getHead").length;
  server.calls = [];
  return count;
}

/**
 * Write in a note as another program does.
 *
 * @param path The note.
 * @param text The new content.
 */
async function write(path: string, text: string): Promise<void> {
  await app.vault.modify(app.vault.getFileByPath(path)!, text);
}

/**
 * Put the application in front, or behind another one.
 *
 * @param state The new state of the page.
 */
async function show(state: DocumentVisibilityState): Promise<void> {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
  await quiet(60);
}

describe("a modification", () => {
  test("is sent 10 seconds after the last one", async () => {
    await write("Note.md", "one\n");
    await pass(6);
    await write("Note.md", "two\n");
    await pass(9);
    expect(cycles()).toBe(0);
    await pass(1);
    expect(server.calls).toContain("applyWrites");
    expect(controller().fileHistory("Note.md")).toHaveLength(2);
  });

  test("of the active note waits 30 seconds, and 3 minutes at most", async () => {
    await app.workspace.getLeaf().openFile(app.vault.getFileByPath("Note.md")!);
    await quiet(60);
    server.calls = [];
    await write("Note.md", "one\n");
    await pass(29);
    expect(cycles()).toBe(0);
    await write("Note.md", "two\n");
    await pass(29);
    expect(cycles()).toBe(0);
    for (let turn = 0; turn < 5; turn += 1) {
      await write("Note.md", `turn ${turn}\n`);
      await pass(20);
    }
    // 158 seconds passed since the first modification.
    expect(cycles()).toBe(0);
    await write("Note.md", "last\n");
    await pass(21);
    await write("Note.md", "really last\n");
    await pass(1);
    expect(server.calls).toContain("applyWrites");
  });

  test.each([
    ["a new note", () => app.vault.create("New.md", "text")],
    [
      "a rename",
      () => app.vault.rename(app.vault.getFileByPath("Note.md")!, "Renamed.md"),
    ],
    [
      "a deletion",
      () => app.fileManager.trashFile(app.vault.getFileByPath("Note.md")!),
    ],
  ] as [string, () => Promise<unknown>][])(
    "can be %s",
    async (_name, change) => {
      await change();
      await pass(9);
      expect(cycles()).toBe(0);
      await pass(1);
      expect(server.calls).toContain("applyWrites");
    },
  );

  test("of the settings folder or of an empty folder starts nothing", async () => {
    app.disk.put(".obsidian/workspace.json", "{}");
    await app.vault.adapter.notice(".obsidian/workspace.json");
    await app.vault.createFolder("Empty");
    await pass(11);
    expect(cycles()).toBe(0);
  });

  test("of a note that moved and changed at once stays in its history", async () => {
    await app.vault.rename(app.vault.getFileByPath("Note.md")!, "Moved.md");
    await write("Moved.md", "nothing in common with the text before\n");
    await pass(10);
    const versions = controller().fileHistory("Moved.md");
    expect(versions[versions.length - 1]!.path).toBe("Note.md");
    expect(controller().deletedFiles()).toEqual([]);
  });

  test("of a folder that moved takes the history of its notes along", async () => {
    await app.vault.createFolder("Old");
    await app.vault.create("Old/In.md", "inside\n");
    await pass(10);
    await app.vault.rename(app.vault.getFolderByPath("Old")!, "New");
    await write("New/In.md", "completely different now\n");
    await pass(10);
    const versions = controller().fileHistory("New/In.md");
    expect(versions[versions.length - 1]!.path).toBe("Old/In.md");
    expect(controller().deletedFiles()).toEqual([]);
  });
});

describe("the user", () => {
  beforeEach(async () => {
    await app.workspace.getLeaf().openFile(app.vault.getFileByPath("Note.md")!);
    await quiet(60);
    server.calls = [];
  });

  test("who goes to another tab sends the note at once", async () => {
    await write("Note.md", "changed\n");
    await pass(1);
    expect(cycles()).toBe(0);
    app.workspace.getLeaf("tab");
    await quiet(60);
    expect(server.calls).toContain("applyWrites");
  });

  test("who opens another note in the same tab sends the first one at once", async () => {
    await write("Note.md", "changed\n");
    await pass(1);
    expect(cycles()).toBe(0);
    await app.workspace
      .getLeaf()
      .openFile(app.vault.getFileByPath("Other.md")!);
    await quiet(60);
    expect(server.calls).toContain("applyWrites");
  });

  test("who leaves Obsidian sends what remains", async () => {
    await write("Note.md", "changed\n");
    await show("hidden");
    expect(server.calls).toContain("applyWrites");
  });

  test("who leaves Obsidian or changes tab without a change starts nothing", async () => {
    await show("hidden");
    app.workspace.getLeaf("tab");
    await quiet(60);
    expect(cycles()).toBe(0);
  });

  test("who comes back gets what the other devices sent", async () => {
    await show("hidden");
    expect(cycles()).toBe(0);
    await show("visible");
    expect(cycles()).toBe(1);
  });

  test("whose network comes back does not wait for the next attempt", async () => {
    server.account.offline = true;
    await write("Note.md", "changed\n");
    await pass(30);
    expect(app.statusBar[0]!.textContent).toBe("Offline");
    server.account.offline = false;
    server.calls = [];
    window.dispatchEvent(new Event("online"));
    await quiet(60);
    expect(server.calls).toContain("applyWrites");
    await untilSynced(app);
  });
});

describe("a device at rest", () => {
  test("asks for the head after 30 seconds, then less and less, up to 5 minutes", async () => {
    const waits: number[] = [];
    let since = 0;
    for (let time = 0; time < 40 * 60; time += 5) {
      vi.advanceTimersByTime(5 * SECOND);
      await breathe(30);
      since += 5;
      if (cycles() > 0) {
        waits.push(since);
        since = 0;
      }
    }
    expect(waits[0]).toBeLessThanOrEqual(45);
    expect(waits[1]!).toBeGreaterThan(waits[0]!);
    expect(waits.slice(-1)).toEqual([300]);
    expect(Math.max(...waits)).toBeLessThanOrEqual(305);
  });

  test("does not take what it writes for a change of the user", async () => {
    vi.useRealTimers();
    const other = new App();
    const otherPlugin = await enable(other, AtprotoPlugin);
    await other.start();
    const shown = app;
    try {
      const { recoveryKey } = await joinFrom(other);
      expect(recoveryKey).toBe("");
      await sync(other);
      await other.vault.create("Far.md", "from the other device\n");
      await other.vault.rename(
        other.vault.getFileByPath("Other.md")!,
        "Elsewhere.md",
      );
      await other.fileManager.trashFile(other.vault.getFileByPath("Note.md")!);
      await sync(other, 2);
      const changed = vi.spyOn(controller(), "changed");
      const noted = vi.spyOn(controller(), "note");
      await sync(shown, 2);
      expect(
        shown.disk.paths().filter((path) => !path.startsWith(".")),
      ).toEqual(["Elsewhere.md", "Far.md"]);
      expect(changed).not.toHaveBeenCalled();
      expect(noted).not.toHaveBeenCalled();
    } finally {
      otherPlugin.unload();
      await breathe();
    }
  });
});

/**
 * Join the vault of the test from another device.
 *
 * @param other The app of that device.
 * @returns What the assistant showed.
 */
function joinFrom(other: App): ReturnType<typeof setUp> {
  const recoveryKey = controller().generateRecoveryKey();
  return controller()
    .changeRecoveryKey(recoveryKey)
    .then(() =>
      setUp(other, {
        ...CREATION,
        device: "Phone",
        create: undefined,
        secret: recoveryKey,
      }),
    );
}

describe("a device without automatic sync", () => {
  /**
   * Change the file of the settings, as another program does.
   *
   * @param settings The new content.
   */
  async function edit(settings: object): Promise<void> {
    app.disk.put(
      ".obsidian/plugins/atproto/data.json",
      JSON.stringify(settings),
    );
    await (
      plugin as unknown as { onExternalSettingsChange(): Promise<void> }
    ).onExternalSettingsChange();
  }

  const ways: [string, (autoSync: boolean) => Promise<void>][] = [
    ["the settings", (autoSync) => controller().updateSettings({ autoSync })],
    ["another program", (autoSync) => edit({ autoSync })],
  ];

  test.each(ways)("works only when asked, once %s said so", async (_, set) => {
    await set(false);
    expect(controller().settings().autoSync).toBe(false);
    await quiet(60);
    server.calls = [];
    await write("Note.md", "changed\n");
    await pass(600);
    await show("hidden");
    await show("visible");
    window.dispatchEvent(new Event("online"));
    await quiet(60);
    expect(cycles()).toBe(0);
  });

  test.each(ways)("sends when asked, whatever %s said", async (_, set) => {
    await set(false);
    await quiet(60);
    server.calls = [];
    await write("Note.md", "changed\n");
    app.runCommand("atproto:sync-now");
    await quiet(100);
    expect(server.calls).toContain("applyWrites");
  });

  test.each(ways)("starts again when %s allows it", async (_, set) => {
    await set(false);
    await pass(600);
    await write("Note.md", "changed\n");
    server.calls = [];
    await set(true);
    await pass(30);
    expect(server.calls).toContain("applyWrites");
  });
});
