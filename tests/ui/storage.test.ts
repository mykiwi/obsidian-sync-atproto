// @vitest-environment happy-dom
import type { App } from "obsidian";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { measureStorage } from "../../src/core/history/storage.js";
import { closeWindows } from "../../src/obsidian/ui/common.js";
import { StoragePage } from "../../src/obsidian/ui/storage.js";
import {
  journalOf,
  MEGABYTE,
  reportOf,
  type StoredFile,
} from "../helpers/storage.js";
import { Platform } from "../mocks/obsidian.js";
import { FakeModel, settle } from "./fake-model.js";
import { button, cleanUp, frontModal, startApp, texts } from "./history-kit.js";

/**
 * A vault with two folders, a large old version and a deleted file.
 */
const FILES: StoredFile[] = [
  ["Photos/2026/lake.jpg", 6 * MEGABYTE],
  ["Photos/hill.jpg", 20 * MEGABYTE, 3 * MEGABYTE],
  ["Notes/today.md", 2 * MEGABYTE, MEGABYTE],
  ["plan.pdf", 4 * MEGABYTE],
  ["Old/film.mp4", 12 * MEGABYTE, null],
];

describe("storage", () => {
  let app: App;
  let model: FakeModel;
  let page: StoragePage;

  beforeEach(async () => {
    ({ app } = await startApp());
    model = new FakeModel();
    model.report = reportOf(...FILES);
  });

  afterEach(() => {
    page.hide();
    closeWindows(model);
    cleanUp();
    Platform.isMobile = false;
    Platform.isPhone = false;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /**
   * Open the page as the settings do.
   */
  const open = () => {
    page = new StoragePage(app, model);
    page.display();
    document.body.append(page.containerEl);
  };

  /**
   * Read the lines of the list, each one as its size, its name and its end.
   */
  const lines = () =>
    Array.from(
      page.containerEl.querySelectorAll<HTMLElement>(".atproto-storage-row"),
    ).map((row) =>
      ["size", "name", "info"]
        .map(
          (part) =>
            row.querySelector(`.atproto-storage-${part}`)?.textContent ?? "",
        )
        .filter((text) => text !== "")
        .join(" | "),
    );

  /**
   * Read the names of the lines.
   */
  const names = () => texts(page.containerEl, ".atproto-storage-name");

  /**
   * Read the name of the line that the keyboard acts on.
   */
  const selected = () =>
    texts(page.containerEl, ".is-selected .atproto-storage-name").join();

  /**
   * Read the folders that lead to the list.
   */
  const trail = () =>
    texts(
      page.containerEl,
      ".atproto-storage-trail button:not(.atproto-storage-sort)",
    ).join("/");

  /**
   * Press some keys, one after the other.
   */
  const press = (...keys: string[]) => {
    for (const key of keys) {
      page.containerEl.querySelector(".atproto-storage-list")!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
  };

  /**
   * Press a key where the focus is.
   */
  const type = (key: string) => {
    const event = new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
    });
    document.activeElement!.dispatchEvent(event);
    return event;
  };

  /**
   * Determine if the keyboard acts on the list.
   */
  const isOnList = () =>
    document.activeElement?.getAttribute("role") === "listbox";

  /**
   * Click on the line that has a name.
   */
  const click = (name: string) => {
    const rows = page.containerEl.querySelectorAll<HTMLElement>(
      ".atproto-storage-row",
    );
    rows[names().indexOf(name)]!.click();
  };

  describe("the list", () => {
    test("the largest folders come first, with what they contain", () => {
      open();
      expect(lines()).toEqual([
        "29 MB | /Photos | 2 files",
        "12 MB | /(deleted files) | 1 file",
        "4 MB | plan.pdf | 1 version",
        "3 MB | /Notes | 1 file",
      ]);
      const text = page.containerEl.textContent;
      expect(text).toContain("About 48 MB");
      expect(text).toContain("4 files, 8 versions");
      expect(texts(page.containerEl, ".atproto-storage-legend li")).toEqual([
        "Current files14 MB",
        "Old versions22 MB",
        "Deleted files12 MB",
      ]);
      expect(text).toContain("Nothing is ever erased from the server.");
    });

    test("a folder opens in place, and a file shows its versions", () => {
      open();
      click("/Photos");
      expect(names()).toEqual(["/..", "hill.jpg", "/2026"]);
      expect(trail()).toBe("Vault/Photos");
      click("hill.jpg");
      expect(trail()).toBe("Vault/Photos/hill.jpg");
      expect(lines().map((line) => line.replace(/ \| .* \| /u, " "))).toEqual([
        "/..",
        "3 MB current \u00B7 Laptop",
        "20 MB Laptop",
      ]);
      expect(texts(page.containerEl, ".atproto-storage-foot > span")).toEqual([
        "Total 23 MB",
        "Old versions 20 MB",
        "Versions 2",
      ]);
      click("/..");
      expect(trail()).toBe("Vault/Photos");
      expect(selected()).toBe("hill.jpg");
      button(page.containerEl, "Vault").click();
      expect(trail()).toBe("Vault");
      expect(selected()).toBe("/Photos");
    });

    test("a version opens in the window of the history", async () => {
      open();
      click("plan.pdf");
      page.containerEl
        .querySelectorAll<HTMLElement>(".atproto-storage-row")[1]!
        .click();
      await settle();
      expect(frontModal()?.textContent).toContain("plan.pdf");
    });

    test("a measure counts one thing, and leaves out what has none", () => {
      open();
      button(page.containerEl, "Old versions").click();
      expect(lines()).toEqual([
        "20 MB | /Photos | 2 files",
        "2 MB | /Notes | 1 file",
      ]);
      click("/Notes");
      click("today.md");
      expect(lines().map((line) => line.split(" | ")[0])).toEqual([
        "/..",
        "2 MB",
      ]);
      button(page.containerEl, "Current").click();
      button(page.containerEl, "Vault").click();
      expect(names()).toEqual(["/Photos", "plan.pdf", "/Notes"]);
      const pressed = page.containerEl.querySelectorAll("[aria-pressed=true]");
      expect(Array.from(pressed).map((el) => el.textContent)).toEqual([
        "Folders",
        "Current",
      ]);
    });

    test("the largest files come from every folder", () => {
      open();
      button(page.containerEl, "Largest files").click();
      expect(lines()).toEqual([
        "23 MB | hill.jpgPhotos | 2 versions",
        "12 MB | film.mp4deleted | 2 versions",
        "6 MB | lake.jpgPhotos/2026 | 1 version",
        "4 MB | plan.pdf | 1 version",
        "3 MB | today.mdNotes | 2 versions",
      ]);
      click("lake.jpgPhotos/2026");
      expect(trail()).toBe("Every folder/lake.jpg");
      click("/..");
      expect(selected()).toBe("lake.jpgPhotos/2026");
    });

    test("a deleted file tells the folder where it was", () => {
      open();
      click("/(deleted files)");
      expect(lines()).toEqual(["/..", "12 MB | film.mp4Old | 2 versions"]);
    });

    test("a duplicate that the sync removed is not a deleted file", () => {
      model.report = reportOf(...FILES, ["In/twin.md", MEGABYTE, "dedupe"]);
      open();
      expect(lines()).toContain("1 MB | /(removed duplicates) | 1 file");
      const text = page.containerEl.textContent;
      expect(text).toContain("4 files, 10 versions");
      expect(text).toContain("Deleted files12 MB");
      click("/(removed duplicates)");
      expect(names()).toEqual(["/..", "twin.mdIn"]);
      expect(page.containerEl.textContent).toContain(
        "The sync kept one of the two, and removed these.",
      );
      press("l");
      expect(names()).toContain("twin.mdremoved duplicate");
    });

    test("a line that is too long tells everything under the pointer", () => {
      open();
      const tips = () =>
        Array.from(
          page.containerEl.querySelectorAll<HTMLElement>(
            ".atproto-storage-row",
          ),
        ).map(({ title }) => title.split("\n"));
      click("/Photos");
      expect(tips()).toEqual([
        [""],
        ["Photos/hill.jpg", "Current files: 3 MB", "Old versions: 20 MB"],
        ["Photos/2026", "Current files: 6 MB"],
      ]);
      click("hill.jpg");
      expect(tips()[1]).toEqual([
        expect.stringMatching(/ \u00B7 current \u00B7 Laptop$/u),
        "Current files: 3 MB",
      ]);
    });

    test("a long list is drawn part by part", () => {
      model.report = reportOf(
        ...Array.from({ length: 250 }, (_, index): StoredFile => [
          `note ${index}.md`,
          1000 * (index + 10),
        ]),
      );
      open();
      expect(lines()).toHaveLength(100);
      button(page.containerEl, "Show more").click();
      expect(lines()).toHaveLength(200);
      press(...Array.from({ length: 200 }, () => "ArrowDown"));
      expect(lines()).toHaveLength(250);
      expect(selected()).toBe("note 49.md");
      expect(page.containerEl.textContent).not.toContain("Show more");
    });
  });

  describe("the keyboard", () => {
    test("the list takes it when the page opens", () => {
      vi.useFakeTimers();
      open();
      expect(document.activeElement).toBe(document.body);
      vi.runAllTimers();
      expect(document.activeElement?.getAttribute("role")).toBe("listbox");
    });

    test("the list takes it back when its button is gone", () => {
      model.report = reportOf(
        ...Array.from({ length: 150 }, (_, index): StoredFile => [
          `Folder/note ${index}.md`,
          1000,
        ]),
      );
      open();
      click("/Folder");
      const more = button(page.containerEl, "Show more");
      more.focus();
      more.click();
      expect(isOnList()).toBe(true);
      page.containerEl
        .querySelector<HTMLElement>("[aria-current=page]")!
        .focus();
      press("ArrowLeft");
      expect(trail()).toBe("Vault");
      expect(isOnList()).toBe(true);
    });

    test("the arrows after a click on a button lead to the lines", () => {
      open();
      const choice = button(page.containerEl, "Old versions");
      choice.focus();
      choice.click();
      expect(document.activeElement?.textContent).toBe("Old versions");
      type("ArrowDown");
      expect(isOnList()).toBe(true);
      expect(selected()).toBe("/Notes");
      expect(type("Enter").defaultPrevented).toBe(true);
      expect(trail()).toBe("Vault/Notes");
    });

    test("the list takes it back when the window of a version closes", async () => {
      open();
      click("plan.pdf");
      press("ArrowDown", "Enter");
      await settle();
      const modal = frontModal()!;
      (document.activeElement as HTMLElement | null)?.blur();
      expect(isOnList()).toBe(false);
      closeWindows(model);
      expect(modal.isConnected).toBe(false);
      expect(isOnList()).toBe(true);
      expect(trail()).toBe("Vault/plan.pdf");
    });

    test("a screen reader gets a name for the list and for the buttons", () => {
      open();
      const nameOf = (el: Element) =>
        document.getElementById(el.getAttribute("aria-labelledby")!)
          ?.textContent;
      const groups = page.containerEl.querySelectorAll("[role=group]");
      expect(Array.from(groups).map(nameOf)).toEqual(["View", "Count"]);
      const list = () => page.containerEl.querySelector("[role=listbox]")!;
      expect(nameOf(list())).toBe("Vault");
      click("/Photos");
      expect(nameOf(list())).toBe("Photos");
      // Obsidian shows this attribute as a tooltip.
      expect(
        page.containerEl.querySelector("[role=group][aria-label]"),
      ).toBeNull();
    });

    test("the arrows move, open and go back", () => {
      open();
      expect(selected()).toBe("/Photos");
      press("ArrowUp");
      expect(selected()).toBe("/Photos");
      press("ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown");
      expect(selected()).toBe("/Notes");
      press("ArrowRight");
      expect(trail()).toBe("Vault/Notes");
      expect(selected()).toBe("today.md");
      press("Enter");
      expect(trail()).toBe("Vault/Notes/today.md");
      press("ArrowLeft", "ArrowLeft", "ArrowLeft");
      expect(trail()).toBe("Vault");
      expect(selected()).toBe("/Notes");
      const list = page.containerEl.querySelector("[role=listbox]")!;
      const id = list.getAttribute("aria-activedescendant");
      expect(document.getElementById(id!)?.textContent).toContain("/Notes");
    });

    test("letters change the measure, the order and the view", () => {
      open();
      press("s");
      expect(names()).toEqual([
        "/(deleted files)",
        "/Notes",
        "/Photos",
        "plan.pdf",
      ]);
      press("s", "a");
      expect(names()).toEqual(["/Photos", "plan.pdf", "/Notes"]);
      press("a", "a", "l");
      expect(trail()).toBe("Every folder");
      press("s");
      expect(names()[0]).toBe("hill.jpgPhotos");
      press("l");
      expect(trail()).toBe("Vault");
    });

    test("a key of the app, and a button that has the focus, are left alone", () => {
      open();
      const event = (key: string, init: KeyboardEventInit = {}) =>
        new KeyboardEvent("keydown", {
          key,
          bubbles: true,
          cancelable: true,
          ...init,
        });
      const list = page.containerEl.querySelector("[role=listbox]")!;
      for (const ignored of [event("a", { ctrlKey: true }), event("Escape")]) {
        list.dispatchEvent(ignored);
        expect(ignored.defaultPrevented).toBe(false);
      }
      const choice = button(page.containerEl, "Largest files");
      choice.focus();
      const enter = event("Enter");
      choice.dispatchEvent(enter);
      expect(enter.defaultPrevented).toBe(false);
      choice.click();
      expect(document.activeElement?.textContent).toBe("Largest files");
    });

    test("a phone has no help about the keys", () => {
      open();
      expect(page.containerEl.querySelector("kbd")).not.toBeNull();
      page.hide();
      Platform.isMobile = true;
      open();
      expect(page.containerEl.querySelector("kbd")).toBeNull();
    });
  });

  test("a phone scrolls to what opens, and to the line when it goes back", () => {
    Platform.isMobile = true;
    Platform.isPhone = true;
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    const shown = () =>
      scroll.mock.contexts
        .splice(0)
        .map((el) => (el as HTMLElement).className.split(" ")[0]);
    open();
    expect(shown()).toEqual([]);
    click("/Photos");
    expect(shown()).toEqual(["atproto-storage-panel"]);
    click("/..");
    expect(shown()).toEqual(["atproto-storage-row"]);
    button(page.containerEl, "Old versions").click();
    expect(shown()).toEqual([]);
  });

  test("a page that is drawn again does not move under the finger", () => {
    model.report = reportOf(
      ...Array.from({ length: 250 }, (_, index): StoredFile => [
        `note ${index}.md`,
        1000,
      ]),
    );
    Platform.isMobile = true;
    Platform.isPhone = true;
    open();
    const more = button(page.containerEl, "Show more");
    more.focus();
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    // An empty page without a height would scroll to its top.
    const { containerEl } = page;
    vi.spyOn(containerEl, "offsetHeight", "get").mockReturnValue(6000);
    const heights: string[] = [];
    const empty = containerEl.empty.bind(containerEl);
    vi.spyOn(containerEl, "empty").mockImplementation(() => {
      heights.push(containerEl.style.minHeight);
      empty();
    });
    more.click();
    expect(document.activeElement?.textContent).toBe("Show more");
    model.report = reportOf(...FILES);
    model.emit();
    expect(isOnList()).toBe(true);
    expect(focus.mock.calls).toEqual([
      [{ preventScroll: true }],
      [{ preventScroll: true }],
    ]);
    expect(heights).toEqual(["6000px", "6000px"]);
    expect(containerEl.style.minHeight).toBe("");
  });

  describe("the model", () => {
    test("the sizes follow the history, and the user stays in place", () => {
      open();
      click("/Photos");
      press("ArrowDown");
      expect(selected()).toBe("/2026");
      const drawn = page.containerEl.firstElementChild;
      model.emit();
      expect(page.containerEl.firstElementChild).toBe(drawn);
      model.report = reportOf(...FILES, ["Photos/sea.jpg", 9 * MEGABYTE]);
      model.emit();
      expect(names()).toEqual(["/..", "hill.jpg", "sea.jpg", "/2026"]);
      expect(selected()).toBe("/2026");
      model.report = reportOf(["plan.pdf", MEGABYTE]);
      model.emit();
      expect(trail()).toBe("Vault");
      expect(names()).toEqual(["plan.pdf"]);
    });

    test("a running sync redraws nothing until it ends", () => {
      open();
      const syncing = { phase: "receiving", done: 1, total: 9 } as const;
      model.become({ kind: "syncing", progress: syncing });
      model.report = reportOf(["plan.pdf", MEGABYTE]);
      model.emit();
      expect(names()).toHaveLength(4);
      page.hide();
      open();
      expect(page.containerEl.textContent).toContain("Sync is running.");
      model.become({ kind: "synced", at: 0, pending: false });
      expect(page.containerEl.textContent).not.toContain("Sync is running.");
    });

    test("a history that arrives is shown before the sync ends", () => {
      model.report = reportOf();
      const syncing = { phase: "receiving", done: 1, total: 9 } as const;
      model.become({ kind: "syncing", progress: syncing });
      open();
      const text = () => page.containerEl.textContent;
      expect(text()).toContain("Nothing to show yet.");
      model.report = reportOf(...FILES);
      model.emit();
      expect(names()).toHaveLength(4);
      expect(text()).toContain("Sync is running.");
    });

    test("say why there is nothing to show", () => {
      model.report = null;
      model.become({ kind: "locked" });
      open();
      expect(page.containerEl.textContent).toBe(
        "Unlock this device to see the history.",
      );
      model.report = measureStorage(journalOf());
      model.become({ kind: "synced", at: 0, pending: false });
      expect(page.containerEl.textContent).toBe(
        "Nothing to show yet. Sizes appear here once this device has synced some files.",
      );
      model.report = reportOf(...FILES);
      model.emit();
      expect(names()).toHaveLength(4);
    });

    test("a page whose window is gone follows nothing", () => {
      open();
      expect(model.listeners.size).toBe(1);
      page.containerEl.remove();
      model.emit();
      expect(model.listeners.size).toBe(0);
    });
  });

  test("a color that would look larger than it is stays out of a bar", () => {
    model.report = reportOf(
      ["large.jpg", 1000, 500 * MEGABYTE],
      ["small.jpg", MEGABYTE, 2 * MEGABYTE],
      ["both.jpg", 100 * MEGABYTE, 100 * MEGABYTE],
    );
    open();
    const bars = page.containerEl.querySelectorAll(
      ".atproto-storage-row .atproto-storage-bar",
    );
    expect(
      Array.from(bars).map((bar) =>
        Array.from(bar.children).map(({ className }) => className),
      ),
    ).toEqual([["is-current"], ["is-current", "is-old"], ["is-current"]]);
  });
});
