import type { VersionInfo } from "../../core/contracts.js";
import {
  addButton,
  addButtonRow,
  announce,
  formatSize,
  formatTime,
  openOnce,
  plural,
  redraw,
  TaskModal,
} from "./common.js";
import { fileName, historyUnavailable } from "./history-parts.js";
import { VersionModal } from "./version.js";

/**
 * The files added to the list at once.
 */
const PAGE = 100;

/**
 * The window that brings deleted files back.
 */
export class DeletedFilesModal extends TaskModal {
  /**
   * The deleted files, the last deleted first.
   */
  private files: VersionInfo[] = [];

  /**
   * The identifiers of the chosen files, even when the filter hides them.
   */
  private readonly chosen = new Set<string>();

  /**
   * The number of files on the screen.
   */
  private limit = PAGE;

  /**
   * What the list was built from, to leave the screen alone when nothing
   * changed.
   */
  private shown = "";

  /**
   * The field that filters by path.
   */
  private filterEl!: HTMLInputElement;

  /**
   * The checkbox that chooses every file of the filter.
   */
  private allEl!: HTMLInputElement;

  /**
   * The text of this checkbox.
   */
  private allTextEl!: HTMLElement;

  /**
   * The element that holds the rows.
   */
  private listEl!: HTMLElement;

  /**
   * The button that brings the chosen files back.
   */
  private restoreEl!: HTMLButtonElement;

  /**
   * Show the deleted files.
   */
  protected draw(): void {
    this.setTitle("Deleted files");
    this.modalEl.addClass("atproto-history-modal");
    const { bodyEl } = this;
    this.filterEl = bodyEl.createEl("input", {
      cls: "atproto-deleted-filter",
      type: "search",
      placeholder: "Filter by path",
      attr: { "aria-label": "Filter by path" },
    });
    this.filterEl.addEventListener("input", () => {
      this.limit = PAGE;
      this.paint();
    });
    const labelEl = bodyEl.createEl("label", { cls: "atproto-deleted-all" });
    this.allEl = labelEl.createEl("input", { type: "checkbox" });
    this.allTextEl = labelEl.createSpan();
    this.allEl.addEventListener("change", () => {
      for (const { file } of this.matching()) {
        this.choose(file, this.allEl.checked);
      }
      this.paint();
    });
    this.listEl = bodyEl.createDiv({ cls: "atproto-deleted-list" });
    this.restoreEl = addButton(addButtonRow(bodyEl), {
      text: "Restore",
      cta: true,
      onClick: () => this.restore(),
    });
    this.follow(() => this.refresh());
    this.refresh();
  }

  /**
   * Build the list again when other files are deleted, or came back.
   */
  private refresh(): void {
    const files = this.model.deletedFiles();
    const next = JSON.stringify([historyUnavailable(this.model), files]);
    if (next === this.shown) {
      return;
    }
    this.shown = next;
    this.files = files;
    for (const file of [...this.chosen]) {
      if (!files.some((version) => version.file === file)) {
        this.chosen.delete(file);
      }
    }
    this.paint();
  }

  /**
   * Get the files that match the filter.
   *
   * @returns The files, the last deleted first.
   */
  private matching(): VersionInfo[] {
    const text = this.filterEl.value.trim().toLowerCase();
    return this.files.filter(({ path }) => path.toLowerCase().includes(text));
  }

  /**
   * Add a file to the choice, or remove it.
   *
   * @param file The file identifier.
   * @param chosen Whether the user wants it.
   */
  private choose(file: string, chosen: boolean): void {
    if (chosen) {
      this.chosen.add(file);
    } else {
      this.chosen.delete(file);
    }
  }

  /**
   * Show the files that match the filter.
   */
  private paint(): void {
    const files = this.matching();
    redraw(this.listEl, () => {
      if (files.length === 0) {
        this.listEl.createEl("p", {
          text:
            historyUnavailable(this.model) ??
            (this.files.length === 0
              ? "No deleted file."
              : "No deleted file matches this filter."),
        });
        return;
      }
      for (const version of files.slice(0, this.limit)) {
        this.paintFile(version);
      }
      if (files.length > this.limit) {
        addButton(this.listEl, {
          text: "Show more",
          key: "more",
          onClick: () => {
            this.limit += PAGE;
            this.paint();
          },
        });
      }
    });
    this.update();
  }

  /**
   * Show a file, with its checkbox and the button that opens it.
   *
   * @param version The last living version of the file, dated from its
   *   deletion.
   */
  private paintFile(version: VersionInfo): void {
    const { file, path } = version;
    const rowEl = this.listEl.createDiv({ cls: "atproto-deleted-file" });
    // The label makes the whole text a target for a finger.
    const labelEl = rowEl.createEl("label");
    const box = labelEl.createEl("input", {
      type: "checkbox",
      attr: { "data-atproto-key": `choose ${file}` },
    });
    box.checked = this.chosen.has(file);
    box.addEventListener("change", () => {
      this.choose(file, box.checked);
      this.update();
    });
    const textEl = labelEl.createSpan({ cls: "atproto-history-text" });
    textEl.createSpan({ cls: "atproto-history-title", text: path });
    textEl.createSpan({
      cls: "atproto-history-details",
      text: `Deleted ${formatTime(version.at)} \u00B7 ${version.device} \u00B7 ${formatSize(version.size)}`,
    });
    addButton(rowEl, {
      text: "View",
      label: `View ${path}`,
      key: `view ${file}`,
      onClick: () => {
        // The version of the history has its own date, not the one of the
        // deletion.
        const own = this.model.version(file, version.commit) ?? version;
        openOnce("version", new VersionModal(this.app, this.model, own));
      },
    });
  }

  /**
   * Show the choice on the controls that depend on it.
   */
  private update(): void {
    const matching = this.matching();
    const count = matching.filter(({ file }) => this.chosen.has(file)).length;
    const hidden = this.chosen.size - count;
    this.allEl.checked = count > 0 && count === matching.length;
    this.allEl.indeterminate = count > 0 && count < matching.length;
    this.allEl.disabled = matching.length === 0;
    this.allTextEl.setText(
      `Select all ${plural(matching.length, "file")}${
        hidden > 0
          ? ` (${hidden} selected ${hidden === 1 ? "file is" : "files are"} hidden by the filter)`
          : ""
      }`,
    );
    this.restoreEl.disabled = this.isBusy() || this.chosen.size === 0;
    this.restoreEl.setText(
      this.chosen.size === 0
        ? "Restore"
        : `Restore ${plural(this.chosen.size, "file")}`,
    );
  }

  /**
   * Bring the chosen files back.
   */
  private async restore(): Promise<void> {
    const versions = this.files.filter(({ file }) => this.chosen.has(file));
    const [first] = versions;
    const done = await this.run("Restoring\u2026", async () => {
      announce(
        await this.model.restore(versions),
        versions.length === 1
          ? `Restored ${fileName(first!.path)}.`
          : `Restored ${plural(versions.length, "file")}.`,
      );
    });
    if (done) {
      this.close();
    } else {
      this.update();
    }
  }
}
