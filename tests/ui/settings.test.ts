// @vitest-environment happy-dom
import type { App, Plugin as RealPlugin } from "obsidian";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { closeWindows, formatDate } from "../../src/obsidian/ui/common.js";
import { UserError } from "../../src/core/app/model.js";
import { AtprotoSettingTab } from "../../src/obsidian/ui/settings.js";
import { notices, Plugin } from "../mocks/obsidian.js";
import { MEGABYTE, reportOf } from "../helpers/storage.js";
import { FakeModel, settle } from "./fake-model.js";
import { button, cleanUp, startApp } from "./history-kit.js";
import { title } from "./screen-kit.js";

/**
 * A plugin that only holds the tab.
 */
class TestPlugin extends Plugin {}

describe("settings", () => {
  let model: FakeModel;
  let tab: AtprotoSettingTab;

  beforeEach(async () => {
    notices.length = 0;
    model = new FakeModel();
    const { app, fake } = await startApp();
    tab = new AtprotoSettingTab(
      app satisfies App,
      new TestPlugin(fake) as unknown as RealPlugin,
      model,
    );
    document.body.append(tab.containerEl);
    vi.spyOn(window, "open").mockReturnValue(null);
  });

  afterEach(() => {
    closeWindows(model);
    cleanUp();
    vi.restoreAllMocks();
  });

  /**
   * Draw the tab as the app does.
   */
  const draw = async () => {
    tab.update();
    await settle();
  };

  /**
   * List the rows that the user can see.
   */
  const rows = () =>
    Array.from(
      tab.containerEl.querySelectorAll<HTMLElement>(".setting-item"),
    ).filter((row) => row.isShown() && nameOf(row) !== "");

  /**
   * Read the title of a row.
   */
  const nameOf = (row: HTMLElement) =>
    row.querySelector(".setting-item-name")?.textContent ?? "";

  /**
   * Find a visible row by its title.
   *
   * @throws {Error} When there is no such row.
   */
  const row = (name: string) => {
    const found = rows().find((item) => nameOf(item) === name);
    if (!found) {
      throw new Error(`No row "${name}" in: ${rows().map(nameOf).join(", ")}`);
    }
    return found;
  };

  /**
   * Click on the button of a row.
   */
  const press = async (name: string, label = name) => {
    button(row(name), label).click();
    await settle();
  };

  /**
   * List the visible rows, without the titles of the groups.
   */
  const names = () =>
    rows()
      .filter((item) => !item.classList.contains("setting-item-heading"))
      .map(nameOf);

  test("show every row of a linked vault", async () => {
    await draw();
    expect(names()).toEqual([
      "Sync status",
      "Sign out",
      "Name",
      "Disconnect this device",
      "Key",
      "Change passphrase",
      "Create a new recovery key",
      "Passphrases and recovery keys",
      "Lock this device",
      "Sync automatically",
      "Delay after a change",
      "Excluded paths",
      "Maximum file size",
      "Confirm mass deletions",
      "Storage",
      "Device name",
      "Resync from scratch",
      "Copy debug info",
    ]);
    expect(row("Name").textContent).toContain("Notes");
    expect(row("Sign out").textContent).toContain("Signed in as alice.test.");
  });

  test("without a vault, the only action of the vault is to set it up", async () => {
    model.linkedVault = null;
    model.signedInAs = null;
    model.become({ kind: "not-set-up" });
    await draw();
    expect(names()).toEqual([
      "Sync status",
      "Sign in",
      "Set up sync",
      "Sync automatically",
      "Delay after a change",
      "Excluded paths",
      "Maximum file size",
      "Confirm mass deletions",
      "Device name",
      "Copy debug info",
    ]);
    await press("Set up sync");
    expect(title()).toBe("Set up sync");
    closeWindows(model);
    await press("Sign in");
    expect(title()).toBe("Set up sync");
  });

  test("a locked device only offers to unlock", async () => {
    model.linkedVault = "";
    model.become({ kind: "locked" });
    await draw();
    expect(names()).toContain("Unlock");
    for (const name of [
      "Change passphrase",
      "Create a new recovery key",
      "Passphrases and recovery keys",
      "Lock this device",
      "Resync from scratch",
    ]) {
      expect(names()).not.toContain(name);
    }
    expect(row("Name").textContent).toContain(
      "Unlock this device to see the name.",
    );
    await press("Unlock");
    expect(title()).toBe("Unlock this device");
  });

  test("follow the model without drawing the fields again", async () => {
    await draw();
    const name = row("Device name").querySelector("input")!;
    name.value = "Half a na";
    model.become({ kind: "signed-out" });
    expect(row("Sync status").textContent).toContain("Sign in again.");
    expect(names()).toContain("Sign in");
    expect(names()).not.toContain("Sign out");
    expect(row("Device name").querySelector("input")).toBe(name);
    expect(name.value).toBe("Half a na");
    await press("Sign in");
    expect(title()).toBe("Sign in again");
  });

  test.each([
    ["Disconnect this device", "Disconnect this device"],
    ["Change passphrase", "Change passphrase"],
    ["Create a new recovery key", "Create a new recovery key"],
    ["Lock this device", "Lock this device"],
    ["Resync from scratch", "Resync from scratch"],
  ])("%s opens its own window", async (name, opened) => {
    await draw();
    await press(name);
    expect(title()).toBe(opened);
  });

  test("never ask for a secret in the tab itself", async () => {
    await draw();
    expect(
      tab.containerEl.querySelectorAll('input[type="password"]'),
    ).toHaveLength(0);
    expect(
      Array.from(tab.containerEl.querySelectorAll("input, textarea")),
    ).toHaveLength(
      ["delay", "excluded paths", "size", "device name"].length +
        tab.containerEl.querySelectorAll('input[type="checkbox"]').length,
    );
  });

  test("signing out runs once, and says that the key stays", async () => {
    await draw();
    const release = model.hold("signOut");
    const signOut = button(row("Sign out"), "Sign out");
    signOut.click();
    signOut.click();
    expect(signOut.disabled).toBe(true);
    release();
    await settle();
    expect(model.callsOf("signOut")).toHaveLength(1);
    expect(notices).toEqual([
      "You are signed out. The key of the vault is still on this device.",
    ]);
    expect(names()).toContain("Sign in");
  });

  test("a failure is a notice, and gives the button back", async () => {
    await draw();
    model.fail("signOut", new UserError("The server is offline."));
    await press("Sign out");
    expect(notices).toEqual(["The server is offline."]);
    expect(button(row("Sign out"), "Sign out").disabled).toBe(false);
  });

  test("list the secrets, the most recent first", async () => {
    const old = Date.UTC(2026, 1, 10, 12);
    const recent = Date.UTC(2026, 10, 10, 12);
    model.secrets = [
      { kind: "recovery-key", label: "recovery key", createdAt: old },
      { kind: "passphrase", label: "passphrase", createdAt: recent },
    ];
    await draw();
    const lines = () =>
      Array.from(
        row("Passphrases and recovery keys").querySelectorAll(
          ".setting-item-description > div",
        ),
      ).map((item) => item.textContent);
    expect(lines()).toEqual([
      `Passphrase, created on ${formatDate(recent)}`,
      `Recovery key, created on ${formatDate(old)}`,
    ]);
    model.secrets = [model.secrets[0]!];
    model.emit();
    await settle();
    expect(lines()).toEqual([`Recovery key, created on ${formatDate(old)}`]);
  });

  test("a key changed during a long sync is listed at once", async () => {
    model.secrets = [{ kind: "recovery-key", label: "", createdAt: 0 }];
    await draw();
    const sending = { phase: "sending", total: 9 } as const;
    model.become({ kind: "syncing", progress: { ...sending, done: 1 } });
    model.become({ kind: "syncing", progress: { ...sending, done: 2 } });
    await settle();
    expect(row("Add a passphrase").isConnected).toBe(true);
    model.secrets = [
      ...model.secrets,
      { kind: "passphrase", label: "", createdAt: 0 },
    ];
    model.emit();
    await settle();
    expect(row("Change passphrase").isConnected).toBe(true);
  });

  test("the progress of a sync does not read the keys again", async () => {
    await draw();
    const sending = { phase: "sending", total: 9 } as const;
    model.become({ kind: "syncing", progress: { ...sending, done: 0 } });
    await settle();
    const before = model.callsOf("keys").length;
    for (const done of [1, 2, 3]) {
      model.become({ kind: "syncing", progress: { ...sending, done } });
    }
    await settle();
    expect(model.callsOf("keys")).toHaveLength(before);
    model.become({ kind: "synced", at: 0, pending: false });
    await settle();
    expect(model.callsOf("keys").length).toBeGreaterThan(before);
  });

  test("the controls use seconds and megabytes", async () => {
    await draw();
    const delay = row("Delay after a change").querySelector("input")!;
    const size = row("Maximum file size").querySelector("input")!;
    expect([delay.value, size.value]).toEqual(["10", "50"]);
    delay.value = "30";
    delay.dispatchEvent(new Event("blur"));
    size.value = "20";
    size.dispatchEvent(new Event("blur"));
    await settle();
    expect(model.callsOf("updateSettings")).toEqual([
      [{ delayMs: 30_000 }],
      [{ maxSize: 20 * 1024 * 1024 }],
    ]);
  });

  test("zero is shown and typed for no limit on the size", async () => {
    model.preferences.maxSize = 10;
    // Rounded down, a small limit would read like no limit.
    expect(tab.getControlValue("maxSize")).toBe(0.1);
    await tab.setControlValue("maxSize", 0);
    expect(model.callsOf("updateSettings")).toEqual([[{ maxSize: 0 }]]);
    expect(tab.getControlValue("maxSize")).toBe(0);
    await draw();
    expect(row("Maximum file size").textContent).toContain("0 for no limit");
  });

  test("the switches change their setting", async () => {
    await tab.setControlValue("autoSync", false);
    await tab.setControlValue("confirmMassDeletions", false);
    expect(model.callsOf("updateSettings")).toEqual([
      [{ autoSync: false }],
      [{ confirmMassDeletions: false }],
    ]);
    expect(tab.getControlValue("autoSync")).toBe(false);
    expect(tab.getControlValue("confirmMassDeletions")).toBe(false);
    model.fail("updateSettings", new UserError("The disk is full."));
    await tab.setControlValue("autoSync", true);
    expect(notices).toEqual(["The disk is full."]);
  });

  test("exclusions are recorded when the user leaves the field", async () => {
    model.preferences.exclusions = ["Old"];
    await draw();
    const area = row("Excluded paths").querySelector("textarea")!;
    expect(area.value).toBe("Old");
    area.value = "Archive\n\n  **.mp4 \n";
    area.dispatchEvent(new Event("input"));
    await settle();
    expect(model.callsOf("updateSettings")).toEqual([]);
    area.dispatchEvent(new Event("change"));
    await settle();
    expect(model.callsOf("updateSettings")).toEqual([
      [{ exclusions: ["Archive", "**.mp4"] }],
    ]);
    expect(area.value).toBe("Archive\n**.mp4");
  });

  test("a field that still has the keyboard is recorded when the tab closes", async () => {
    await draw();
    row("Device name").querySelector("input")!.value = "Desk";
    await draw();
    expect(model.callsOf("renameDevice")).toEqual([["Desk"]]);
  });

  test("closing the tab does not undo what changed elsewhere meanwhile", async () => {
    await draw();
    // The setup names the device while the tab is open behind it.
    model.device = "Workshop";
    // Another tool writes the settings file.
    model.preferences.exclusions = ["Private"];
    await draw();
    expect(model.callsOf("renameDevice")).toEqual([]);
    expect(model.callsOf("updateSettings")).toEqual([]);
    expect(model.device).toBe("Workshop");
    expect(model.preferences.exclusions).toEqual(["Private"]);
  });

  test("a field that nobody edits follows what changes elsewhere", async () => {
    await draw();
    const name = row("Device name").querySelector("input")!;
    const area = row("Excluded paths").querySelector("textarea")!;
    model.device = "Workshop";
    model.preferences.exclusions = ["Private"];
    model.emit();
    expect([name.value, area.value]).toEqual(["Workshop", "Private"]);
    area.value = "Private\nArchive";
    area.dispatchEvent(new Event("change"));
    await settle();
    expect(model.preferences.exclusions).toEqual(["Private", "Archive"]);
  });

  test("what the user types while the field is recorded is kept", async () => {
    await draw();
    const input = row("Device name").querySelector("input")!;
    const release = model.hold("renameDevice");
    input.value = "Desk";
    input.dispatchEvent(new Event("change"));
    input.value = "Desk upstairs";
    release();
    await settle();
    expect(input.value).toBe("Desk upstairs");
    input.dispatchEvent(new Event("change"));
    await settle();
    expect(model.device).toBe("Desk upstairs");
  });

  test("a device keeps its name when the field is empty", async () => {
    await draw();
    const input = row("Device name").querySelector("input")!;
    input.value = "  ";
    input.dispatchEvent(new Event("change"));
    await settle();
    expect(model.callsOf("renameDevice")).toEqual([]);
    expect(input.value).toBe("Laptop");
  });

  test("the size of the vault opens the page of the storage", async () => {
    model.report = reportOf(["Note.md", 3 * MEGABYTE]);
    await draw();
    const count = model.listeners.size;
    expect(row("Storage").querySelector(".setting-item-value")).toHaveProperty(
      "textContent",
      "3 MB",
    );
    row("Storage").click();
    expect(tab.containerEl.textContent).toContain("Note.md");
    expect(model.listeners.size).toBe(count + 1);
    await draw();
    expect(model.listeners.size).toBe(count);
  });

  test("a history that was not read yet has no size", async () => {
    model.report = reportOf();
    await draw();
    expect(
      row("Storage").querySelector(".setting-item-value")?.textContent ?? "",
    ).toBe("");
  });

  test("copy the debug info", async () => {
    const write = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue();
    await draw();
    await press("Copy debug info", "Copy");
    expect(write).toHaveBeenCalledWith("Debug info");
    expect(notices).toEqual(["Debug info copied."]);
  });

  test("leave no listener behind", async () => {
    await draw();
    const count = model.listeners.size;
    await draw();
    expect(model.listeners.size).toBe(count);
    tab.getSettingDefinitions = () => [];
    tab.update();
    expect(model.listeners.size).toBe(0);
  });
});
