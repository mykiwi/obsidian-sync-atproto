// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { DeletedFilesModal } from "../../src/obsidian/ui/deleted-files.js";
import { UserError } from "../../src/core/app/model.js";
import { notices } from "../mocks/obsidian.js";
import { FakeModel, settle } from "./fake-model.js";
import {
  button,
  buttons,
  bytes,
  cleanUp,
  frontModal,
  NOON,
  startApp,
  texts,
  version,
} from "./history-kit.js";

describe("deleted files", () => {
  const recipe = version({ file: "f1", path: "Food/Recipe.md", size: 2048 });
  const photo = version({ file: "f2", path: "Photo.png", device: "Phone" });
  const plan = version({ file: "f3", path: "Food/Plan.md" });
  let model: FakeModel;
  let modal: DeletedFilesModal;
  let el: HTMLElement;

  beforeEach(() => {
    notices.length = 0;
    model = new FakeModel();
    model.deleted = [recipe, photo, plan];
  });

  afterEach(() => cleanUp(modal));

  /**
   * Open the window.
   */
  async function open(): Promise<void> {
    const { app } = await startApp();
    modal = new DeletedFilesModal(app, model);
    modal.open();
    el = frontModal()!;
  }

  /**
   * List the paths on the screen.
   */
  function paths(): string[] {
    return texts(el, ".atproto-deleted-file .atproto-history-title");
  }

  /**
   * Click on the text of a file, or on "Select all".
   */
  function choose(text: string): void {
    Array.from(el.querySelectorAll("label"))
      .find((label) => label.textContent.includes(text))!
      .querySelector("input")!
      .click();
  }

  /**
   * Type in the filter.
   */
  function filter(text: string): void {
    const input = el.querySelector<HTMLInputElement>("input[type=search]")!;
    input.value = text;
    input.dispatchEvent(new Event("input"));
  }

  test("shows the path, date, device and size of each file", async () => {
    await open();
    expect(el.querySelector(".modal-title")!.textContent).toBe("Deleted files");
    expect(paths()).toEqual(["Food/Recipe.md", "Photo.png", "Food/Plan.md"]);
    expect(
      texts(el, ".atproto-deleted-file .atproto-history-details")[0],
    ).toMatch(/^Deleted .*2026.* \u00B7 Laptop \u00B7 2 KB$/);
    expect(buttons(el)).toEqual(["View", "View", "View", "(Restore)"]);
    expect(button(el, "View").getAttribute("aria-label")).toBe(
      "View Food/Recipe.md",
    );
  });

  test("restores the chosen files together, once, then closes", async () => {
    await open();
    choose("Recipe");
    expect(buttons(el)).toContain("Restore 1 file");
    choose("Plan");
    const release = model.hold("restore");
    const restore = button(el, "Restore 2 files");
    restore.click();
    restore.click();
    expect(el.textContent).toContain("Restoring\u2026");
    release();
    await settle();
    expect(model.callsOf("restore")).toEqual([[[recipe, plan]]]);
    expect(notices).toEqual(["Restored 2 files."]);
    expect(frontModal()).toBeNull();
    expect(model.listeners.size).toBe(0);
  });

  test("a failure keeps the choice, to try again", async () => {
    await open();
    choose("Photo");
    model.fail("restore", new UserError("You are offline."));
    button(el, "Restore 1 file").click();
    await settle();
    expect(el.textContent).toContain("You are offline.");
    button(el, "Restore 1 file").click();
    await settle();
    expect(notices).toEqual(["Restored Photo.png."]);
  });

  test("filters by path, whatever the case", async () => {
    await open();
    filter(" food/ ");
    expect(paths()).toEqual(["Food/Recipe.md", "Food/Plan.md"]);
    filter("nothing");
    expect(el.textContent).toContain("No deleted file matches this filter.");
    filter("");
    expect(paths()).toHaveLength(3);
  });

  test("selects what the filter shows, and tells what it hides", async () => {
    await open();
    choose("Photo");
    filter("food");
    expect(el.textContent).toContain(
      "Select all 2 files (1 selected file is hidden by the filter)",
    );
    choose("Select all");
    expect(buttons(el)).toContain("Restore 3 files");
    choose("Select all");
    expect(buttons(el)).toContain("Restore 1 file");
    filter("");
    expect(
      Array.from(
        el.querySelectorAll<HTMLInputElement>("input[type=checkbox]"),
      ).map((box) => box.checked),
    ).toEqual([false, false, true, false]);
  });

  test("forgets a chosen file that came back by itself", async () => {
    await open();
    choose("Photo");
    choose("Plan");
    model.deleted = [recipe, plan];
    model.emit();
    expect(paths()).toEqual(["Food/Recipe.md", "Food/Plan.md"]);
    button(el, "Restore 1 file").click();
    await settle();
    expect(model.callsOf("restore")).toEqual([[[plan]]]);
  });

  test("selects every file, even the ones of the next pages", async () => {
    model.deleted = Array.from({ length: 250 }, (_, index) =>
      version({ file: `f${index}`, path: `${index}.md` }),
    );
    await open();
    expect(paths()).toHaveLength(100);
    choose("Select all 250 files");
    expect(buttons(el)).toContain("Restore 250 files");
    button(el, "Show more").click();
    expect(paths()).toHaveLength(200);
  });

  test("shows the content of a file with the date of its version", async () => {
    model.versions = [{ ...photo, path: "Photo.txt", at: NOON - 1000 }];
    model.contents.set("c1:f2", bytes("old content"));
    await open();
    const views = Array.from(el.querySelectorAll("button"));
    views
      .find((item) => item.matches("[aria-label='View Photo.png']"))!
      .click();
    await settle();
    expect(frontModal()).not.toBe(el);
    expect(model.callsOf("read")).toEqual([[model.versions[0]]]);
    expect(frontModal()!.textContent).toContain("old content");
    frontModal()!.querySelector<HTMLElement>(".modal-close-button")!.click();
  });

  test("says why the list is empty", async () => {
    model.deleted = [];
    await open();
    expect(el.textContent).toContain("No deleted file.");
    model.become({ kind: "locked" });
    expect(el.textContent).toContain("Unlock this device to see the history.");
  });
});
