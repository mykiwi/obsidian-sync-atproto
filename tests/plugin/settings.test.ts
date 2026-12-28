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
  server,
  setUp,
  startLinked,
  sync,
  untilSynced,
} from "../helpers/plugin.js";
import { App, notices, type Plugin } from "../mocks/obsidian.js";
import { title } from "../ui/screen-kit.js";

vi.mock("../../src/core/auth/gateway.js", () => import("../helpers/plugin.js"));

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
  for (const plugin of plugins) {
    plugin.unload();
  }
  await breathe();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

/**
 * Get the controller of a plugin.
 *
 * @param plugin The plugin to look into.
 * @returns What the screens use.
 */
function controllerOf(plugin: Plugin): SyncApp {
  return plugin["sync" as never];
}

/**
 * Draw the settings of the plugin, as the app does when they open.
 *
 * @param app The app that shows them.
 * @returns The function that takes the rows down, as when they close.
 */
function openSettings(app: App): () => Promise<void> {
  const tab = app.settingTabs[0]!;
  document.body.append(tab.containerEl);
  tab.update();
  return async () => {
    tab.getSettingDefinitions = () => [];
    tab.update();
    tab.containerEl.remove();
    await breathe();
  };
}

describe("settings that stay open", () => {
  test("a device keeps the name that the setup gave it meanwhile", async () => {
    const app = new App({ files: { "Note.md": "x" } });
    const plugin = await enable(app, AtprotoPlugin);
    plugins.push(plugin);
    await app.start();
    const close = openSettings(app);
    await setUp(app, CREATION);
    await untilSynced(app);
    await close();
    expect(controllerOf(plugin).deviceName()).toBe("Laptop");
  });

  test("a folder that another tool excludes stays on the device", async () => {
    const { app, plugin } = await startLinked(AtprotoPlugin);
    plugins.push(plugin);
    const close = openSettings(app);
    app.disk.put(
      ".obsidian/plugins/atproto/data.json",
      JSON.stringify({ exclusions: ["Private"] }),
    );
    await (
      plugin as unknown as { onExternalSettingsChange(): Promise<void> }
    ).onExternalSettingsChange();
    await close();
    await app.vault.createFolder("Private");
    await app.vault.create("Private/Diary.md", "secret");
    await sync(app);
    const controller = controllerOf(plugin);
    expect(controller.settings().exclusions).toEqual(["Private"]);
    expect(controller.fileHistory("Private/Diary.md")).toEqual([]);
  });
});

test.each([
  ["a session that ended", true],
  ["a session that still works", false],
])(
  "a sign-in that the browser finishes after %s is told once",
  async (_, ended) => {
    const { app, plugin } = await startLinked(AtprotoPlugin);
    plugins.push(plugin);
    if (ended) {
      await controllerOf(plugin).signOut();
    }
    notices.length = 0;
    app.runCommand("atproto:sign-in");
    await breathe();
    expect(title()).toBe("Sign in again");
    await app.openLink("atproto-oauth", {
      state: "1",
      iss: "https://server.test",
      code: "2",
    });
    await quiet(100);
    expect(notices).toEqual(["You are signed in."]);
    expect(title()).toBeNull();
  },
);
