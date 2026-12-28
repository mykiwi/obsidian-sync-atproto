// @vitest-environment happy-dom
import type { WorkspaceLeaf } from "obsidian";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { VersionInfo } from "../../src/core/contracts.js";
import {
  VAULT_HISTORY_VIEW,
  VaultHistoryView,
} from "../../src/obsidian/ui/vault-history.js";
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
 * Create a commit that holds some files.
 */
function commit(
  name: string,
  paths: string[],
  patch: Partial<VersionInfo> = {},
): FakeModel["commits"][number] {
  return {
    commit: name,
    at: NOON,
    device: "Laptop",
    versions: paths.map((path, index) =>
      version({ commit: name, file: `f${index}`, path, ...patch }),
    ),
  };
}

describe("history of the vault", () => {
  let model: FakeModel;
  let view: VaultHistoryView;
  let el: HTMLElement;

  beforeEach(() => {
    model = new FakeModel();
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
   * Open the view in a tab.
   */
  async function open(): Promise<void> {
    const { fake } = await startApp();
    const leaf = fake.workspace.getLeaf() as unknown as WorkspaceLeaf;
    view = new VaultHistoryView(leaf, model);
    document.body.append(view.containerEl);
    await fakeView().open();
    el = view.contentEl;
  }

  /**
   * List the first file of each commit on the screen.
   */
  function files(): string[] {
    return texts(el, ".atproto-history-item .atproto-history-title");
  }

  test("has a stable type, a title and an icon", async () => {
    await open();
    expect(view.getViewType()).toBe(VAULT_HISTORY_VIEW);
    expect(view.getDisplayText()).toBe("Vault history");
    expect(view.getIcon()).toBe("history");
  });

  test("shows each commit with its date, device and files", async () => {
    model.commits = [
      commit("c2", ["A.md", "B.md"], { sizeDelta: 12 }),
      commit("c1", ["Old.md"], { kind: "deleted", hash: null, sizeDelta: -5 }),
    ];
    await open();
    const [first, second] = texts(el, ".atproto-history-commit");
    expect(first).toMatch(
      /^.*2026.*Laptop \u00B7 2 filesA\.mdModified \u00B7 \+12 BB\.mdModified \u00B7 \+12 B$/,
    );
    expect(second).toMatch(/Laptop \u00B7 1 fileOld\.mdDeleted$/);
  });

  test("a click opens the version of that commit", async () => {
    model.commits = [commit("c2", ["A.md"]), commit("c1", ["A.md"])];
    await open();
    el.querySelectorAll<HTMLElement>(".atproto-history-item")[1]!.click();
    await settle();
    expect(frontModal()!.querySelector(".modal-title")!.textContent).toBe(
      "A.md",
    );
    expect(model.callsOf("read")).toEqual([[model.commits[1]!.versions[0]]]);
  });

  test("goes back in time page by page, without losing a commit", async () => {
    model.commits = Array.from({ length: 120 }, (_, index) =>
      commit(`c${index}`, [`${index}.md`]),
    );
    await open();
    expect(files()).toHaveLength(50);
    button(el, "Show more").click();
    expect(files()).toHaveLength(100);
    expect(document.activeElement!.textContent).toContain("50.md");
    button(el, "Show more").click();
    expect(files()).toEqual(
      Array.from({ length: 120 }, (_, index) => `${index}.md`),
    );
    expect(buttons(el)).not.toContain("Show more");
  });

  test("adds new commits on top and keeps the pages already asked for", async () => {
    model.commits = Array.from({ length: 120 }, (_, index) =>
      commit(`c${index}`, [`${index}.md`]),
    );
    await open();
    button(el, "Show more").click();
    model.commits = [commit("new", ["New.md"]), ...model.commits];
    model.emit();
    expect(files()).toHaveLength(100);
    expect(files()[0]).toBe("New.md");
    expect(document.activeElement!.textContent).toContain("50.md");
    button(el, "Show more").click();
    expect(files()).toHaveLength(121);
    expect(new Set(files()).size).toBe(121);
  });

  test("leaves the screen alone when nothing changed", async () => {
    model.commits = [commit("c1", ["A.md"])];
    await open();
    const before = el.querySelector("button");
    model.become({ kind: "syncing", progress: null });
    expect(el.querySelector("button")).toBe(before);
  });

  test("folds the files of a large commit", async () => {
    model.commits = [
      commit(
        "c1",
        Array.from({ length: 25 }, (_, index) => `${index}.md`),
      ),
    ];
    await open();
    expect(files()).toHaveLength(10);
    button(el, "Show 15 more files").click();
    expect(files()).toHaveLength(25);
    expect(document.activeElement!.textContent).toContain("10.md");
    model.commits = [commit("c2", ["New.md"]), ...model.commits];
    model.emit();
    expect(files()).toHaveLength(26);
  });

  test("says why there is nothing", async () => {
    await open();
    expect(el.textContent).toBe("Nothing was synchronized yet.");
    model.become({ kind: "locked" });
    expect(el.textContent).toBe("Unlock this device to see the history.");
    model.become({ kind: "not-set-up" });
    expect(el.textContent).toBe("Sync is not set up on this device.");
  });

  test("listens to nothing once closed", async () => {
    await open();
    expect(model.listeners.size).toBe(1);
    await fakeView().close();
    expect(model.listeners.size).toBe(0);
  });
});
