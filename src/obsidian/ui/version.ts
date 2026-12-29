import { Component, Notice, type App } from "obsidian";
import type { VersionInfo } from "../../core/contracts.js";
import {
  PREVIEW_LIMIT,
  renderContent,
  renderDiff,
  type DiffSide,
} from "./diff.js";
import {
  addButton,
  addButtonRow,
  announce,
  describeError,
  formatSize,
  formatTime,
  TaskModal,
} from "./common.js";
import { describeKind, fileName, formatDelta } from "./history-parts.js";
import type { AppModel } from "../../core/app/model.js";

/**
 * What the window shows about the version.
 */
type Page = "content" | "previous" | "current";

/**
 * The buttons that choose the page.
 */
const PAGES: { page: Page; label: string }[] = [
  { page: "content", label: "Content" },
  { page: "previous", label: "Changes from the previous version" },
  { page: "current", label: "Changes to the current file" },
];

/**
 * The reason to wait before any action.
 */
const LOADING = "Loading\u2026";

/**
 * Find where a file is now.
 *
 * @param model The model of the plugin.
 * @param version Any version of the file.
 * @returns The path, or `null` when the file is deleted.
 */
function currentPath(model: AppModel, version: VersionInfo): string | null {
  const [last] = model.fileHistory(version.path);
  if (last?.file === version.file) {
    return last.kind === "deleted" ? null : last.path;
  }
  // The file was renamed since: look for its last version in the whole
  // history. The page grows, because its end is often near.
  for (let limit = 100; ; limit *= 10) {
    const commits = model.vaultHistory(limit);
    for (const { versions } of commits) {
      const found = versions.find((item) => item.file === version.file);
      if (found) {
        return found.kind === "deleted" ? null : found.path;
      }
    }
    if (commits.length < limit) {
      return null;
    }
  }
}

/**
 * The window that shows a version of a file, and brings it back.
 */
export class VersionModal extends TaskModal {
  /**
   * The page on the screen.
   */
  private page: Page = "content";

  /**
   * Why the version cannot be restored nor copied, or `null` when it can.
   */
  private blocked: string | null = LOADING;

  /**
   * The number of pages asked for, to drop the late answers.
   */
  private turn = 0;

  /**
   * The contents read or being read, by commit, to ask for each one once.
   */
  private readonly contents = new Map<string, Promise<Uint8Array | null>>();

  /**
   * The owner of the images on the screen.
   */
  private owner = new Component();

  /**
   * The element of the page.
   */
  private pageEl!: HTMLElement;

  /**
   * The element that explains why the actions are disabled.
   */
  private reasonEl!: HTMLElement;

  /**
   * The buttons of the pages.
   */
  private pageButtons = new Map<Page, HTMLButtonElement>();

  /**
   * The buttons that need the content.
   */
  private actionButtons: HTMLButtonElement[] = [];

  /**
   * Create a new version window instance.
   *
   * @param app The Obsidian application.
   * @param model The state and the actions of the plugin.
   * @param version The version to show first.
   */
  constructor(
    app: App,
    model: AppModel,
    private version: VersionInfo,
  ) {
    super(app, model);
  }

  /**
   * Show the version, and free its images at the end.
   */
  protected draw(): void {
    this.modalEl.addClass("atproto-history-modal");
    this.atClose(() => {
      // The answers that did not come yet are too late.
      this.turn++;
      this.owner.unload();
    });
    this.build();
  }

  /**
   * Fill the window for the current version.
   */
  private build(): void {
    const { version } = this;
    const deletion = version.hash === null;
    this.setTitle(fileName(version.path));
    this.bodyEl.empty();
    this.pageButtons.clear();
    this.blocked = LOADING;

    const factsEl = this.bodyEl.createDiv({ cls: "atproto-version-facts" });
    // The title already says it all for a file at the root of the vault.
    if (version.path.includes("/")) {
      factsEl.createDiv({ cls: "atproto-history-path", text: version.path });
    }
    factsEl.createDiv({
      cls: "atproto-history-details",
      text: [
        formatTime(version.at),
        version.device,
        describeKind(version),
        ...(deletion
          ? []
          : [formatSize(version.size), formatDelta(version.sizeDelta)]),
      ].join(" \u00B7 "),
    });

    if (!deletion) {
      const pagesEl = this.bodyEl.createDiv({
        cls: "atproto-version-pages",
        attr: { role: "group", "aria-label": "What to show" },
      });
      for (const { page, label } of PAGES) {
        this.pageButtons.set(
          page,
          addButton(pagesEl, { text: label, onClick: () => this.show(page) }),
        );
      }
    }

    this.pageEl = this.bodyEl.createDiv({ cls: "atproto-version-body" });
    this.reasonEl = this.bodyEl.createDiv({
      cls: "atproto-history-status",
      attr: { role: "status" },
    });
    const row = addButtonRow(this.bodyEl);
    this.actionButtons = [
      addButton(row, {
        text: "Restore this version",
        cta: true,
        onClick: () => this.restore(),
      }),
      addButton(row, {
        text: "Save as a copy",
        onClick: () => this.saveCopy(),
      }),
    ];

    if (deletion) {
      this.showDeletion();
    } else {
      void this.show(this.page);
    }
  }

  /**
   * Explain that this version has no content.
   */
  private showDeletion(): void {
    this.turn++;
    this.blocked = "A deletion has no content to restore.";
    this.refresh();
    this.note("The file was deleted in this version.");
    const { file, previous } = this.version;
    const before =
      previous === null ? null : this.model.version(file, previous);
    if (before) {
      addButton(this.pageEl, {
        text: "Show the previous version",
        onClick: () => {
          this.version = before;
          this.build();
          // The button is gone: keep the keyboard inside the window.
          this.pageButtons.get("content")?.focus();
        },
      });
    }
  }

  /**
   * Read what a page needs, then show it.
   *
   * @param page The page to show.
   */
  private async show(page: Page): Promise<void> {
    const turn = ++this.turn;
    this.page = page;
    this.refresh();
    this.owner.unload();
    this.owner = new Component();
    this.owner.load();
    this.pageEl.empty();
    this.pageEl.setAttribute("aria-busy", "true");
    this.note(LOADING);
    let paint: () => void;
    try {
      paint = await this.prepare(page);
    } catch (error) {
      const message = describeError(error);
      paint = () => {
        this.note(message);
        addButton(this.pageEl, {
          text: "Try again",
          onClick: () => this.show(page),
        });
      };
    }
    if (turn !== this.turn) {
      return;
    }
    this.pageEl.removeAttribute("aria-busy");
    this.pageEl.empty();
    paint();
    this.refresh();
  }

  /**
   * Read the contents of a page.
   *
   * @param page The page to prepare.
   * @returns The function that shows the page.
   */
  private async prepare(page: Page): Promise<() => void> {
    const { version } = this;
    if (version.size > PREVIEW_LIMIT) {
      // Too large for the memory of a phone. The server is asked for it only
      // if the user wants it back.
      this.blocked = null;
      const size = formatSize(version.size);
      return () =>
        this.note(`This version is too large to be shown (${size}).`);
    }
    const bytes = await this.readOwn();
    if (bytes === null) {
      return () => this.note("There is nothing to show.");
    }
    const own = { label: "This version", path: version.path, bytes };
    if (page === "content") {
      return () => renderContent(this.pageEl, own, this.owner);
    }
    const other =
      page === "previous"
        ? await this.readPrevious()
        : await this.readCurrent();
    if (typeof other === "string") {
      return () => this.note(other);
    }
    const sides: [DiffSide, DiffSide] =
      page === "previous" ? [other, own] : [own, other];
    return () => renderDiff(this.pageEl, ...sides, this.owner);
  }

  /**
   * Read the version, and decide if the actions are possible.
   *
   * @returns The bytes, or `null` when the server lost them.
   *
   * @throws {UserError} When they cannot be read now.
   */
  private async readOwn(): Promise<Uint8Array | null> {
    const { version } = this;
    try {
      const bytes = await this.read(version);
      if (version === this.version) {
        this.blocked =
          bytes === null
            ? "The server no longer has the content of this version."
            : null;
      }
      return bytes;
    } catch (error) {
      if (version === this.version) {
        this.blocked = "The content of this version cannot be read now.";
      }
      throw error;
    }
  }

  /**
   * Read the version before this one.
   *
   * @returns The content, or the reason why there is nothing to compare.
   *
   * @throws {UserError} When it cannot be read now.
   */
  private async readPrevious(): Promise<DiffSide | string> {
    const { file, hash, previous } = this.version;
    if (previous === null) {
      return "This is the first version of the file.";
    }
    const before = this.model.version(file, previous);
    if (!before) {
      return "The previous version is unknown on this device.";
    }
    if (before.hash === null) {
      return "The file was deleted before this version.";
    }
    if (before.hash === hash) {
      return "This version did not change the content.";
    }
    if (before.size > PREVIEW_LIMIT) {
      return `The previous version is too large to be compared (${formatSize(before.size)}).`;
    }
    const bytes = await this.read(before);
    return bytes === null
      ? "The server no longer has the content of the previous version."
      : { label: "Previous version", path: before.path, bytes };
  }

  /**
   * Read the file as it is on this device.
   *
   * @returns The content, or the reason why there is nothing to compare.
   */
  private async readCurrent(): Promise<DiffSide | string> {
    const path = currentPath(this.model, this.version);
    const size = path === null ? null : await this.model.sizeOnDisk(path);
    if (size !== null && size > PREVIEW_LIMIT) {
      return `The current file is too large to be compared (${formatSize(size)}).`;
    }
    const bytes = path === null ? null : await this.model.readDisk(path);
    return path === null || bytes === null
      ? "The file is not on this device now."
      : { label: "Current file", path, bytes };
  }

  /**
   * Read a version, unless this window already did.
   *
   * @param version The version to read.
   * @returns The bytes, or `null` when the server lost them.
   */
  private read(version: VersionInfo): Promise<Uint8Array | null> {
    const known = this.contents.get(version.commit);
    if (known) {
      return known;
    }
    const reading = this.model.read(version);
    this.contents.set(version.commit, reading);
    // A failure can be over at the next attempt.
    reading.catch(() => this.contents.delete(version.commit));
    return reading;
  }

  /**
   * Bring the version back, then close.
   */
  private async restore(): Promise<void> {
    const { version } = this;
    const done = await this.run("Restoring\u2026", async () => {
      announce(
        await this.model.restore([version]),
        `Restored ${fileName(version.path)}.`,
      );
    });
    if (done) {
      this.close();
    } else {
      this.refresh();
    }
  }

  /**
   * Write the version next to its file.
   */
  private async saveCopy(): Promise<void> {
    await this.run("Saving\u2026", async () => {
      new Notice(`Saved as ${await this.model.saveCopy(this.version)}.`);
    });
    this.refresh();
  }

  /**
   * Show a sentence in the page.
   *
   * @param text The sentence.
   */
  private note(text: string): void {
    this.pageEl.createEl("p", { text });
  }

  /**
   * Enable what can be done now.
   */
  private refresh(): void {
    for (const [page, button] of this.pageButtons) {
      button.setAttribute("aria-pressed", String(page === this.page));
      button.toggleClass("is-active", page === this.page);
    }
    for (const button of this.actionButtons) {
      button.disabled = this.isBusy() || this.blocked !== null;
    }
    this.reasonEl.setText(
      this.blocked === null || this.blocked === LOADING ? "" : this.blocked,
    );
  }
}
