import { Component } from "obsidian";
import type { ConflictAction, OpenConflict } from "../../core/contracts.js";
import {
  PREVIEW_LIMIT,
  renderContent,
  renderDiff,
  type DiffSide,
} from "./diff.js";
import {
  addButton,
  announce,
  describeError,
  formatSize,
  formatTime,
  plural,
  TaskModal,
} from "./common.js";
import { fileName } from "./history-parts.js";

/**
 * The buttons that settle a conflict.
 */
const CHOICES: { choice: ConflictAction; label: string }[] = [
  { choice: "keep-current", label: "Keep current version" },
  { choice: "take-other", label: "Take other version" },
  { choice: "keep-both", label: "Keep both" },
];

/**
 * The buttons that settle every conflict.
 */
const CHOICES_FOR_ALL: { choice: ConflictAction; label: string }[] = [
  { choice: "keep-current", label: "Keep all current versions" },
  { choice: "keep-both", label: "Keep both for all" },
];

/**
 * A conflict on the screen.
 */
interface Item {
  /**
   * The conflict, as it was when its element was built.
   */
  conflict: OpenConflict;

  /**
   * The element.
   */
  el: HTMLElement;

  /**
   * The buttons that settle it.
   */
  buttons: HTMLButtonElement[];

  /**
   * The owner of the images of its comparison.
   */
  owner: Component;
}

/**
 * The window that settles the conflicts.
 */
export class ConflictsModal extends TaskModal {
  /**
   * The conflicts on the screen, by the identifier of their copy.
   *
   * An element lives as long as its conflict, so that settling one does not
   * fold the comparison of another.
   */
  private readonly items = new Map<string, Item>();

  /**
   * The text that counts the conflicts.
   */
  private summaryEl!: HTMLElement;

  /**
   * The buttons for all the conflicts.
   */
  private allEl!: HTMLElement;

  /**
   * The element that holds them, in the order of the model.
   */
  private listEl!: HTMLElement;

  /**
   * Show the open conflicts.
   */
  protected draw(): void {
    this.setTitle("Conflicts");
    this.modalEl.addClass("atproto-history-modal");
    const { bodyEl } = this;
    this.summaryEl = bodyEl.createEl("p");
    this.allEl = bodyEl.createDiv({ cls: "atproto-history-buttons" });
    for (const { choice, label } of CHOICES_FOR_ALL) {
      addButton(this.allEl, {
        text: label,
        onClick: () => this.settle([...this.items.keys()], choice),
      });
    }
    this.listEl = bodyEl.createDiv();
    this.follow(() => this.refresh());
    this.atClose(() => {
      for (const { owner } of this.items.values()) {
        owner.unload();
      }
      this.items.clear();
    });
    this.refresh();
  }

  /**
   * Remove the settled conflicts, and add the new ones.
   */
  private refresh(): void {
    const conflicts = this.model.conflicts();
    const next = new Map(conflicts.map((item) => [item.copy, item]));
    for (const [copy, { conflict, el, owner }] of [...this.items]) {
      if (JSON.stringify(next.get(copy)) !== JSON.stringify(conflict)) {
        owner.unload();
        el.remove();
        this.items.delete(copy);
      }
    }
    conflicts.forEach((conflict, index) => {
      if (!this.items.has(conflict.copy)) {
        const item = this.paint(conflict);
        this.items.set(conflict.copy, item);
        this.listEl.insertBefore(item.el, this.listEl.children[index] ?? null);
      }
    });
    this.summaryEl.setText(
      conflicts.length === 0
        ? "There is no conflict to settle."
        : "These files changed on two devices, and some changes could not be merged. Choose which ones to keep: the rest of a note does not change. Whatever you choose, the history keeps every version.",
    );
    this.update();
  }

  /**
   * Build the element of a conflict.
   *
   * @param conflict The conflict to show.
   * @returns The element and what it owns.
   */
  private paint(conflict: OpenConflict): Item {
    const { answer, copy, copyPath, originalPath } = conflict;
    const name = originalPath ?? copyPath;
    const el = this.listEl.createDiv({
      cls: "atproto-conflict",
      attr: { role: "group", "aria-label": name },
    });
    const owner = new Component();
    owner.load();
    el.createDiv({ cls: "atproto-history-path", text: name });
    if (originalPath === null) {
      el.createDiv({
        cls: "atproto-history-details",
        text: "The current version is a deletion.",
      });
    }
    const version = this.model.version(copy, conflict.commit);
    el.createDiv({
      cls: "atproto-history-details",
      text: `Other version: ${fileName(copyPath)}${
        version
          ? ` \u00B7 ${formatTime(version.at)} \u00B7 ${version.device} \u00B7 ${formatSize(version.size)}`
          : ""
      }`,
    });
    const buttonsEl = el.createDiv({ cls: "atproto-history-buttons" });
    const compare = addButton(buttonsEl, {
      text: "Compare",
      onClick: () => {
        const open = compare.getAttribute("aria-expanded") === "false";
        compare.setAttribute("aria-expanded", String(open));
        compare.setText(open ? "Hide comparison" : "Compare");
        item.owner.unload();
        item.owner = new Component();
        item.owner.load();
        targetEl.empty();
        if (open) {
          void this.compare(item, targetEl.createDiv());
        }
      },
    });
    compare.setAttribute("aria-expanded", "false");
    const buttons = CHOICES.map(({ choice, label }) => {
      const button = addButton(buttonsEl, {
        text: label,
        onClick: () => this.settle([copy], choice),
      });
      if (answer !== null) {
        button.setAttribute("aria-pressed", String(choice === answer));
        button.toggleClass("is-active", choice === answer);
      }
      return button;
    });
    const answered = CHOICES.find(({ choice }) => choice === answer);
    if (answered) {
      el.createDiv({
        cls: "atproto-history-details",
        text: `Your answer: ${answered.label}. This will be done at the next sync, and you can still change it.`,
      });
    }
    const item: Item = { conflict, el, buttons, owner };
    const targetEl = el.createDiv({ cls: "atproto-version-body" });
    return item;
  }

  /**
   * Show the differences between a file and its copy.
   *
   * @param item The conflict to show.
   * @param targetEl The element to fill, removed when the comparison closes.
   */
  private async compare(item: Item, targetEl: HTMLElement): Promise<void> {
    const { owner, conflict } = item;
    targetEl.setAttribute("aria-busy", "true");
    targetEl.createEl("p", { text: "Loading\u2026", attr: { role: "status" } });
    let paint: () => void;
    try {
      paint = await this.prepare(conflict, targetEl, owner);
    } catch (error) {
      const message = describeError(error);
      paint = () => {
        targetEl.createEl("p", { text: message });
      };
    }
    // Closed meanwhile: an image made now would never be freed.
    if (item.owner !== owner || !targetEl.isConnected) {
      return;
    }
    targetEl.removeAttribute("aria-busy");
    targetEl.empty();
    paint();
  }

  /**
   * Read both versions of a conflict.
   *
   * @param conflict The conflict to read.
   * @param targetEl The element to fill.
   * @param owner The owner of the images.
   * @returns The function that shows the comparison.
   */
  private async prepare(
    conflict: OpenConflict,
    targetEl: HTMLElement,
    owner: Component,
  ): Promise<() => void> {
    const { copy, commit, copyPath, originalPath } = conflict;
    const note = (text: string) => (): void => {
      targetEl.createEl("p", { text });
    };
    const version = this.model.version(copy, commit);
    if (version && version.size > PREVIEW_LIMIT) {
      return note(
        `The other version is too large to be compared (${formatSize(version.size)}).`,
      );
    }
    const size =
      originalPath === null ? null : await this.model.sizeOnDisk(originalPath);
    if (size !== null && size > PREVIEW_LIMIT) {
      return note(
        `The current version is too large to be compared (${formatSize(size)}).`,
      );
    }
    const read = await this.model.otherVersion(conflict);
    if (!read) {
      return note("The other version cannot be read on this device.");
    }
    const { bytes, isExact } = read;
    const other: DiffSide = { label: "Other version", path: copyPath, bytes };
    const current =
      originalPath === null ? null : await this.model.readDisk(originalPath);
    if (originalPath === null || current === null) {
      return () => {
        note(
          "The file is not on this device now. This is the other version:",
        )();
        renderContent(targetEl, other, owner);
      };
    }
    return () => {
      if (!isExact) {
        note(
          "The common version cannot be read now, so this shows every difference. Only the lines that could not be merged will change.",
        )();
      }
      renderDiff(
        targetEl,
        { label: "Current version", path: originalPath, bytes: current },
        other,
        owner,
      );
    };
  }

  /**
   * Ask the model to keep the chosen versions, then go to the next conflict.
   *
   * @param copies The file identifiers of the copies.
   * @param choice What to keep.
   */
  private async settle(
    copies: string[],
    choice: ConflictAction,
  ): Promise<void> {
    const place = Array.from(this.listEl.children).findIndex(
      (el) => el === this.items.get(copies[0]!)?.el,
    );
    const done = await this.run("Settling\u2026", async () => {
      announce(
        await this.model.resolve(copies, choice),
        `Settled ${plural(copies.length, "conflict")}.`,
      );
    });
    if (this.isClosed) {
      return;
    }
    this.refresh();
    if (done && this.items.size === 0) {
      this.close();
    } else if (done) {
      // The button went away with its conflict: the keyboard goes on from the
      // next one.
      const last = this.listEl.childElementCount - 1;
      this.listEl.children[Math.min(place, last)]
        ?.querySelector("button")
        ?.focus({ preventScroll: true });
    }
  }

  /**
   * Enable what can be done now.
   */
  private update(): void {
    this.allEl.toggleClass("is-hidden", this.items.size < 2);
    for (const { buttons } of this.items.values()) {
      for (const button of buttons) {
        // A conflict that comes while an action runs has to wait for it.
        button.disabled = this.isBusy();
      }
    }
  }
}
