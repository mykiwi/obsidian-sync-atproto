// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { App as SyncApp } from "../../src/core/app/app.js";
import AtprotoPlugin from "../../src/obsidian/main.js";
import { closeWindows } from "../../src/obsidian/ui/common.js";
import {
  breathe,
  enable,
  link,
  quiet,
  server,
  setUp,
  CREATION,
  startLinked,
  statusOf,
  sync,
  until,
  untilSynced,
} from "../helpers/plugin.js";
import { App, Menu, notices, type Plugin } from "../mocks/obsidian.js";
import { click, said, title, type } from "../ui/screen-kit.js";

vi.mock("../../src/core/auth/gateway.js", () => import("../helpers/plugin.js"));

/**
 * The commands, without the prefix of the plugin.
 */
const COMMANDS = [
  "set-up",
  "sync-now",
  "unlock",
  "show-status",
  "show-file-history",
  "show-vault-history",
  "show-conflicts",
  "restore-deleted-files",
  "sign-in",
];

/**
 * The commands of a linked vault, whatever its state.
 */
const LINKED = COMMANDS.filter(
  (id) => !["set-up", "unlock", "show-file-history"].includes(id),
);

/**
 * The Obsidian that every test starts again.
 */
let app: App;

/**
 * The plugin of the test.
 */
let plugin: Plugin;

beforeEach(() => {
  server.reset();
  notices.length = 0;
  vi.spyOn(window, "open").mockReturnValue(null);
});

afterEach(async () => {
  plugin.unload();
  await breathe();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

/**
 * Get the controller of the plugin, to bring it to a state.
 *
 * @returns What the screens use.
 */
function controller(): SyncApp {
  return plugin["sync" as never];
}

/**
 * Start without any vault.
 *
 * @param files The content of the disk, by path.
 */
async function startAlone(files: Record<string, string> = {}): Promise<void> {
  app = new App({ files });
  plugin = await enable(app, AtprotoPlugin);
  await app.start();
}

/**
 * Start with a vault that is linked.
 *
 * @param files The content of the disk, by path.
 */
async function startWithVault(files?: Record<string, string>): Promise<void> {
  ({ app, plugin } = await startLinked(AtprotoPlugin, files));
}

/**
 * Show a note in the active tab.
 *
 * @param path Where the note is in the vault.
 */
async function openNote(path: string): Promise<void> {
  await app.workspace.getLeaf().openFile(app.vault.getFileByPath(path)!);
}

/**
 * List what the palette shows now.
 *
 * @returns The identifiers, without the prefix of the plugin.
 */
function available(): string[] {
  return COMMANDS.filter(
    (id) => app.commands.get(`atproto:${id}`)!.checkCallback!(true) === true,
  );
}

/**
 * Run a command that has to be available.
 *
 * @param id The identifier, without the prefix of the plugin.
 */
async function run(id: string): Promise<void> {
  expect(app.runCommand(`atproto:${id}`)).toBe(true);
  await breathe();
}

describe("the commands that are offered", () => {
  test("before the setup: the setup and the status", async () => {
    await startAlone({ "Note.md": "text" });
    await openNote("Note.md");
    expect(available()).toEqual(["set-up", "show-status"]);
    expect(app.runCommand("atproto:sync-now")).toBe(false);
  });

  test("with a vault: all but the setup and the unlocking", async () => {
    await startWithVault();
    expect(available()).toEqual(LINKED);
    await openNote("Note.md");
    expect(available()).toEqual(
      COMMANDS.filter((id) => id !== "set-up" && id !== "unlock"),
    );
  });

  test("once locked: the unlocking too", async () => {
    await startWithVault();
    await controller().lock(null);
    expect(statusOf(app)).toBe("Locked");
    expect(available()).toEqual(
      COMMANDS.filter((id) => LINKED.includes(id) || id === "unlock"),
    );
  });

  test("once signed out: the sign-in", async () => {
    await startWithVault();
    await controller().signOut();
    expect(statusOf(app)).toBe("Sign in again");
    expect(available()).toEqual(LINKED);
  });

  test("once disconnected: the setup again", async () => {
    await startWithVault();
    await controller().disconnect();
    expect(available()).toEqual(["set-up", "show-status"]);
    expect(
      [...app["local"].keys()].filter((key) => /link|account/u.test(key)),
    ).toEqual([]);
    expect(
      app.secretStorage
        .listSecrets()
        .map((id) => app.secretStorage.getSecret(id)),
    ).toEqual([""]);
    expect(app.disk.text("Note.md")).toBe("first line\n");
  });

  test("checking a command does nothing", async () => {
    await startWithVault();
    await openNote("Note.md");
    server.calls = [];
    available();
    await quiet(100);
    expect(server.calls).toEqual([]);
    expect(title()).toBeNull();
    expect(app.workspace.leaves).toHaveLength(1);
  });
});

describe("the screens that the commands open", () => {
  const windows: [string, string, string][] = [
    ["show-status", "Sync status", "Synced at"],
    ["show-conflicts", "Conflicts", "There is no conflict"],
    ["restore-deleted-files", "Deleted files", ""],
    ["sign-in", "Sign in again", "Link of the last page"],
  ];

  test.each(windows)("%s opens its window once", async (id, name, text) => {
    await startWithVault();
    await run(id);
    await run(id);
    expect(title()).toBe(name);
    expect(said()).toContain(text);
    expect(document.querySelectorAll(".modal")).toHaveLength(1);
  });

  test("set-up opens the assistant, once", async () => {
    await startAlone();
    await run("set-up");
    await run("set-up");
    expect(title()).toBe("Set up sync");
    expect(said()).toContain("Step 1 of 4: Account");
    expect(document.querySelectorAll(".modal")).toHaveLength(1);
  });

  test("unlock takes the recovery key, and the notes go on", async () => {
    await startAlone({ "Note.md": "text" });
    const { recoveryKey } = await setUp(app, CREATION);
    await untilSynced(app);
    await controller().lock(null);
    await app.vault.create("Later.md", "written while locked");
    await run("sync-now");
    expect(title()).toBe("Unlock this device");
    type("Passphrase or recovery key", recoveryKey);
    await click("Unlock");
    await until("the end of the window", () => title() === null);
    expect(notices).toContain("This device is unlocked.");
    await untilSynced(app);
    expect(controller().fileHistory("Later.md")).toHaveLength(1);
  });

  test("sign-in only asks for the account of the vault", async () => {
    await startWithVault();
    await controller().signOut();
    server.begun = [];
    await run("sign-in");
    await until("the link", () => link() !== null);
    expect(server.begun).toEqual([server.account.did]);
    type("Link of the last page", "https://return.test/#state=1&code=2");
    await click("Finish sign-in");
    await untilSynced(app);
    expect(server.answers.slice(-1)).toEqual([
      "https://return.test/#state=1&code=2",
    ]);
  });

  test("sync-now sends what changed without waiting", async () => {
    await startWithVault();
    await app.vault.create("New.md", "text");
    server.calls = [];
    await sync(app);
    expect(server.calls).toContain("applyWrites");
    expect(controller().fileHistory("New.md")).toHaveLength(1);
  });

  test("sync-now uses a key that the system did not give at the start", async () => {
    await startWithVault();
    const [id] = app.secretStorage.listSecrets();
    const key = app.secretStorage.getSecret(id!)!;
    plugin.unload();
    await breathe();
    app.secretStorage.setSecret(id!, "");
    plugin = await enable(app, AtprotoPlugin);
    await until("a locked state", () => controller().vaultName() !== null);
    await quiet(50);
    expect(controller().status().activity.kind).toBe("locked");
    // Without the key, the command still asks for what is missing.
    await run("sync-now");
    expect(title()).toBe("Unlock this device");
    closeWindows(controller());
    app.secretStorage.setSecret(id!, key);
    await run("sync-now");
    await until(
      "a synced state",
      () => controller().status().activity.kind === "synced",
    );
    expect(title()).toBeNull();
  });

  test("restore-deleted-files does not claim to restore a lost content", async () => {
    await startWithVault({ "Gone.md": "the lost text", "Note.md": "text" });
    const [vault] = server.account.vaults.values();
    const { items } = await vault!.connect().listKeys("pack");
    await app.vault.delete(app.vault.getFileByPath("Gone.md")!);
    await sync(app);
    for (const { key } of items) {
      vault!.deleteRecord("pack", key);
    }
    notices.length = 0;
    await run("restore-deleted-files");
    document
      .querySelector<HTMLInputElement>(".atproto-deleted-file input")!
      .click();
    await click("Restore 1 file");
    await quiet(100);
    expect(notices).toEqual([]);
    expect(said()).toContain("The server does not have its content.");
    expect(title()).toBe("Deleted files");
    closeWindows(controller());
  });

  test("show-file-history follows the active file, in one tab of the side bar", async () => {
    await startWithVault({ "a.md": "a", "b.md": "b" });
    await openNote("a.md");
    await run("show-file-history");
    const leaves = () => app.workspace.getLeavesOfType("atproto-file-history");
    expect(leaves()).toHaveLength(1);
    expect(leaves()[0]!.side).toBe("right");
    expect(leaves()[0]!.view.containerEl.textContent).toContain("a.md");
    await openNote("b.md");
    await run("show-file-history");
    expect(leaves()).toHaveLength(1);
    expect(leaves()[0]!.view.containerEl.textContent).toContain("b.md");
    expect(leaves()[0]!.view.containerEl.textContent).toContain("Laptop");
  });

  test("show-vault-history goes back to the tab that shows it", async () => {
    await startWithVault();
    await run("show-vault-history");
    await run("show-vault-history");
    const leaves = app.workspace.getLeavesOfType("atproto-vault-history");
    expect(leaves).toHaveLength(1);
    expect(leaves[0]!.side).toBe("main");
    expect(app.workspace.activeLeaf).toBe(leaves[0]);
    expect(leaves[0]!.view.containerEl.textContent).toContain("Note.md");
  });
});

describe("the menu of a file", () => {
  /**
   * Open the menu of something in the list of files.
   *
   * @param path The file or the folder.
   * @returns The menu, as the plugins filled it.
   */
  function menuOf(path: string): Menu {
    const menu = new Menu();
    app.workspace.trigger(
      "file-menu",
      menu,
      app.vault.getAbstractFileByPath(path),
      "file-explorer-context-menu",
    );
    return menu;
  }

  test("shows the history of that file, active or not", async () => {
    await startWithVault({ "a.md": "a", "Folder/b.png": "b" });
    await openNote("a.md");
    expect(menuOf("Folder").items).toEqual([]);
    const item = menuOf("Folder/b.png").item("Show history")!;
    await item.choose();
    await breathe();
    const [leaf] = app.workspace.getLeavesOfType("atproto-file-history");
    expect(leaf!.view.containerEl.textContent).toContain("Folder/b.png");
  });

  test("has nothing before the setup", async () => {
    await startAlone({ "a.md": "a" });
    expect(menuOf("a.md").items).toEqual([]);
  });
});

describe("the ribbon and the status bar", () => {
  test("open the status, with the mouse or the keyboard", async () => {
    await startWithVault();
    const opens = [
      () => app.ribbon[0]!.element.click(),
      () => app.statusBar[0]!.click(),
      () =>
        app.statusBar[0]!.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter" }),
        ),
    ];
    for (const open of opens) {
      open();
      await breathe();
      expect(title()).toBe("Sync status");
      closeWindows(controller());
      expect(title()).toBeNull();
    }
  });

  test("follow the state", async () => {
    await startAlone();
    const texts = () => [
      app.statusBar[0]!.textContent,
      app.ribbon[0]!.element.getAttribute("aria-label"),
    ];
    expect(texts()).toEqual([
      "Sync is not set up",
      "Sync status: Sync is not set up",
    ]);
    const seen = new Set<string>();
    controller().subscribe(() => seen.add(app.statusBar[0]!.textContent));
    await setUp(app, CREATION);
    await untilSynced(app);
    expect([...seen].some((text) => text.startsWith("Syncing"))).toBe(true);
    expect(texts()[1]).toMatch(/^Sync status: Synced at /u);
    server.account.offline = true;
    await run("sync-now");
    await until("the outage", () => statusOf(app) === "Offline");
    expect(texts()).toEqual(["Offline", "Sync status: Offline"]);
    server.account.offline = false;
    await sync(app);
    await controller().lock(null);
    expect(texts()).toEqual(["Locked", "Sync status: Locked"]);
  });
});
