// @vitest-environment happy-dom
import type { SettingDefinitionItem } from "obsidian";
import { beforeEach, describe, expect, test } from "vitest";
import {
  App,
  ConfirmationModal,
  ItemView,
  Menu,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  type MarkdownView,
  network,
  normalizePath,
  notices,
  requestUrl,
  response,
} from "./obsidian.js";

/**
 * A plugin without anything of its own.
 */
class EmptyPlugin extends Plugin {}

/**
 * A view with one line of text.
 */
class StatusView extends ItemView {
  /**
   * Get the identifier of the kind of view.
   *
   * @returns A name for this test.
   */
  getViewType(): string {
    return "status";
  }

  /**
   * Get the title of the tab.
   *
   * @returns A title for this test.
   */
  getDisplayText(): string {
    return "Sync status";
  }

  /**
   * Draw the only line.
   */
  protected override async onOpen(): Promise<void> {
    this.contentEl.createDiv({ cls: "line", text: "Synced" });
  }
}

/**
 * Click an element as the user does, and let its handler run.
 *
 * @param element The element to click.
 */
async function click(element: Element | null | undefined): Promise<void> {
  element!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * The app of the running test.
 */
let app: App;

beforeEach(async () => {
  app = await new App().start();
  notices.length = 0;
  network.requests.length = 0;
});

describe("a simulated app", () => {
  test("what a plugin adds leaves with it", async () => {
    const plugin = new EmptyPlugin(app);
    await plugin.load();
    const done: string[] = [];
    plugin.addCommand({
      id: "sync-now",
      name: "Sync now",
      callback: () => done.push("sync"),
    });
    plugin.addCommand({
      id: "unlock",
      name: "Unlock",
      checkCallback: (checking) => {
        if (!checking) {
          done.push("unlock");
        }
        return false;
      },
    });
    plugin.addRibbonIcon("cloud", "Sync", () => done.push("ribbon"));
    plugin.addStatusBarItem().setText("Synced");
    plugin.registerObsidianProtocolHandler("atproto", ({ code }) =>
      done.push(code!),
    );
    plugin.registerView("status", (leaf) => new StatusView(leaf));

    expect(app.commands.get("atproto:sync-now")?.name).toBe(
      "Sync AT Protocol: Sync now",
    );
    expect(app.runCommand("atproto:sync-now")).toBe(true);
    expect(app.runCommand("atproto:unlock")).toBe(false);
    await click(app.ribbon[0]?.element);
    await app.openLink("atproto", { code: "secret" });
    expect(done).toEqual(["sync", "ribbon", "secret"]);
    expect(app.statusBar[0]?.textContent).toBe("Synced");

    plugin.unload();
    expect([app.commands.size, app.viewCreators.size]).toEqual([0, 0]);
    expect([app.ribbon, app.statusBar]).toEqual([[], []]);
    expect(app.protocolHandlers.size).toBe(0);
  });

  test("a view opens once in its sidebar", async () => {
    app.viewCreators.set("status", (leaf) => new StatusView(leaf));
    const leaf = await app.workspace.ensureSideLeaf("status", "right");
    expect(await app.workspace.ensureSideLeaf("status", "right")).toBe(leaf);
    expect(leaf.view.containerEl.textContent).toBe("Synced");
    expect(app.workspace.getLeavesOfType("status")).toEqual([leaf]);
    leaf.detach();
    expect(app.workspace.getLeavesOfType("status")).toEqual([]);
  });

  test("an editor puts its unsaved change back on a new version", async () => {
    const file = await app.vault.create("a.md", "one\ntwo\n");
    const leaf = app.workspace.getLeaf();
    await leaf.openFile(file);
    const { editor } = leaf.view as MarkdownView;
    editor.setValue("one\ntwo\ntyped\n");
    await app.vault.modify(file, "zero\none\ntwo\n");
    await app.vault.adapter.exists("a.md");
    expect(editor.getValue()).toBe("zero\none\ntwo\ntyped\n");
    expect(notices).toHaveLength(1);
  });

  test("the settings are drawn, checked, stored and refreshed", async () => {
    const plugin = new EmptyPlugin(app);
    plugin.settings = { auto: false, delay: 10 };
    const done: string[] = [];
    const tab = new (class extends PluginSettingTab {
      /**
       * Describe a page with each kind of row.
       *
       * @returns A group, and a row on its own.
       */
      override getSettingDefinitions(): SettingDefinitionItem[] {
        const { settings } = this.plugin as { settings: { auto: boolean } };
        return [
          {
            type: "group",
            heading: "Sync",
            items: [
              { name: "Automatic", control: { type: "toggle", key: "auto" } },
              {
                name: "Folders",
                visible: () => settings.auto,
                control: {
                  type: "textarea",
                  key: "folders",
                  validate: (value) =>
                    value.includes("..") ? "Not a folder." : undefined,
                },
              },
              { name: "Sync now", action: () => done.push("action") },
            ],
          },
          {
            name: "Account",
            render: (setting) => {
              setting.addButton((button) =>
                button
                  .setButtonText("Sign in")
                  .onClick(() => done.push("sign in")),
              );
            },
          },
        ];
      }
    })(app, plugin);
    tab.update();
    const rows = [...tab.containerEl.querySelectorAll(".setting-item")];
    const [automatic, folders, now, account] = rows as HTMLElement[];
    expect(rows).toHaveLength(4);
    expect(folders!.style.display).toBe("none");
    await click(automatic!.querySelector(".checkbox-container"));
    expect(folders!.style.display).toBe("");
    expect(await plugin.loadData()).toEqual({ auto: true, delay: 10 });

    const area = folders!.querySelector("textarea")!;
    area.value = "..";
    area.dispatchEvent(new Event("input"));
    await click(now);
    expect(folders!.textContent).toContain("Not a folder.");
    await click(account!.querySelector("button"));
    expect(done).toEqual(["action", "sign in"]);
    expect(await plugin.loadData()).toEqual({ auto: true, delay: 10 });
  });

  test("a confirmation closes after its button, or stays when asked to", async () => {
    const modal = new ConfirmationModal(app).setTitle("Delete 12 files?");
    let answer = true;
    modal.addButton((button) =>
      button.setButtonText("Delete").onClick(() => answer),
    );
    modal.addCancelButton();
    modal.open();
    expect(document.body.textContent).toContain("Delete 12 files?");
    const button = modal.buttonContainerEl.querySelector("button");
    await click(button);
    expect(modal.containerEl.isConnected).toBe(true);
    answer = false;
    await click(button);
    expect(modal.containerEl.isConnected).toBe(false);
  });

  test("a disabled button and a disabled line of a menu do nothing", async () => {
    const done: string[] = [];
    const parent = createDiv();
    new Setting(parent).addButton((button) =>
      button.onClick(() => done.push("button")).setDisabled(true),
    );
    await click(parent.querySelector("button"));
    const menu = new Menu().addItem((item) =>
      item
        .setTitle("Show history")
        .setDisabled(true)
        .onClick(() => done.push("line")),
    );
    await menu.item("Show history")?.choose();
    expect(done).toEqual([]);
  });

  test("secrets and local values follow the rules of the app", () => {
    app.secretStorage.setSecret("atproto-key", "");
    expect(app.secretStorage.getSecret("atproto-key")).toBe("");
    expect(() => app.secretStorage.setSecret("Bad_Id", "x")).toThrow();
    app.saveLocalStorage("atproto-locked", { on: true });
    expect(app.loadLocalStorage("atproto-locked")).toEqual({ on: true });
    app.saveLocalStorage("atproto-locked", 0);
    expect(app.loadLocalStorage("atproto-locked")).toBeNull();
  });

  test("a request fails without an answer, and on an error status", async () => {
    await expect(requestUrl("https://pds.test")).rejects.toThrow("net::");
    network.answer = () => response(404, { error: "NotFound" });
    const bytes = new Uint8Array([1]) as unknown as ArrayBuffer;
    const request = { url: "https://pds.test", method: "POST", body: bytes };
    await expect(requestUrl(request)).rejects.toMatchObject({ status: 404 });
    const answer = await requestUrl({ ...request, throw: false });
    expect(answer.json).toEqual({ error: "NotFound" });
    // The app sends a text or an exact buffer, and drops the rest in silence.
    expect(network.requests[2]).not.toHaveProperty("body");
  });

  test("paths and notices have the form of the app", () => {
    expect(normalizePath("\\a//b\u00a0c/")).toBe("a/b c");
    expect(normalizePath("e\u0301.md")).toBe("\u00e9.md");
    new Notice("Synced");
    expect(notices).toEqual(["Synced"]);
  });
});
