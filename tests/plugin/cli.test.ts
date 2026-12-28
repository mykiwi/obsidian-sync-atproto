// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { App as SyncApp } from "../../src/core/app/app.js";
import AtprotoPlugin from "../../src/obsidian/main.js";
import { FakePlatform, joinVault, settle } from "../helpers/fake-platform.js";
import {
  breathe,
  enable,
  reopen,
  server,
  startLinked,
  sync,
  untilSynced,
} from "../helpers/plugin.js";
import {
  App,
  type CliData,
  notices,
  type Plugin,
  pretendSystem,
} from "../mocks/obsidian.js";
import { title } from "../ui/screen-kit.js";

vi.mock("../../src/core/auth/gateway.js", () => import("../helpers/plugin.js"));

/**
 * The Obsidian that every test starts again.
 */
let app: App;

/**
 * The plugin of the test.
 */
let plugin: Plugin;

/**
 * The secret that opens the vault on another device.
 */
let recoveryKey: string;

beforeEach(() => {
  server.reset();
  notices.length = 0;
  vi.spyOn(window, "open").mockReturnValue(null);
});

afterEach(async () => {
  plugin.unload();
  pretendSystem("linux");
  await breathe();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

/**
 * Start with a vault that is linked.
 *
 * @param files The content of the disk, by path.
 */
async function start(files?: Record<string, string>): Promise<void> {
  ({ app, plugin, recoveryKey } = await startLinked(AtprotoPlugin, files));
}

/**
 * Run a command of the terminal, and read its answer.
 *
 * @param id The complete identifier.
 * @param parameters What follows it.
 */
async function run(
  id: string,
  parameters: CliData = {},
): Promise<Record<string, unknown>> {
  return JSON.parse(await app.runCli(id, parameters)) as Record<
    string,
    unknown
  >;
}

/**
 * Get the list of an answer.
 *
 * @param answer What the command said.
 */
function items(answer: Record<string, unknown>): Record<string, string>[] {
  return answer.items as Record<string, string>[];
}

describe("the commands of the terminal", () => {
  test("say that nothing is set up, and that Obsidian still starts", async () => {
    app = new App({ files: { "Note.md": "text" } });
    plugin = await enable(app, AtprotoPlugin);
    expect(await run("atproto")).toMatchObject({
      ok: true,
      state: "not-set-up",
      vault: null,
    });
    plugin.unload();

    await start();
    plugin.unload();
    await breathe();
    app = reopen(app);
    server.calls = [];
    plugin = await enable(app, AtprotoPlugin);
    expect(await run("atproto")).toMatchObject({ state: "starting" });
    expect(await run("atproto:sync")).toMatchObject({
      ok: false,
      error: { code: "starting" },
    });
    expect(server.calls).toEqual([]);
    await app.start();
  });

  test("are not on a phone, which has no terminal", async () => {
    pretendSystem("ios");
    app = new App();
    plugin = await enable(app, AtprotoPlugin);
    expect(app.cliCommands.size).toBe(0);
    expect(app.commands.size).toBeGreaterThan(0);
  });

  test("leave with the plugin", async () => {
    app = new App();
    plugin = await enable(app, AtprotoPlugin);
    plugin.unload();
    expect(app.cliCommands.size).toBe(0);
    plugin = await enable(app, AtprotoPlugin);
    expect(app.cliCommands.size).toBe(8);
  });

  test("send a change, show its history and bring the past back", async () => {
    await start();
    app.disk.put("Note.md", "second line\n");
    await app.vault.load();
    expect(await run("atproto:sync")).toMatchObject({
      ok: true,
      done: true,
      state: "synced",
    });
    const versions = items(await run("atproto:history", { path: "Note.md" }));
    expect(versions.map(({ kind }) => kind)).toEqual(["modified", "created"]);

    expect(
      await run("atproto:restore", {
        path: "Note.md",
        version: versions[1]!.version!,
      }),
    ).toMatchObject({ ok: true, done: true });
    expect(app.disk.text("Note.md")).toBe("first line\n");
    const vault = await run("atproto:history");
    expect(vault).toMatchObject({ next: null });
    expect(items(vault)).toHaveLength(3);
    expect(title()).toBeNull();
  });

  test("bring a deleted file back", async () => {
    await start({ "Gone.md": "the text", "Note.md": "text" });
    await app.vault.delete(app.vault.getFileByPath("Gone.md")!);
    await sync(app);
    expect(items(await run("atproto:deleted"))).toMatchObject([
      { path: "Gone.md", deletedBy: "Laptop" },
    ]);
    expect(await run("atproto:restore", { path: "Gone.md" })).toMatchObject({
      ok: true,
      done: true,
    });
    expect(app.disk.text("Gone.md")).toBe("the text");
    expect(await run("atproto:deleted")).toMatchObject({ total: 0 });
  });

  test("settle a conflict with another device", async () => {
    await start();
    const phone = new FakePlatform(server.account, { name: "Phone" });
    const { app: other } = await joinVault(phone, recoveryKey);
    phone.vault.put("Note.md", "from the phone\n");
    app.disk.put("Note.md", "from the laptop\n");
    await app.vault.load();
    await settle(other, phone.timers);
    await run("atproto:sync");
    await run("atproto:sync");
    const [conflict] = items(await run("atproto:conflicts"));
    expect(conflict).toMatchObject({ original: "Note.md", answer: null });
    const copy = app.disk.text(conflict!.copy!);
    expect(copy).toMatch(/^from the/u);

    expect(
      await run("atproto:resolve", { path: conflict!.copy!, keep: "copy" }),
    ).toMatchObject({ ok: true, done: true });
    expect(app.disk.text("Note.md")).toBe(copy);
    expect(app.disk.bytes(conflict!.copy!)).toBeNull();
    expect(await run("atproto")).toMatchObject({ conflicts: 0 });
    await other.stop();
  });

  test("report a large deletion, and leave the answer to the user", async () => {
    const names = Array.from({ length: 60 }, (_, index) => `Note ${index}.md`);
    await start(Object.fromEntries(names.map((name) => [name, name])));
    plugin.unload();
    await breathe();
    for (const name of names.slice(1)) {
      app.disk.drop(name);
    }
    app = reopen(app);
    plugin = await enable(app, AtprotoPlugin);
    await app.start();
    await untilSynced(app);
    const answer = await run("atproto:sync");
    expect(answer).toMatchObject({ deletionsWaiting: { total: 59 } });
    expect(await run("atproto")).toMatchObject({
      deletionsWaiting: { total: 59 },
    });
    expect(await run("atproto:deleted")).toMatchObject({ total: 0 });
  });

  test("say what to do once locked, and never show the key", async () => {
    await start();
    const controller: SyncApp = plugin["sync" as never];
    const secret = app.secretStorage
      .listSecrets()
      .map((id) => app.secretStorage.getSecret(id)!)
      .find((value) => value !== "")!;
    const said: string[] = [];
    for (const id of app.cliCommands.keys()) {
      said.push(await app.runCli(id, { path: "Note.md", keep: "both" }));
    }
    await controller.lock(null);
    for (const id of app.cliCommands.keys()) {
      said.push(await app.runCli(id, { path: "Note.md", keep: "both" }));
    }
    expect(said.join("\n")).not.toContain(secret);
    expect(await run("atproto:sync")).toMatchObject({
      ok: false,
      error: { code: "locked" },
    });
    expect(await run("atproto:history")).toMatchObject({
      ok: false,
      error: { code: "locked" },
    });
  });
});
