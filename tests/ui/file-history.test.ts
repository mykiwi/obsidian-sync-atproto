// @vitest-environment happy-dom
import type { WorkspaceLeaf } from "obsidian";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  FILE_HISTORY_VIEW,
  FileHistoryView,
} from "../../src/obsidian/ui/file-history.js";
import type { App } from "../mocks/obsidian.js";
import { FakeModel, settle } from "./fake-model.js";
import {
  button,
  buttons,
  cleanUp,
  frontModal,
  NOON,
  startApp,
  texts,
  version,
} from "./history-kit.js";

/**
 * One minute, in milliseconds.
 */
const MINUTE = 60_000;

describe("history of a file", () => {
  let model: FakeModel;
  let fake: App;
  let view: FileHistoryView;
  let el: HTMLElement;

  beforeEach(async () => {
    model = new FakeModel();
    ({ fake } = await startApp({
      "Note.md": "note",
      "Other.md": "other",
      "Folder/Deep.md": "deep",
    }));
  });

  afterEach(async () => {
    await fakeView().close();
    cleanUp();
  });

  /**
   * Get the view under its simulated type, which has a public `close`.
   */
  function fakeView(): { open(): Promise<void>; close(): Promise<void> } {
    return view as unknown as {
      open(): Promise<void>;
      close(): Promise<void>;
    };
  }

  /**
   * Open the view in the right sidebar.
   */
  async function open(): Promise<void> {
    const leaf = fake.workspace.getRightLeaf() as unknown as WorkspaceLeaf;
    view = new FileHistoryView(leaf, model);
    document.body.append(view.containerEl);
    await fakeView().open();
    el = view.contentEl;
  }

  /**
   * Make a file active, as a click in the file list does.
   */
  function activate(path: string | null): void {
    fake.workspace.trigger(
      "file-open",
      path === null ? null : fake.vault.getFileByPath(path),
    );
  }

  /**
   * List what the entries say about their version.
   */
  function details(): string[] {
    return texts(el, ".atproto-history-details");
  }

  test("has a stable type, a title and an icon", async () => {
    await open();
    expect(view.getViewType()).toBe(FILE_HISTORY_VIEW);
    expect(view.getDisplayText()).toBe("File history");
    expect(view.getIcon()).toBe("file-clock");
  });

  test("shows the file that is already active when it opens", async () => {
    model.versions = [version()];
    await fake.workspace
      .getLeaf()
      .openFile(fake.vault.getFileByPath("Note.md")!);
    await open();
    expect(texts(el, ".atproto-history-path")).toEqual(["Note.md"]);
    expect(details()).toHaveLength(1);
  });

  test("follows the active file, and keeps the last one", async () => {
    await open();
    expect(el.textContent).toBe("Open a file to see its history.");
    model.versions = [version()];
    activate("Note.md");
    expect(texts(el, ".atproto-history-path")).toEqual(["Note.md"]);
    activate(null);
    expect(texts(el, ".atproto-history-path")).toEqual(["Note.md"]);
    activate("Other.md");
    expect(texts(el, ".atproto-history-path")).toEqual(["Other.md"]);
    expect(el.textContent).toContain(
      "No version yet: this file was never synchronized.",
    );
  });

  test("shows the file chosen in a menu, even when it is not active", async () => {
    model.versions = [version({ path: "Other.md" })];
    await open();
    activate("Note.md");
    view.showFile("Other.md");
    expect(texts(el, ".atproto-history-path")).toEqual(["Other.md"]);
    expect(details()).toHaveLength(1);
  });

  test("shows the device, the nature and the size of each version", async () => {
    model.versions = [
      version({ commit: "c7", kind: "conflict", at: NOON + 7 }),
      version({ commit: "c6", kind: "merged", sizeDelta: 10, at: NOON + 6 }),
      version({ commit: "c5", kind: "restored", sizeDelta: 100, at: NOON + 5 }),
      version({
        commit: "c4",
        kind: "deleted",
        hash: null,
        sizeDelta: -100,
        at: NOON + 4,
      }),
      version({
        commit: "c3",
        kind: "renamed",
        oldPath: "Old.md",
        device: "Phone",
        at: NOON + 3,
      }),
      version({
        commit: "c2",
        path: "Old.md",
        sizeDelta: -1536,
        at: NOON + 2,
      }),
      version({
        commit: "c1",
        path: "Old.md",
        kind: "created",
        sizeDelta: 1636,
      }),
    ];
    await open();
    activate("Note.md");
    expect(details()).toEqual([
      "Conflict copy \u00B7 Laptop \u00B7 same size",
      "Merged \u00B7 Laptop \u00B7 +10 B",
      "Restored \u00B7 Laptop \u00B7 +100 B",
      "Deleted \u00B7 Laptop",
      "Renamed from Old.md \u00B7 Phone \u00B7 same size",
      "Modified \u00B7 Laptop \u00B7 \u22121.5 KB",
      "Created \u00B7 Laptop \u00B7 +1.6 KB",
    ]);
    expect(texts(el, ".atproto-history-title")[0]).toContain("2026");
  });

  test("groups the close modifications of a device, and unfolds them", async () => {
    const at = (minutes: number) => NOON + minutes * MINUTE;
    model.versions = [
      version({ commit: "c6", at: at(60), sizeDelta: 6 }),
      version({ commit: "c5", at: at(55), sizeDelta: 5 }),
      version({ commit: "c4", at: at(50), sizeDelta: 4 }),
      // Too long before.
      version({ commit: "c3", at: at(30), sizeDelta: 3 }),
      // From another device.
      version({ commit: "c2", at: at(29), sizeDelta: 2, device: "Phone" }),
      version({ commit: "c1", at: at(28), kind: "created", device: "Phone" }),
    ];
    await open();
    activate("Note.md");
    expect(details()).toHaveLength(4);
    const toggle = button(el, "Show 2 earlier versions");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    toggle.click();
    expect(details().slice(0, 4)).toEqual([
      "Modified \u00B7 Laptop \u00B7 +6 B",
      "Modified \u00B7 Laptop \u00B7 +5 B",
      "Modified \u00B7 Laptop \u00B7 +4 B",
      "Modified \u00B7 Laptop \u00B7 +3 B",
    ]);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    toggle.click();
    expect(details()).toHaveLength(4);
  });

  test("keeps an unfolded group and the focus when a version arrives", async () => {
    model.versions = [
      version({ commit: "c2", at: NOON + MINUTE }),
      version({ commit: "c1" }),
    ];
    await open();
    activate("Note.md");
    button(el, "Show 1 earlier version").click();
    button(el, "Hide 1 earlier version").focus();
    model.versions = [
      version({ commit: "c3", at: NOON + 2 * MINUTE }),
      ...model.versions,
    ];
    model.emit();
    expect(details()).toHaveLength(3);
    expect(document.activeElement!.textContent).toBe("Hide 2 earlier versions");
  });

  test("leaves the screen alone when nothing changed", async () => {
    model.versions = [version()];
    await open();
    activate("Note.md");
    const before = el.querySelector("button");
    model.become({ kind: "syncing", progress: null });
    expect(el.querySelector("button")).toBe(before);
  });

  test("shows a long history page by page", async () => {
    model.versions = Array.from({ length: 130 }, (_, index) =>
      version({ commit: `c${index}`, at: NOON - index * 60 * MINUTE }),
    );
    await open();
    activate("Note.md");
    expect(details()).toHaveLength(100);
    button(el, "Show more").click();
    expect(details()).toHaveLength(130);
    expect(buttons(el)).not.toContain("Show more");
  });

  test("follows a renaming before the history knows it", async () => {
    model.versions = [version()];
    await open();
    activate("Note.md");
    await fake.vault.rename(fake.vault.getFileByPath("Note.md")!, "New.md");
    expect(texts(el, ".atproto-history-path")).toEqual(["New.md"]);
    expect(details()).toEqual(["Modified \u00B7 Laptop \u00B7 same size"]);
    model.versions = [
      version({
        commit: "c2",
        path: "New.md",
        oldPath: "Note.md",
        kind: "renamed",
      }),
      ...model.versions,
    ];
    model.emit();
    expect(details()).toHaveLength(2);
  });

  test("follows the renaming of a parent folder", async () => {
    await open();
    activate("Folder/Deep.md");
    fake.workspace.trigger("file-open", null);
    await fake.vault.rename(fake.vault.getFolderByPath("Folder")!, "Moved");
    expect(texts(el, ".atproto-history-path")).toEqual(["Moved/Deep.md"]);
  });

  test("a click opens the version, once", async () => {
    model.versions = [version()];
    await open();
    activate("Note.md");
    const entry = el.querySelector<HTMLElement>(".atproto-history-item")!;
    entry.click();
    entry.click();
    await settle();
    expect(document.querySelectorAll(".modal")).toHaveLength(1);
    expect(frontModal()!.textContent).toContain("Restore this version");
  });

  test("says why there is no history without a vault or a key", async () => {
    model.versions = [version()];
    await open();
    activate("Note.md");
    model.become({ kind: "not-set-up" });
    expect(el.textContent).toBe("Sync is not set up on this device.");
    model.become({ kind: "locked" });
    expect(el.textContent).toBe("Unlock this device to see the history.");
    model.become({ kind: "offline" });
    expect(details()).toHaveLength(1);
  });

  test("listens to nothing once closed", async () => {
    await open();
    expect(model.listeners.size).toBe(1);
    await fakeView().close();
    expect(model.listeners.size).toBe(0);
    activate("Note.md");
    expect(el.textContent).toBe("Open a file to see its history.");
  });
});
