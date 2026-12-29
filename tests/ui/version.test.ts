// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { VersionInfo } from "../../src/core/contracts.js";
import { UserError } from "../../src/core/app/model.js";
import { VersionModal } from "../../src/obsidian/ui/version.js";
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
 * The buttons of a version that can be read.
 */
const ALL = [
  "Content",
  "Changes from the previous version",
  "Changes to the current file",
  "Restore this version",
  "Save as a copy",
];

describe("version window", () => {
  const first = version({ commit: "c1", kind: "created", size: 5 });
  const second = version({
    commit: "c2",
    previous: "c1",
    size: 2048,
    sizeDelta: 2043,
  });
  let model: FakeModel;
  let modal: VersionModal;

  beforeEach(() => {
    notices.length = 0;
    model = new FakeModel();
    model.versions = [second, first];
    model.contents.set("c1:f1", bytes("hello red world"));
    model.contents.set("c2:f1", bytes("hello blue world"));
    model.disk.set("Note.md", bytes("hello green world"));
  });

  afterEach(() => cleanUp(modal));

  /**
   * Open a version, without waiting for its content.
   */
  async function open(shown: VersionInfo): Promise<HTMLElement> {
    const { app } = await startApp();
    modal = new VersionModal(app, model, shown);
    modal.open();
    return frontModal()!;
  }

  /**
   * Get the text of the page.
   */
  function page(): string {
    return modal.contentEl.querySelector(".atproto-version-body")!.textContent;
  }

  test("shows what the version is, then its content", async () => {
    const el = await open(second);
    expect(el.querySelector(".modal-title")!.textContent).toBe("Note.md");
    expect(texts(el, ".atproto-history-details")[0]).toMatch(
      /2026.* \u00B7 Laptop \u00B7 Modified \u00B7 2 KB \u00B7 \+2 KB$/,
    );
    await settle();
    expect(page()).toBe("hello blue world");
    expect(buttons(el)).toEqual(ALL);
    expect(button(el, "Content").getAttribute("aria-pressed")).toBe("true");
  });

  test("shows the folder of a file that is in one", async () => {
    const el = await open(version({ path: "Folder/Note.md" }));
    expect(el.querySelector(".modal-title")!.textContent).toBe("Note.md");
    expect(texts(el, ".atproto-history-path")).toEqual(["Folder/Note.md"]);
  });

  test("disables the actions until the content is read", async () => {
    const release = model.hold("read");
    const el = await open(second);
    expect(page()).toBe("Loading\u2026");
    expect(buttons(el).slice(-2)).toEqual([
      "(Restore this version)",
      "(Save as a copy)",
    ]);
    release();
    await settle();
    expect(buttons(el)).toEqual(ALL);
  });

  test("compares with the previous version, the oldest first", async () => {
    const el = await open(second);
    button(el, "Changes from the previous version").click();
    await settle();
    expect(texts(el, ".atproto-diff-line")).toEqual([
      "\u2212hello red world",
      "+hello blue world",
    ]);
    expect(texts(el, ".atproto-diff-legend > *")).toEqual([
      "\u2212 Previous version (1 line)",
      "+ This version (1 line)",
    ]);
  });

  test("compares with the file on the disk", async () => {
    const el = await open(second);
    button(el, "Changes to the current file").click();
    await settle();
    expect(texts(el, ".atproto-diff-line")).toEqual([
      "\u2212hello blue world",
      "+hello green world",
    ]);
  });

  test("finds the current file after a renaming", async () => {
    const renamed = version({
      commit: "c3",
      kind: "renamed",
      path: "New.md",
      oldPath: "Note.md",
      previous: "c2",
    });
    model.versions = [];
    const other = version({ commit: "c4", file: "f2", path: "Other.md" });
    model.commits = [
      ...Array.from({ length: 150 }, (_, index) => ({
        commit: `z${index}`,
        at: 0,
        device: "Phone",
        versions: [other],
      })),
      { commit: "c3", at: 0, device: "Laptop", versions: [renamed] },
      { commit: "c2", at: 0, device: "Laptop", versions: [second] },
    ];
    model.disk = new Map([["New.md", bytes("hello blue world")]]);
    const el = await open(second);
    button(el, "Changes to the current file").click();
    await settle();
    expect(model.callsOf("readDisk")).toEqual([["New.md"]]);
    expect(page()).toBe("The contents are identical.");
  });

  test("says when there is nothing to compare with", async () => {
    model.disk.clear();
    const el = await open(first);
    button(el, "Changes from the previous version").click();
    await settle();
    expect(page()).toBe("This is the first version of the file.");
    button(el, "Changes to the current file").click();
    await settle();
    expect(page()).toBe("The file is not on this device now.");
    expect(buttons(el)).toEqual(ALL);
  });

  test("does not download the previous version of a renaming", async () => {
    model.contents.set("c3:f1", bytes("hello red world"));
    const el = await open(
      version({
        commit: "c3",
        kind: "renamed",
        previous: "c1",
        hash: first.hash,
      }),
    );
    button(el, "Changes from the previous version").click();
    await settle();
    expect(page()).toBe("This version did not change the content.");
    expect(model.callsOf("read")).toHaveLength(1);
  });

  test("reads each version once, whatever the clicks", async () => {
    const release = model.hold("read");
    const el = await open(second);
    button(el, "Changes from the previous version").click();
    button(el, "Content").click();
    button(el, "Changes from the previous version").click();
    release();
    await settle();
    expect(
      model.callsOf("read").map(([shown]) => (shown as VersionInfo).commit),
    ).toEqual(["c2", "c1"]);
    expect(texts(el, ".atproto-diff-line")).toHaveLength(2);
  });

  test("keeps the last page asked for when an older answer comes late", async () => {
    const el = await open(second);
    await settle();
    const release = model.hold("readDisk");
    button(el, "Changes to the current file").click();
    button(el, "Content").click();
    await settle();
    release();
    await settle();
    expect(page()).toBe("hello blue world");
  });

  test("explains a content that the server lost", async () => {
    model.contents.delete("c2:f1");
    const el = await open(second);
    await settle();
    expect(texts(el, ".atproto-history-status")).toEqual([
      "The server no longer has the content of this version.",
    ]);
    expect(buttons(el).slice(-2)).toEqual([
      "(Restore this version)",
      "(Save as a copy)",
    ]);
  });

  test("a previous version that is lost does not prevent the restoration", async () => {
    model.contents.delete("c1:f1");
    const el = await open(second);
    button(el, "Changes from the previous version").click();
    await settle();
    expect(page()).toBe(
      "The server no longer has the content of the previous version.",
    );
    expect(buttons(el)).toEqual(ALL);
  });

  test("shows why the content cannot be read, and tries again", async () => {
    model.fail("read", new UserError("You are offline."));
    const el = await open(second);
    await settle();
    expect(page()).toContain("You are offline.");
    expect(texts(el, ".atproto-history-status")).toEqual([
      "The content of this version cannot be read now.",
    ]);
    expect(buttons(el)).toContain("(Restore this version)");
    button(el, "Try again").click();
    await settle();
    expect(page()).toBe("hello blue world");
    expect(buttons(el)).toEqual(ALL);
  });

  test("hides the detail of an unexpected error", async () => {
    const log = vi.spyOn(console, "error").mockReturnValue();
    model.fail("read", new TypeError("socket 42"));
    await open(second);
    await settle();
    expect(page()).toContain("Something went wrong");
    expect(page()).not.toContain("42");
    expect(log).toHaveBeenCalledOnce();
    log.mockRestore();
  });

  test("restores the version once, then closes", async () => {
    const el = await open(second);
    await settle();
    const release = model.hold("restore");
    const restore = button(el, "Restore this version");
    restore.click();
    restore.click();
    expect(el.textContent).toContain("Restoring\u2026");
    expect(buttons(el)).toContain("(Restore this version)");
    expect(notices).toEqual([]);
    release();
    await settle();
    expect(model.callsOf("restore")).toEqual([[[second]]]);
    expect(notices).toEqual(["Restored Note.md."]);
    expect(frontModal()).toBeNull();
  });

  test("a failed restoration stays on the screen and can be tried again", async () => {
    model.fail("restore", new UserError("The vault is locked."));
    const el = await open(second);
    await settle();
    button(el, "Restore this version").click();
    await settle();
    expect(el.textContent).toContain("The vault is locked.");
    expect(notices).toEqual([]);
    expect(buttons(el)).toEqual(ALL);
    button(el, "Restore this version").click();
    await settle();
    expect(frontModal()).toBeNull();
  });

  test("saves a copy, says where, and stays open", async () => {
    const el = await open(second);
    await settle();
    button(el, "Save as a copy").click();
    await settle();
    expect(model.callsOf("saveCopy")).toEqual([[second]]);
    expect(notices).toEqual(["Saved as Note.md (copy)."]);
    expect(buttons(el)).toEqual(ALL);
  });

  test("a deletion cannot be restored, but leads to the version before", async () => {
    const deletion = version({
      commit: "c3",
      kind: "deleted",
      hash: null,
      size: 0,
      sizeDelta: -2048,
      previous: "c2",
    });
    const el = await open(deletion);
    expect(page()).toContain("The file was deleted in this version.");
    expect(texts(el, ".atproto-history-status")).toEqual([
      "A deletion has no content to restore.",
    ]);
    expect(buttons(el)).toEqual([
      "Show the previous version",
      "(Restore this version)",
      "(Save as a copy)",
    ]);
    expect(model.callsOf("read")).toEqual([]);
    button(el, "Show the previous version").click();
    await settle();
    expect(page()).toBe("hello blue world");
    expect(buttons(el)).toEqual(ALL);
    button(el, "Restore this version").click();
    await settle();
    expect(model.callsOf("restore")).toEqual([[[second]]]);
  });

  test("does not download a very large version only to show it", async () => {
    const large = version({ path: "Film.mp4", size: 300 * 1024 * 1024 });
    const el = await open(large);
    await settle();
    expect(model.callsOf("read")).toEqual([]);
    expect(page()).toBe("This version is too large to be shown (300 MB).");
    expect(buttons(el)).toEqual(ALL);
  });

  test("does not read a very large file only to compare it", async () => {
    model.sizes.set("Note.md", 300 * 1024 * 1024);
    const el = await open(second);
    button(el, "Changes to the current file").click();
    await settle();
    expect(model.callsOf("readDisk")).toEqual([]);
    expect(page()).toBe(
      "The current file is too large to be compared (300 MB).",
    );
  });

  test("frees an image when the page changes, and drops one that comes after the end", async () => {
    let count = 0;
    const create = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation(() => `blob:${++count}`);
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockReturnValue();
    const photo = version({ path: "Photo.png" });
    model.contents.set("c1:f1", new Uint8Array(3));
    const el = await open(photo);
    await settle();
    expect(el.querySelector("img")!.getAttribute("src")).toBe("blob:1");
    button(el, "Changes from the previous version").click();
    expect(revoke.mock.calls).toEqual([["blob:1"]]);
    button(el, "Content").click();
    modal.close();
    await settle();
    expect(create).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });
});
