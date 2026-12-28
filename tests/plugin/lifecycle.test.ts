// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  type MockInstance,
  test,
  vi,
} from "vitest";
import AtprotoPlugin from "../../src/obsidian/main.js";
import {
  breathe,
  CREATION,
  enable,
  link,
  quiet,
  reopen,
  server,
  setUp,
  startLinked,
  statusOf,
  until,
  untilSynced,
} from "../helpers/plugin.js";
import {
  App,
  network,
  notices,
  type Plugin,
  pretendSystem,
} from "../mocks/obsidian.js";
import { click, said, title, type } from "../ui/screen-kit.js";

vi.mock("../../src/core/auth/gateway.js", () => import("../helpers/plugin.js"));

/**
 * The plugins that a test loaded, to end them even when it fails.
 */
let plugins: Plugin[];

/**
 * The pages that the plugin opens in the browser.
 */
let opened: MockInstance;

beforeEach(() => {
  server.reset();
  plugins = [];
  notices.length = 0;
  network.requests.length = 0;
  opened = vi.spyOn(window, "open").mockReturnValue(null);
});

afterEach(async () => {
  server.before = null;
  for (const plugin of plugins) {
    plugin.unload();
  }
  await breathe();
  document.body.replaceChildren();
  pretendSystem("linux");
  vi.restoreAllMocks();
});

/**
 * Load the plugin, and remember to end it.
 *
 * @param app The app that loads it.
 * @returns The loaded plugin.
 */
async function load(app: App): Promise<Plugin> {
  const plugin = await enable(app, AtprotoPlugin);
  plugins.push(plugin);
  return plugin;
}

/**
 * Start a device whose vault is linked.
 *
 * @param files The content of the disk, by path.
 * @returns The device, once all is synchronized.
 */
async function linked(files?: Record<string, string>) {
  const device = await startLinked(AtprotoPlugin, files);
  plugins.push(device.plugin);
  return device;
}

/**
 * Follow every way to read the files of an app.
 *
 * @param app The app to follow.
 * @returns The spies.
 */
function watchReads(app: App): MockInstance[] {
  const { vault } = app;
  return [
    ...(
      ["exists", "stat", "list", "read", "readBinary", "process"] as const
    ).map((name) => vi.spyOn(vault.adapter, name) as unknown as MockInstance),
    ...(
      [
        "getFiles",
        "getAllLoadedFiles",
        "getFileByPath",
        "getAbstractFileByPath",
      ] as const
    ).map((name) => vi.spyOn(vault, name) as unknown as MockInstance),
  ];
}

/**
 * Count the subscriptions to the events of an app.
 *
 * @param app The app to look at.
 * @returns The number of callbacks that wait.
 */
function subscriptions(app: App): number {
  return app.vault["refs"].length + app.workspace["refs"].length;
}

describe("the start", () => {
  test("registers all that the user can see", async () => {
    const app = new App();
    await load(app);
    expect(
      Object.fromEntries(
        [...app.commands.values()].map(({ id, name }) => [id, name]),
      ),
    ).toEqual({
      "atproto:set-up": "Sync AT Protocol: Set up sync",
      "atproto:sync-now": "Sync AT Protocol: Sync now",
      "atproto:unlock": "Sync AT Protocol: Unlock this device",
      "atproto:show-status": "Sync AT Protocol: Show sync status",
      "atproto:show-file-history":
        "Sync AT Protocol: Show history of the current file",
      "atproto:show-vault-history": "Sync AT Protocol: Show vault history",
      "atproto:show-conflicts": "Sync AT Protocol: Show conflicts",
      "atproto:restore-deleted-files":
        "Sync AT Protocol: Restore deleted files",
      "atproto:sign-in": "Sync AT Protocol: Sign in again",
    });
    expect([...app.cliCommands.keys()]).toEqual([
      "atproto",
      "atproto:status",
      "atproto:sync",
      "atproto:history",
      "atproto:conflicts",
      "atproto:deleted",
      "atproto:restore",
      "atproto:resolve",
    ]);
    expect(app.ribbon).toHaveLength(1);
    expect(app.statusBar).toHaveLength(1);
    expect(app.settingTabs).toHaveLength(1);
    expect([...app.protocolHandlers.keys()]).toEqual(["atproto-oauth"]);
    expect(app.viewCreators.size).toBe(2);
    expect(statusOf(app)).toBe("Sync is not set up");
  });

  test("reads neither the vault nor the network before the layout is ready", async () => {
    const { app, plugin } = await linked();
    plugin.unload();
    await breathe();
    server.calls = [];

    const next = reopen(app);
    const reads = watchReads(next);
    await load(next);
    await quiet();
    expect(reads.flatMap((spy) => spy.mock.calls)).toEqual([]);
    expect(server.calls).toEqual([]);
    expect(network.requests).toEqual([]);

    await next.start();
    await untilSynced(next);
    expect(server.calls).toContain("restore");
    expect(server.calls).toContain("getHead");
  });

  test("does not take the files found at the start for new ones", async () => {
    const app = new App({ files: { "a.md": "a", "Folder/b.md": "b" } });
    const plugin = await load(app);
    const changed = vi.spyOn(plugin["sync" as never], "changed");
    await app.start();
    await breathe();
    expect(changed).not.toHaveBeenCalled();
    await app.vault.create("c.md", "c");
    expect(changed).toHaveBeenCalledTimes(1);
  });

  test("stays silent before the vault is set up", async () => {
    const app = new App({ files: { "a.md": "a" } });
    const reads = watchReads(app);
    await load(app);
    await app.start();
    await quiet();
    expect(reads.flatMap((spy) => spy.mock.calls)).toEqual([]);
    expect(server.calls).toEqual([]);
    expect(notices).toEqual([]);
    expect(title()).toBeNull();
  });

  test("keeps nothing personal in the file of the settings", async () => {
    const { app, recoveryKey } = await linked();
    const path = ".obsidian/plugins/atproto/data.json";
    await (
      plugins[0] as unknown as {
        sync: { updateSettings(patch: object): Promise<void> };
      }
    ).sync.updateSettings({ delayMs: 20_000 });
    const text = app.disk.text(path) ?? "";
    expect(Object.keys(JSON.parse(text) as object).sort()).toEqual([
      "autoSync",
      "confirmMassDeletions",
      "delayMs",
      "exclusions",
      "maxSize",
    ]);
    expect(text).not.toContain(recoveryKey);
  });

  test("works on a phone", async () => {
    pretendSystem("ios");
    const { app } = await linked();
    expect(opened).not.toHaveBeenCalled();
    expect(app.runCommand("atproto:show-status")).toBe(true);
    expect(title()).toBe("Sync status");
  });
});

describe("the end", () => {
  test("leaves nothing behind", async () => {
    const { app, plugin } = await linked();
    await app.workspace.getLeaf().openFile(app.vault.getFileByPath("Note.md")!);
    const before = subscriptions(new App()) + 1;
    app.runCommand("atproto:show-status");
    app.runCommand("atproto:show-conflicts");
    expect(document.querySelectorAll(".modal")).toHaveLength(2);

    plugin.unload();
    await breathe();
    expect(document.querySelectorAll(".modal")).toHaveLength(0);
    expect(app.commands.size).toBe(0);
    expect(app.settingTabs).toHaveLength(0);
    expect(app.ribbon).toHaveLength(0);
    expect(app.statusBar).toHaveLength(0);
    expect(app.protocolHandlers.size).toBe(0);
    expect(app.viewCreators.size).toBe(0);
    // Only the editor of the note still listens.
    expect(subscriptions(app)).toBe(before);

    server.calls = [];
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    await app.vault.create("later.md", "text");
    await quiet();
    expect(server.calls).toEqual([]);
  });

  test("leaves no timer and no open database", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { app, plugin } = await linkedWithFakeTimers();
      await app.vault.create("later.md", "text");
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      plugin.unload();
      await breathe();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    expect(await openDatabases()).toEqual([]);
  });

  test("during the preview of the assistant forgets the choices", async () => {
    const { app, plugin } = await atLastStep();
    plugin.unload();
    await quiet();
    expect(title()).toBeNull();
    expect(server.account.vaults.size).toBe(0);
    expect(await openDatabases()).toEqual([]);
    const next = reopen(app);
    await load(next);
    await next.start();
    expect(statusOf(next)).toBe("Sync is not set up");
  });

  test.each(["getHead", "listCommits"])(
    "of the assistant while it compares the files (%s) shows no error",
    async (step) => {
      const { plugin, recoveryKey } = await linked();
      plugin.unload();
      const other = new App({ files: { "Other.md": "other\n" } });
      await load(other);
      await other.start();
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let isHeld = false;
      other.runCommand("atproto:set-up");
      type("Account", CREATION.account);
      await click("Continue");
      await until("the page of the server", () => link() !== null);
      await other.openLink("atproto-oauth", { state: "1", code: "2" });
      await until("the vaults", () => said().includes("Its name appears"));
      await click("Open");
      type("Passphrase or recovery key", recoveryKey);
      await click("Open");
      await until("the name of the device", () => said().includes("Step 3"));
      server.before = async (name) => {
        if (name === step) {
          isHeld = true;
          await gate;
        }
      };
      await click("Continue");
      await until("the comparison", () => isHeld);
      notices.length = 0;
      await click("Cancel");
      await breathe();
      release();
      await quiet(100);
      expect(title()).toBeNull();
      expect(notices).toEqual([]);
    },
  );

  test("while the vault is being created starts no cycle afterwards", async () => {
    const { app, plugin } = await atLastStep();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.after = async (name) => {
      if (name === "createKeyring") {
        await gate;
      }
    };
    await click("Start");
    await until("the key record", () => server.calls.includes("createKeyring"));
    plugin.unload();
    await quiet(50);
    server.calls = [];
    release();
    await quiet();
    // The creation may finish its own check, but nothing else starts.
    expect(server.calls).not.toContain("getHead");
    expect(server.calls).not.toContain("applyWrites");

    // The vault that exists now can still be used.
    server.after = null;
    const next = reopen(app);
    await load(next);
    await next.start();
    if (statusOf(next) === "Sync is not set up") {
      next.runCommand("atproto:set-up");
      await until("the vaults", () => said().includes("Its name appears"));
    } else {
      await untilSynced(next);
    }
  });

  test("before the layout is ready prevents the start", async () => {
    const { app, plugin } = await linked();
    plugin.unload();
    await breathe();
    const next = reopen(app);
    const short = await load(next);
    short.unload();
    server.calls = [];
    await next.start();
    await quiet();
    expect(server.calls).toEqual([]);
    expect(subscriptions(next)).toBe(0);
    expect(await openDatabases()).toEqual([]);
  });
});

/**
 * Go through the assistant, up to the button that creates the vault.
 *
 * @returns The device, whose assistant shows its preview.
 */
async function atLastStep(): Promise<{ app: App; plugin: Plugin }> {
  const app = new App({ files: { "Note.md": "text" } });
  const plugin = await load(app);
  await app.start();
  await setUp(app, { ...CREATION, stopsAtPreview: true });
  expect(said()).toContain("Ready to start");
  return { app, plugin };
}

/**
 * Start a linked device while the timers are fake.
 *
 * The assistant needs real timers, so the device is set up before.
 *
 * @returns The device, once all is synchronized.
 */
async function linkedWithFakeTimers(): Promise<{ app: App; plugin: Plugin }> {
  vi.useRealTimers();
  const { app, plugin } = await linked();
  plugin.unload();
  await breathe();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const next = reopen(app);
  const again = await load(next);
  await next.start();
  await untilSynced(next);
  return { app: next, plugin: again };
}

/**
 * Find the local states that a plugin still holds.
 *
 * @returns The names of the databases that cannot be deleted at once.
 */
async function openDatabases(): Promise<string[]> {
  const held: string[] = [];
  for (const { name } of await indexedDB.databases()) {
    if (name!.includes("state")) {
      await new Promise<void>((resolve) => {
        const request = indexedDB.deleteDatabase(name!);
        request.onblocked = () => {
          held.push(name!);
          resolve();
        };
        request.onsuccess = () => resolve();
      });
    }
  }
  return held;
}
