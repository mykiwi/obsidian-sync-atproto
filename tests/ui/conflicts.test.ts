// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { OpenConflict } from "../../src/core/contracts.js";
import { ConflictsModal } from "../../src/obsidian/ui/conflicts.js";
import { UserError } from "../../src/core/app/model.js";
import { notices } from "../mocks/obsidian.js";
import { FakeModel, settle } from "./fake-model.js";
import {
  button,
  buttons,
  bytes,
  cleanUp,
  frontModal,
  startApp,
  texts,
  version,
} from "./history-kit.js";

/**
 * Create a conflict between `<name>.md` and its copy.
 */
function conflict(name: string): OpenConflict {
  return {
    copy: `copy-${name}`,
    copyPath: `${name} (conflict).md`,
    original: name,
    originalPath: `${name}.md`,
    commit: `c-${name}`,
    answer: null,
  };
}

/**
 * The buttons of a conflict.
 */
const ONE = [
  "Compare",
  "Keep current version",
  "Take other version",
  "Keep both",
];

describe("conflicts", () => {
  let model: FakeModel;
  let modal: ConflictsModal;
  let el: HTMLElement;

  beforeEach(() => {
    notices.length = 0;
    model = new FakeModel();
    model.open = [conflict("A"), conflict("B"), conflict("C")];
    model.versions = [
      version({
        commit: "c-A",
        file: "copy-A",
        path: "A (conflict).md",
        device: "Phone",
      }),
    ];
    model.disk = new Map([
      ["A.md", bytes("one current\n")],
      ["A (conflict).md", bytes("one other\n")],
    ]);
  });

  afterEach(() => {
    cleanUp(modal);
    vi.restoreAllMocks();
  });

  /**
   * Open the window.
   */
  async function open(): Promise<void> {
    const { app } = await startApp();
    modal = new ConflictsModal(app, model);
    modal.open();
    el = frontModal()!;
  }

  /**
   * Get the element of a conflict, by its place.
   */
  function item(index: number): HTMLElement {
    return el.querySelectorAll<HTMLElement>(".atproto-conflict")[index]!;
  }

  /**
   * List the files in conflict on the screen.
   */
  function files(): string[] {
    return texts(el, ".atproto-history-path");
  }

  test("shows each conflict with the other version and the four actions", async () => {
    await open();
    expect(files()).toEqual(["A.md", "B.md", "C.md"]);
    expect(texts(item(0), ".atproto-history-details")[0]).toMatch(
      /^Other version: A \(conflict\)\.md \u00B7 .*2026.* \u00B7 Phone \u00B7 100 B$/,
    );
    expect(texts(item(1), ".atproto-history-details")).toEqual([
      "Other version: B (conflict).md",
    ]);
    expect(buttons(item(0))).toEqual(ONE);
    expect(item(0).getAttribute("aria-label")).toBe("A.md");
    expect(buttons(el).slice(0, 2)).toEqual([
      "Keep all current versions",
      "Keep both for all",
    ]);
  });

  test.each([
    ["Keep current version", "keep-current"],
    ["Take other version", "take-other"],
    ["Keep both", "keep-both"],
  ])("%s settles that conflict only", async (label, action) => {
    await open();
    button(item(1), label).click();
    await settle();
    expect(model.callsOf("resolve")).toEqual([[["copy-B"], action]]);
    expect(files()).toEqual(["A.md", "C.md"]);
    expect(notices).toEqual(["Settled 1 conflict."]);
    // The keyboard goes on from the next conflict.
    expect(item(1).contains(document.activeElement)).toBe(true);
  });

  test.each([
    ["Keep all current versions", "keep-current"],
    ["Keep both for all", "keep-both"],
  ])("%s settles everything, then closes", async (label, action) => {
    await open();
    button(el, label).click();
    await settle();
    expect(model.callsOf("resolve")).toEqual([
      [["copy-A", "copy-B", "copy-C"], action],
    ]);
    expect(notices).toEqual(["Settled 3 conflicts."]);
    expect(frontModal()).toBeNull();
    expect(model.listeners.size).toBe(0);
  });

  test("hides the grouped actions when there is a single conflict", async () => {
    model.open = [conflict("A")];
    await open();
    const row = button(el, "Keep all").parentElement!;
    expect(row.classList.contains("is-hidden")).toBe(true);
    model.open = [conflict("A"), conflict("B")];
    model.emit();
    expect(row.classList.contains("is-hidden")).toBe(false);
  });

  test("runs one action at a time", async () => {
    await open();
    const release = model.hold("resolve");
    button(item(0), "Keep both").click();
    button(item(0), "Keep both").click();
    button(item(1), "Keep both").click();
    expect(el.textContent).toContain("Settling\u2026");
    // A conflict that comes meanwhile waits too.
    model.open = [...model.open, conflict("D")];
    model.emit();
    expect(buttons(item(3)).slice(1)).toEqual(
      ONE.slice(1).map((label) => `(${label})`),
    );
    release();
    await settle();
    expect(model.callsOf("resolve")).toHaveLength(1);
    expect(files()).toEqual(["B.md", "C.md", "D.md"]);
    expect(buttons(item(2))).toEqual(ONE);
  });

  test("shows a failure and lets the user try again", async () => {
    await open();
    model.fail("resolve", new UserError("Sync is stopped."));
    button(item(0), "Take other version").click();
    await settle();
    expect(el.textContent).toContain("Sync is stopped.");
    expect(files()).toHaveLength(3);
    expect(buttons(item(0))).toEqual(ONE);
    button(item(0), "Take other version").click();
    await settle();
    expect(files()).toHaveLength(2);
  });

  test("compares the file with its copy, and folds the comparison", async () => {
    await open();
    const release = model.hold("readDisk");
    const compare = button(item(0), "Compare");
    compare.click();
    expect(item(0).textContent).toContain("Loading\u2026");
    expect(compare.getAttribute("aria-expanded")).toBe("true");
    release();
    await settle();
    expect(texts(item(0), ".atproto-diff-line")).toEqual([
      "\u2212one current",
      "+one other",
    ]);
    expect(texts(item(0), ".atproto-diff-legend > *")).toEqual([
      "\u2212 Current version (1 line)",
      "+ Other version (1 line)",
    ]);
    button(item(0), "Hide comparison").click();
    expect(texts(item(0), ".atproto-diff-line")).toEqual([]);
    expect(buttons(item(0))).toEqual(ONE);
  });

  test("compares with what the file would become, not with the whole copy", async () => {
    model.disk.set("A.md", bytes("[x] bread\nwhite\n"));
    model.disk.set("A (conflict).md", bytes("[ ] bread\ndark\n"));
    model.settled = bytes("[x] bread\ndark\n");
    await open();
    button(item(0), "Compare").click();
    await settle();
    expect(texts(item(0), ".atproto-diff-line")).toEqual([
      "[x] bread",
      "\u2212white",
      "+dark",
    ]);
    expect(item(0).textContent).not.toContain("every difference");
  });

  test("says when the comparison shows more than what will change", async () => {
    model.isExact = false;
    await open();
    button(item(0), "Compare").click();
    await settle();
    expect(item(0).textContent).toContain("so this shows every difference");
    expect(texts(item(0), ".atproto-diff-line")).toHaveLength(2);
  });

  test("settling a conflict leaves the comparison of another open", async () => {
    await open();
    button(item(0), "Compare").click();
    await settle();
    button(item(1), "Keep both").click();
    await settle();
    expect(texts(item(0), ".atproto-diff-line")).toHaveLength(2);
  });

  test("reads the copy from the history when it is not on the disk", async () => {
    model.disk.delete("A (conflict).md");
    model.contents.set("c-A:copy-A", bytes("one lost\n"));
    await open();
    button(item(0), "Compare").click();
    await settle();
    expect(texts(item(0), "ins")).toEqual(["one lost"]);
  });

  test("shows the other version alone when the file was deleted", async () => {
    model.open = [{ ...conflict("A"), originalPath: null }];
    await open();
    expect(files()).toEqual(["A (conflict).md"]);
    expect(item(0).textContent).toContain("The current version is a deletion.");
    button(item(0), "Compare").click();
    await settle();
    expect(item(0).textContent).toContain(
      "The file is not on this device now. This is the other version:one other",
    );
  });

  test("explains a comparison that is impossible", async () => {
    await open();
    button(item(1), "Compare").click();
    await settle();
    expect(item(1).textContent).toContain(
      "The other version cannot be read on this device.",
    );
    model.fail("readDisk", new UserError("The disk is busy."));
    button(item(0), "Compare").click();
    await settle();
    expect(item(0).textContent).toContain("The disk is busy.");
  });

  test("does not read a very large copy", async () => {
    model.versions = [
      version({ commit: "c-A", file: "copy-A", size: 200 * 1024 * 1024 }),
    ];
    await open();
    button(item(0), "Compare").click();
    await settle();
    expect(model.callsOf("readDisk")).toEqual([]);
    expect(item(0).textContent).toContain(
      "The other version is too large to be compared (200 MB).",
    );
  });

  test("does not read a very large file to compare its copy", async () => {
    model.sizes.set("A.md", 200 * 1024 * 1024);
    await open();
    button(item(0), "Compare").click();
    await settle();
    expect(model.callsOf("readDisk")).toEqual([]);
    expect(item(0).textContent).toContain(
      "The current version is too large to be compared (200 MB).",
    );
  });

  test("drops a comparison that comes after its conflict was settled", async () => {
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:1");
    const image = {
      ...conflict("A"),
      copyPath: "A2.png",
      originalPath: "A.png",
    };
    model.open = [image, conflict("B")];
    model.disk = new Map([
      ["A.png", new Uint8Array(1)],
      ["A2.png", new Uint8Array(2)],
    ]);
    await open();
    const release = model.hold("readDisk");
    button(item(0), "Compare").click();
    model.open = [conflict("B")];
    model.emit();
    release();
    await settle();
    expect(files()).toEqual(["B.md"]);
    expect(create).not.toHaveBeenCalled();
  });

  test("frees the images of a comparison when the window closes", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:1");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockReturnValue();
    model.open = [
      { ...conflict("A"), copyPath: "A2.png", originalPath: "A.png" },
    ];
    model.disk = new Map([
      ["A.png", new Uint8Array(1)],
      ["A2.png", new Uint8Array(2)],
    ]);
    await open();
    button(item(0), "Compare").click();
    await settle();
    expect(item(0).querySelectorAll("img")).toHaveLength(2);
    modal.close();
    expect(revoke).toHaveBeenCalledTimes(2);
  });

  test("says when there is no conflict", async () => {
    model.open = [];
    await open();
    expect(modal.contentEl.querySelector("p")!.textContent).toBe(
      "There is no conflict to settle.",
    );
    expect(files()).toEqual([]);
  });
});
