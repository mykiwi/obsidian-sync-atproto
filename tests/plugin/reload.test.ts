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
  statusOf,
  sync,
  until,
  untilSynced,
} from "../helpers/plugin.js";
import { App, notices, type Plugin } from "../mocks/obsidian.js";
import { click, said, title, type } from "../ui/screen-kit.js";

vi.mock("../../src/core/auth/gateway.js", () => import("../helpers/plugin.js"));

/**
 * What the browser hands over at the end of a sign-in.
 */
const ANSWER = { state: "1", iss: "https://server.test", code: "2" };

/**
 * The plugins that a test loaded, to end them even when it fails.
 */
let plugins: Plugin[];

beforeEach(() => {
  server.reset();
  plugins = [];
  notices.length = 0;
  vi.spyOn(window, "open").mockReturnValue(null);
});

afterEach(async () => {
  server.reset();
  for (const plugin of plugins) {
    plugin.unload();
  }
  await breathe();
  document.body.replaceChildren();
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
 * Get the controller of a plugin.
 *
 * @param plugin The plugin to look into.
 * @returns What the screens use.
 */
function controllerOf(plugin: Plugin): SyncApp {
  return plugin["sync" as never];
}

describe("a plugin that is disabled then enabled", () => {
  test("goes on without asking anything", async () => {
    const { app, plugin } = await linked();
    plugin.unload();
    await app.vault.create("Meanwhile.md", "written while disabled\n");
    await app.vault.rename(app.vault.getFileByPath("Note.md")!, "Moved.md");
    server.begun = [];
    notices.length = 0;
    const again = await load(app);
    await untilSynced(app);
    await sync(app);
    expect(title()).toBeNull();
    expect(notices).toEqual([]);
    expect(server.begun).toEqual([]);
    const controller = controllerOf(again);
    expect(controller.vaultName()).toBe("Notes");
    expect(controller.deviceName()).toBe("Laptop");
    expect(controller.fileHistory("Meanwhile.md")).toHaveLength(1);
    expect(controller.fileHistory("Moved.md")).toHaveLength(2);
    expect(app.commands.size).toBe(9);
  });

  /**
   * Hold the next request of a kind.
   *
   * @param when Whether to hold the request, or the answer.
   * @param method The kind of request.
   * @returns Whether something is held, and how to let it go.
   */
  function hold(when: "before" | "after", method: string) {
    const held = { isHeld: false, release: (): void => undefined };
    const gate = new Promise<void>((resolve) => {
      held.release = resolve;
    });
    server[when] = async (name) => {
      if (name === method && !held.isHeld) {
        held.isHeld = true;
        await gate;
      }
    };
    return held;
  }

  /**
   * Check that the notes were neither doubled nor put aside.
   *
   * @param app The app to look at.
   * @param plugin The plugin that runs in it.
   * @param paths The notes that have to be there, each with one version.
   */
  function expectOnce(app: App, plugin: Plugin, paths: string[]): void {
    const model = controllerOf(plugin);
    expect(app.disk.paths().filter((path) => !/^\.|\/$/u.test(path))).toEqual(
      paths,
    );
    const { conflicts, problems } = model.status();
    expect({ conflicts, problems }).toEqual({ conflicts: 0, problems: 0 });
    const versions = model
      .vaultHistory(100)
      .flatMap((commit) => commit.versions.map(({ path }) => path));
    expect(versions.sort()).toEqual(paths);
  }

  test.each([
    ["before", "getHead"],
    ["before", "listOps"],
    ["before", "applyWrites"],
    ["after", "applyWrites"],
  ] as const)(
    "%s %s, in the middle of a cycle, sends each version once",
    async (when, method) => {
      const { app, plugin } = await linked();
      const held = hold(when, method);
      await app.vault.create("New.md", "new\n");
      app.runCommand("atproto:sync-now");
      await until("the request", () => held.isHeld);
      plugin.unload();
      const again = await load(app);
      await quiet(100);
      held.release();
      await quiet(100);
      await sync(app, 2);
      expectOnce(app, again, ["New.md", "Note.md"]);
    },
  );

  test("in the middle of a reception writes each note once", async () => {
    const { app, plugin, recoveryKey } = await linked();
    const other = new App({
      files: { "Far.md": "far\n", "Folder/Away.md": "away\n" },
    });
    await load(other);
    await other.start();
    await setUp(other, {
      ...CREATION,
      device: "Phone",
      create: undefined,
      secret: recoveryKey,
    });
    await sync(other, 2);
    const held = hold("after", "getPack");
    app.runCommand("atproto:sync-now");
    await until("the request", () => held.isHeld);
    plugin.unload();
    const again = await load(app);
    await quiet(100);
    held.release();
    await quiet(100);
    await sync(app, 2);
    expect(app.disk.text("Folder/Away.md")).toBe("away\n");
    expectOnce(app, again, ["Far.md", "Folder/Away.md", "Note.md"]);
  });
});

describe("a device that restarts", () => {
  test("without a place for its key asks to unlock, and only that", async () => {
    const app = new App({ files: { "Note.md": "text\n" } });
    app.secretStorage.available = false;
    const plugin = await load(app);
    await app.start();
    const { recoveryKey } = await setUp(app, CREATION);
    await untilSynced(app);
    expect(notices.join("\n")).toContain("The key cannot be stored");
    plugin.unload();
    await breathe();

    const next = reopen(app);
    next.secretStorage.available = false;
    await load(next);
    await next.start();
    await quiet();
    expect(statusOf(next)).toBe("Locked");
    next.runCommand("atproto:unlock");
    type("Passphrase or recovery key", recoveryKey);
    await click("Unlock");
    await untilSynced(next);
  });

  test("after a lock stays locked, even with the key back in the storage", async () => {
    const { app, plugin } = await linked();
    const [id] = app.secretStorage.listSecrets();
    const key = app.secretStorage.getSecret(id!)!;
    await controllerOf(plugin).lock(null);
    expect(app.secretStorage.getSecret(id!)).toBe("");
    plugin.unload();
    await breathe();
    const next = reopen(app);
    next.secretStorage.setSecret(id!, key);
    await load(next);
    await next.start();
    await quiet();
    expect(statusOf(next)).toBe("Locked");
  });

  test("without network starts anyway, and shows the history", async () => {
    const { app, plugin } = await linked();
    plugin.unload();
    await breathe();
    server.account.offline = true;
    const next = reopen(app);
    const again = await load(next);
    await next.start();
    await until("the outage", () => statusOf(next) === "Offline");
    expect(controllerOf(again).fileHistory("Note.md")).toHaveLength(1);
  });

  test("with settings that make no sense uses the default ones", async () => {
    const app = new App();
    app.disk.put(
      ".obsidian/plugins/atproto/data.json",
      '{"delayMs":-5,"maxSize":"big","exclusions":3,"handle":"old"}',
    );
    const plugin = await load(app);
    await app.start();
    expect(controllerOf(plugin).settings()).toEqual({
      autoSync: true,
      delayMs: 10_000,
      exclusions: [],
      maxSize: 1800 * 1024 * 1024,
      confirmMassDeletions: true,
    });
  });
});

describe("the link that comes back from the browser", () => {
  test("opens the assistant at the choice of the vault", async () => {
    const app = new App();
    await load(app);
    await app.start();
    await app.openLink("atproto-oauth", ANSWER);
    await until("the vaults", () => said().includes("Step 2 of 4"));
    expect(server.answers).toEqual([{ action: "atproto-oauth", ...ANSWER }]);
    expect(notices).toEqual(["You are signed in."]);
  });

  test("is accepted before the layout is ready", async () => {
    const app = new App();
    await load(app);
    await app.openLink("atproto-oauth", ANSWER);
    await app.start();
    await until("the vaults", () => said().includes("Step 2 of 4"));
  });

  test("brings the open assistant to its next step", async () => {
    const app = new App();
    await load(app);
    await app.start();
    app.runCommand("atproto:set-up");
    expect(said()).toContain("Step 1 of 4");
    await app.openLink("atproto-oauth", ANSWER);
    await until("the vaults", () => said().includes("Step 2 of 4"));
    expect(document.querySelectorAll(".modal")).toHaveLength(1);
  });

  test("lets a linked vault go on, without the assistant", async () => {
    const { app, plugin } = await linked();
    await controllerOf(plugin).signOut();
    await app.vault.create("Later.md", "written while signed out\n");
    app.runCommand("atproto:sign-in");
    await quiet(50);
    await app.openLink("atproto-oauth", ANSWER);
    await untilSynced(app);
    await quiet(50);
    expect(title()).toBeNull();
    expect(controllerOf(plugin).fileHistory("Later.md")).toHaveLength(1);
  });

  test("says why it failed, and changes nothing", async () => {
    const { app } = await linked();
    const before = statusOf(app);
    for (const gateway of server.gateways.values()) {
      vi.spyOn(gateway, "finish").mockRejectedValue(new Error("secret-code"));
    }
    vi.spyOn(console, "error").mockReturnValue(undefined);
    notices.length = 0;
    await app.openLink("atproto-oauth", ANSWER);
    await quiet(50);
    expect(notices).toHaveLength(1);
    expect(notices[0]).not.toContain("secret-code");
    expect(statusOf(app)).toBe(before);
    expect(title()).toBeNull();
  });
});
