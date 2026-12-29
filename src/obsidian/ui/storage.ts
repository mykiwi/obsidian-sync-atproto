import { Platform, setIcon, SettingPage, type App } from "obsidian";
import type { AppModel } from "../../core/app/model.js";
import type {
  StorageNode,
  StoragePart,
  StorageReport,
  StorageSize,
  StoredVersion,
} from "../../core/history/storage.js";
import {
  addButton,
  formatSize,
  formatTime,
  openOnce,
  plural,
  redraw,
} from "./common.js";
import { historyUnavailable } from "./history-parts.js";
import { VersionModal } from "./version.js";

/**
 * The number of rows that the list shows before asking to show more.
 */
const PAGE = 100;

/**
 * The part of a full bar under which a bar has a single color, and the one
 * under which a color is left out. They would look larger than they are.
 */
const TINY = { bar: 0.03, color: 0.01 };

/**
 * The time that Obsidian takes to put the page in its window, in milliseconds.
 */
const OPENING = 60;

/**
 * The key of the row that goes back to the folder above.
 */
const UP = "..";

/**
 * The identifier of the button that names what the list shows.
 */
const HERE = "atproto-storage-here";

/**
 * The reasons to store something, in the order of the bars.
 */
const PARTS: { part: StoragePart; name: string }[] = [
  { part: "current", name: "Current files" },
  { part: "old", name: "Old versions" },
  { part: "deleted", name: "Deleted files" },
];

/**
 * What the sizes, the bars and the order of the list count.
 */
type Measure = "all" | "current" | "old";

/**
 * The choices of measure.
 */
const MEASURES: { value: Measure; name: string }[] = [
  { value: "all", name: "All" },
  { value: "current", name: "Current" },
  { value: "old", name: "Old versions" },
];

/**
 * The way to go through the files: folder by folder, or all of them at once.
 */
type View = "folders" | "largest";

/**
 * The choices of view.
 */
const VIEWS: { value: View; name: string }[] = [
  { value: "folders", name: "Folders" },
  { value: "largest", name: "Largest files" },
];

/**
 * The keys of the list, as the page explains them.
 */
const KEYS: { keys: string[]; action: string }[] = [
  { keys: ["\u2191", "\u2193"], action: "move" },
  { keys: ["\u2192"], action: "open" },
  { keys: ["\u2190"], action: "back" },
  { keys: ["a"], action: "measure" },
  { keys: ["s"], action: "order" },
  { keys: ["l"], action: "largest files" },
];

/**
 * A line of the list.
 */
interface Row {
  /**
   * What tells it from the other lines.
   */
  key: string;

  /**
   * The name of the file or folder, or the date of the version.
   */
  name: string;

  /**
   * The folder of the file, when the list does not say it.
   */
  place: string;

  /**
   * The path of the file or folder, which may not fit in the line. A version
   * has none.
   */
  path: string;

  /**
   * What it takes on the server.
   */
  size: StorageSize;

  /**
   * What the chosen measure counts of this size.
   */
  value: number;

  /**
   * The last column: what it contains, or the device of the version.
   */
  info: string;

  /**
   * Indicates if it is a folder.
   */
  isFolder: boolean;

  /**
   * Show what it contains.
   */
  open: () => void;
}

/**
 * Get the size of a whole.
 *
 * @param size The bytes by reason.
 * @returns Their sum.
 */
export function totalOf(size: StorageSize): number {
  return size.current + size.old + size.deleted;
}

/**
 * Get the name to show for a file or a folder.
 *
 * @param node The entry of the tree.
 * @returns Its own name, or a description for the ones that have none.
 */
function nameOf(node: StorageNode): string {
  switch (node.kind) {
    case "vault":
      return "Vault";
    case "deleted":
      return "(deleted files)";
    case "duplicates":
      return "(removed duplicates)";
    default:
      return node.name;
  }
}

/**
 * List every file of a tree.
 *
 * @param node The folder to look in.
 * @returns The files, the ones that do not exist anymore included.
 */
function filesOf(node: StorageNode): StorageNode[] {
  return node.kind === "file" ? [node] : node.children.flatMap(filesOf);
}

/**
 * Count the files that still exist in the vault, or the ones of a folder.
 *
 * @param node The folder.
 * @returns The number of files.
 */
function countFiles(node: StorageNode): number {
  return node.kind === "vault"
    ? node.children
        .filter(({ kind }) => kind !== "deleted" && kind !== "duplicates")
        .reduce((sum, { files }) => sum + files, 0)
    : node.files;
}

/**
 * The page of the settings that shows what takes the space on the server.
 *
 * It works like ncdu: a list sorted by size, where a folder opens in place, and
 * where everything can be done from the keyboard.
 */
export class StoragePage extends SettingPage {
  /**
   * What the page shows, or `null` while the history cannot be read.
   */
  private report: StorageReport | null = null;

  /**
   * The folders that lead to the list, from the vault. The last one may be a
   * file, whose versions are then the list.
   */
  private trail: StorageNode[] = [];

  /**
   * The way to go through the files.
   */
  private view: View = "folders";

  /**
   * What the list counts.
   */
  private measure: Measure = "all";

  /**
   * Indicates if a folder is sorted by name rather than by size.
   */
  private isByName = false;

  /**
   * The lines of the list, those that are not drawn yet included.
   */
  private rows: Row[] = [];

  /**
   * The number of lines to draw.
   */
  private limit = PAGE;

  /**
   * The key of the line that the keyboard acts on.
   */
  private selected = "";

  /**
   * The element of the list, once there is something to list.
   */
  private listEl: HTMLElement | null = null;

  /**
   * Indicates if a sync was running when the page was drawn.
   */
  private isPartial = false;

  /**
   * Stop following the model.
   */
  private unsubscribe: () => void = () => {};

  /**
   * Create a new storage page instance.
   *
   * @param app The Obsidian application.
   * @param model The state and the actions of the plugin.
   */
  constructor(
    private readonly app: App,
    private readonly model: AppModel,
  ) {
    super();
    this.title = "Storage";
  }

  /**
   * Draw the page, and give it the keyboard.
   */
  display(): void {
    this.containerEl.addClass("atproto-storage");
    this.containerEl.onkeydown = (event) => this.press(event);
    this.unsubscribe();
    this.unsubscribe = this.model.subscribe(() => this.follow());
    this.load();
    if (!Platform.isMobile) {
      window.setTimeout(
        () => this.listEl?.focus({ preventScroll: true }),
        OPENING,
      );
    }
  }

  /**
   * Leave the page.
   */
  override hide(): void {
    this.unsubscribe();
    super.hide();
  }

  // --- What the page follows -------------------------------------------------

  /**
   * Draw the page again when the history changed.
   */
  private follow(): void {
    if (!this.containerEl.isConnected) {
      // Obsidian does not say when the window of the settings is destroyed.
      this.unsubscribe();
      return;
    }
    const isEmpty = !this.report || this.report.root.files === 0;
    // A cycle changes the history many times in a second.
    if (!isEmpty && this.isSyncing()) {
      return;
    }
    if (isEmpty || this.isPartial || this.model.storage() !== this.report) {
      this.load();
    }
  }

  /**
   * Read the sizes again, and stay in the same folder when it still exists.
   */
  private load(): void {
    const keys = this.trail.map(({ key }) => key).slice(1);
    this.report = this.model.storage();
    this.trail = [];
    if (this.report) {
      let here = this.report.root;
      this.trail.push(here);
      for (const key of keys) {
        const inside = this.view === "largest" ? filesOf(here) : here.children;
        const next = inside.find((node) => node.key === key);
        if (!next) {
          break;
        }
        this.trail.push(next);
        here = next;
      }
    }
    this.paint();
  }

  /**
   * Determine if a sync is running.
   *
   * @returns Whether the sizes may change at any time.
   */
  private isSyncing(): boolean {
    return this.model.status().activity.kind === "syncing";
  }

  // --- What the list holds ---------------------------------------------------

  /**
   * Get what the list shows.
   *
   * @returns The folder, or the file whose versions are listed.
   */
  private here(): StorageNode {
    return this.trail[this.trail.length - 1]!;
  }

  /**
   * Determine if the list holds every file of the vault.
   *
   * @returns Whether folders are left out.
   */
  private isFlat(): boolean {
    return this.view === "largest" && this.trail.length === 1;
  }

  /**
   * Get what the chosen measure counts.
   *
   * @param size The bytes by reason.
   * @returns The bytes to show.
   */
  private valueOf(size: StorageSize): number {
    return this.measure === "all" ? totalOf(size) : size[this.measure];
  }

  /**
   * List the lines, in the chosen order.
   *
   * @param report What the page shows.
   * @returns The lines that the measure counts, after the way back.
   */
  private listRows(report: StorageReport): Row[] {
    const here = this.here();
    let rows: Row[];
    if (here.kind === "file") {
      rows = report
        .versionsOf(here.key)
        .map((version) => this.versionRow(version));
    } else {
      rows = (
        this.isFlat()
          ? here.children.flatMap((group) =>
              filesOf(group).map((node) => this.nodeRow(node, group.kind)),
            )
          : here.children.map((node) => this.nodeRow(node, here.kind))
      ).sort((a, b) =>
        this.isByName && !this.isFlat()
          ? a.name.localeCompare(b.name)
          : b.value - a.value || a.name.localeCompare(b.name),
      );
    }
    rows = rows.filter(({ value }) => value > 0);
    if (this.trail.length > 1) {
      rows.unshift({
        key: UP,
        name: UP,
        place: "",
        path: "",
        size: { current: 0, old: 0, deleted: 0 },
        value: 0,
        info: "",
        isFolder: true,
        open: () => this.goTo(this.trail.length - 2),
      });
    }
    return rows;
  }

  /**
   * Describe the line of a file or of a folder.
   *
   * @param node The entry of the tree.
   * @param group What the folder that holds it is. In the list of every file,
   *   the folder at the top of the vault.
   * @returns The line, which opens it.
   */
  private nodeRow(node: StorageNode, group: StorageNode["kind"]): Row {
    const isFile = node.kind === "file";
    const isGone = group === "deleted" || group === "duplicates";
    const name = nameOf(node);
    let place = this.isFlat() || isGone ? node.folder : "";
    if (this.isFlat() && isGone) {
      place = group === "deleted" ? "deleted" : "removed duplicate";
    }
    return {
      key: node.key,
      name,
      place,
      path: node.folder === "" ? name : `${node.folder}/${name}`,
      size: node.size,
      value: this.valueOf(node.size),
      info: isFile
        ? plural(node.versions, "version")
        : plural(node.files, "file"),
      isFolder: !isFile,
      open: () => this.enter(node),
    };
  }

  /**
   * Describe the line of a version.
   *
   * @param version The version, with what it takes.
   * @returns The line, which opens the version in a window.
   */
  private versionRow(version: StoredVersion): Row {
    const { commit, at, device, part, stored } = version;
    const size = { current: 0, old: 0, deleted: 0, [part]: stored };
    return {
      key: commit,
      // To write a date is slow, and most of the lines are never drawn.
      get name() {
        return formatTime(at);
      },
      place: "",
      path: "",
      size,
      value: this.valueOf(size),
      info: part === "current" ? `current \u00B7 ${device}` : device,
      isFolder: false,
      open: () => {
        const modal = new VersionModal(this.app, this.model, version);
        // The list may be another one when the window closes.
        modal.atClose(() => this.listEl?.focus({ preventScroll: true }));
        // The main window can show a version of its own meanwhile.
        openOnce("stored-version", modal);
      },
    };
  }

  // --- Drawing ---------------------------------------------------------------

  /**
   * Draw the page.
   *
   * @param isMoving Whether the list shows something else than before.
   */
  private paint(isMoving = false): void {
    const { containerEl, report } = this;
    const hadFocus = this.hasFocus();
    const scroll = isMoving ? 0 : (this.listEl?.scrollTop ?? 0);
    this.listEl = null;
    this.isPartial = this.isSyncing();
    const draw = () => {
      if (!report || report.root.files === 0) {
        containerEl.createEl("p", {
          text:
            historyUnavailable(this.model) ??
            "Nothing to show yet. Sizes appear here once this device has synced some files.",
        });
        return;
      }
      this.paintSummary(report.root);
      const toolsEl = containerEl.createDiv({ cls: "atproto-storage-tools" });
      this.paintChoice(toolsEl, "View", VIEWS, this.view, (view) =>
        this.show(view),
      );
      this.paintChoice(toolsEl, "Count", MEASURES, this.measure, (measure) => {
        this.measure = measure;
        this.paint(true);
      });
      const panelEl = containerEl.createDiv({ cls: "atproto-storage-panel" });
      this.paintTrail(panelEl);
      this.paintList(panelEl, report);
      this.paintFoot(panelEl);
      if (!Platform.isMobile) {
        this.paintKeys();
      }
      containerEl.createEl("p", {
        cls: "atproto-storage-note",
        text: "Nothing is ever erased from the server. Deleting or excluding a file frees no space there.",
      });
    };
    // On a phone, the whole page scrolls. It would go back to its top while it
    // is empty, or to the button that has the focus.
    containerEl.style.minHeight = `${containerEl.offsetHeight}px`;
    redraw(containerEl, draw, { preventScroll: true });
    containerEl.style.removeProperty("min-height");
    const listEl = this.listEl as HTMLElement | null;
    if (!listEl) {
      return;
    }
    if (hadFocus && !this.hasFocus()) {
      // The button that had it is gone.
      listEl.focus({ preventScroll: true });
    }
    listEl.scrollTop = scroll;
    // On a phone, the whole page scrolls: only the way back finds its line.
    this.select(this.selected, isMoving && !Platform.isPhone);
  }

  /**
   * Determine if the page has the keyboard.
   *
   * @returns Whether the focus is on one of its elements.
   */
  private hasFocus(): boolean {
    const { containerEl } = this;
    return containerEl.contains(containerEl.ownerDocument.activeElement);
  }

  /**
   * Draw what the whole vault takes.
   *
   * @param root The whole vault.
   */
  private paintSummary(root: StorageNode): void {
    const { containerEl } = this;
    const total = totalOf(root.size);
    const headEl = containerEl.createDiv({ cls: "atproto-storage-head" });
    headEl.createSpan({
      cls: "atproto-storage-total",
      text: `About ${formatSize(total)}`,
    });
    headEl.createSpan({
      cls: "atproto-storage-sub",
      text: `on your server \u00B7 ${plural(countFiles(root), "file")}, ${plural(root.versions, "version")}`,
    });
    if (this.isPartial) {
      containerEl.createEl("p", {
        cls: "atproto-storage-note",
        text: "Sync is running. These sizes are updated when it ends.",
      });
    }
    const shares = PARTS.map(({ part }) => ({ part, value: root.size[part] }));
    this.paintBar(containerEl, shares, total);
    const legendEl = containerEl.createEl("ul", {
      cls: "atproto-storage-legend",
    });
    for (const { part, name } of PARTS) {
      const itemEl = legendEl.createEl("li");
      itemEl.createSpan({ cls: `atproto-storage-key is-${part}` });
      itemEl.createSpan({ text: name });
      itemEl.createEl("strong", { text: formatSize(root.size[part]) });
    }
  }

  /**
   * Draw a bar.
   *
   * @param parentEl The element to add to.
   * @param shares The bytes of each color.
   * @param full The bytes of a full bar.
   */
  private paintBar(
    parentEl: HTMLElement,
    shares: { part: StoragePart; value: number }[],
    full: number,
  ): void {
    const barEl = parentEl.createSpan({
      cls: "atproto-storage-bar",
      attr: { "aria-hidden": "true" },
    });
    const total = shares.reduce((sum, { value }) => sum + value, 0);
    const largest = Math.max(...shares.map(({ value }) => value));
    const isTiny = total / full < TINY.bar;
    for (const { part, value } of shares) {
      const isLeftOut = isTiny || value / full < TINY.color;
      if (value === 0 || (isLeftOut && value < largest)) {
        continue;
      }
      const share = ((isTiny ? total : value) / full) * 100;
      barEl.createSpan({
        cls: `is-${part}`,
        attr: { style: `--atproto-share: ${share}%` },
      });
    }
  }

  /**
   * Draw buttons of which one is chosen.
   *
   * @template T The values to choose from.
   *
   * @param parentEl The element to add to.
   * @param label What the buttons choose, for a screen reader.
   * @param choices The buttons.
   * @param chosen The value of the button that is pressed.
   * @param choose The function to call with another value.
   */
  private paintChoice<T extends string>(
    parentEl: HTMLElement,
    label: string,
    choices: { value: T; name: string }[],
    chosen: T,
    choose: (value: T) => void,
  ): void {
    const id = `atproto-storage-${label.toLowerCase()}`;
    const groupEl = parentEl.createDiv({
      cls: "atproto-storage-choice",
      // Obsidian would show an `aria-label` as a tooltip on the whole group.
      attr: { role: "group", "aria-labelledby": id },
    });
    groupEl.createSpan({ text: label, attr: { id, hidden: true } });
    for (const { value, name } of choices) {
      addButton(groupEl, {
        text: name,
        key: `choice ${value}`,
        onClick: () => choose(value),
      }).setAttribute("aria-pressed", String(value === chosen));
    }
  }

  /**
   * Draw the folders that lead to the list, and the order of the list.
   *
   * @param panelEl The element to add to.
   */
  private paintTrail(panelEl: HTMLElement): void {
    const navEl = panelEl.createEl("nav", { cls: "atproto-storage-trail" });
    this.trail.forEach((node, index) => {
      if (index > 0) {
        navEl.createSpan({ cls: "atproto-storage-slash", text: "/" });
      }
      const isEvery = index === 0 && this.view === "largest";
      const button = addButton(navEl, {
        text: isEvery ? "Every folder" : nameOf(node),
        key: `trail ${index}`,
        onClick: () => this.goTo(index),
      });
      if (index === this.trail.length - 1) {
        button.setAttribute("aria-current", "page");
        button.id = HERE;
      }
    });
    if (this.here().kind === "file" || this.isFlat()) {
      return;
    }
    const sortButton = addButton(navEl, {
      text: this.isByName ? "by name" : "by size",
      key: "sort",
      label: this.isByName ? "Sort by size" : "Sort by name",
      onClick: () => this.sort(),
    });
    sortButton.addClass("atproto-storage-sort");
    setIcon(
      sortButton.createSpan({ attr: { "aria-hidden": "true" } }),
      "arrow-down-wide-narrow",
    );
  }

  /**
   * Draw the list.
   *
   * @param panelEl The element to add to.
   * @param report What the page shows.
   */
  private paintList(panelEl: HTMLElement, report: StorageReport): void {
    this.rows = this.listRows(report);
    if (
      !this.rows.slice(0, this.limit).some(({ key }) => key === this.selected)
    ) {
      const first = this.rows.find(({ key }) => key !== UP) ?? this.rows[0];
      this.selected = first?.key ?? "";
    }
    if (this.here().kind === "duplicates") {
      panelEl.createEl("p", {
        cls: "atproto-storage-note",
        text: "Two devices sent these files at the same time. The sync kept one of the two, and removed these.",
      });
    }
    const listEl = panelEl.createDiv({
      cls: "atproto-storage-list",
      attr: {
        role: "listbox",
        tabindex: "0",
        "aria-labelledby": HERE,
        "data-atproto-key": "list",
      },
    });
    this.listEl = listEl;
    const largest = this.rows.reduce(
      (most, { value }) => Math.max(most, value),
      0,
    );
    this.rows.slice(0, this.limit).forEach((row, index) => {
      this.paintRow(listEl, row, index, largest);
    });
    if (!this.rows.some(({ key }) => key !== UP)) {
      listEl.createEl("p", {
        cls: "atproto-storage-note",
        text: "Nothing to show here.",
      });
    }
    if (this.rows.length > this.limit) {
      addButton(panelEl, {
        text: "Show more",
        key: "more",
        onClick: () => this.showMore(),
      }).addClass("atproto-storage-more");
    }
  }

  /**
   * Draw a line of the list.
   *
   * @param listEl The element of the list.
   * @param row The line.
   * @param index Its position.
   * @param largest The bytes of a full bar.
   */
  private paintRow(
    listEl: HTMLElement,
    row: Row,
    index: number,
    largest: number,
  ): void {
    const rowEl = listEl.createDiv({
      cls: "atproto-storage-row",
      attr: { role: "option", id: `atproto-storage-row-${index}` },
    });
    rowEl.toggleClass("is-folder", row.isFolder);
    rowEl.addEventListener("click", () => {
      this.select(row.key);
      row.open();
    });
    if (row.key === UP) {
      rowEl.addClass("is-up");
      rowEl.createSpan({ cls: "atproto-storage-name", text: `/${UP}` });
      return;
    }
    rowEl.createSpan({
      cls: "atproto-storage-size",
      text: formatSize(row.value),
    });
    const shares = PARTS.filter(
      ({ part }) => this.measure === "all" || this.measure === part,
    ).map(({ part }) => ({ part, value: row.size[part] }));
    this.paintBar(rowEl, shares, largest);
    const nameEl = rowEl.createSpan({ cls: "atproto-storage-name" });
    nameEl.createSpan({ text: row.isFolder ? `/${row.name}` : row.name });
    if (row.place !== "") {
      nameEl.createSpan({ cls: "atproto-storage-place", text: row.place });
    }
    rowEl.createSpan({ cls: "atproto-storage-info", text: row.info });
    rowEl.title = [
      row.path || `${row.name} \u00B7 ${row.info}`,
      ...PARTS.filter(({ part }) => row.size[part] > 0).map(
        ({ part, name }) => `${name}: ${formatSize(row.size[part])}`,
      ),
    ].join("\n");
  }

  /**
   * Draw what the whole list takes.
   *
   * @param panelEl The element to add to.
   */
  private paintFoot(panelEl: HTMLElement): void {
    const here = this.here();
    const footEl = panelEl.createDiv({ cls: "atproto-storage-foot" });
    const facts: [name: string, value: string][] = [
      ["Total", formatSize(totalOf(here.size))],
      ["Old versions", formatSize(here.size.old)],
      here.kind === "file"
        ? ["Versions", here.versions.toLocaleString("en")]
        : ["Files", countFiles(here).toLocaleString("en")],
    ];
    for (const [name, value] of facts) {
      const factEl = footEl.createSpan({ text: `${name} ` });
      factEl.createEl("strong", { text: value });
    }
  }

  /**
   * Draw the help about the keyboard.
   */
  private paintKeys(): void {
    const helpEl = this.containerEl.createDiv({ cls: "atproto-storage-keys" });
    for (const { keys, action } of KEYS) {
      const itemEl = helpEl.createSpan();
      for (const key of keys) {
        itemEl.createEl("kbd", { text: key });
      }
      itemEl.createSpan({ text: action });
    }
  }

  // --- Moving ----------------------------------------------------------------

  /**
   * Show what a folder contains, or the versions of a file.
   *
   * @param node The entry of the tree.
   */
  private enter(node: StorageNode): void {
    this.trail.push(node);
    this.selected = "";
    this.limit = PAGE;
    this.paint(true);
    if (Platform.isPhone) {
      // The way back is above the first line.
      this.listEl?.parentElement?.scrollIntoView();
    }
  }

  /**
   * Go back to a folder, on the line of what was open.
   *
   * @param index The position of the folder in the trail.
   */
  private goTo(index: number): void {
    const left = this.trail[index + 1];
    if (index < 0 || !left) {
      return;
    }
    this.trail = this.trail.slice(0, index + 1);
    this.selected = left.key;
    this.limit = PAGE;
    const at = this.listRows(this.report!).findIndex(
      ({ key }) => key === left.key,
    );
    while (at >= this.limit) {
      this.limit += PAGE;
    }
    this.paint(true);
    this.select(this.selected, true);
  }

  /**
   * Change the way to go through the files.
   *
   * @param view The new way.
   */
  private show(view: View): void {
    this.view = view;
    this.trail = this.trail.slice(0, 1);
    this.selected = "";
    this.limit = PAGE;
    this.paint(true);
  }

  /**
   * Change the order of the folders.
   */
  private sort(): void {
    if (this.here().kind !== "file" && !this.isFlat()) {
      this.isByName = !this.isByName;
      this.paint(true);
    }
  }

  /**
   * Draw the next lines of the list.
   */
  private showMore(): void {
    this.limit += PAGE;
    this.paint();
  }

  /**
   * Give a line to the keyboard.
   *
   * @param key The key of the line.
   * @param isShown Whether to scroll to the line.
   */
  private select(key: string, isShown = false): void {
    const { listEl } = this;
    this.selected = key;
    const at = this.rows.findIndex((row) => row.key === key);
    Array.from(listEl?.children ?? []).forEach((rowEl, index) => {
      const isSelected = index === at;
      rowEl.toggleClass("is-selected", isSelected);
      rowEl.setAttribute("aria-selected", String(isSelected));
      if (isSelected) {
        listEl!.setAttribute("aria-activedescendant", rowEl.id);
        if (isShown) {
          rowEl.scrollIntoView({ block: "nearest" });
        }
      }
    });
  }

  /**
   * Move the selection.
   *
   * @param by The number of lines, negative to go up.
   */
  private move(by: number): void {
    const at = this.rows.findIndex(({ key }) => key === this.selected) + by;
    const row = this.rows[at];
    if (!row) {
      return;
    }
    if (at >= this.limit) {
      this.showMore();
    }
    this.select(row.key, true);
  }

  /**
   * Do what a key asks for.
   *
   * @param event The key.
   */
  private press(event: KeyboardEvent): void {
    const { key, target } = event;
    const isOnButton = (target as HTMLElement).tagName === "BUTTON";
    if (
      !this.listEl ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      (key === "Enter" && isOnButton)
    ) {
      return;
    }
    const open = () =>
      this.rows.find((row) => row.key === this.selected)?.open();
    const back = () => this.goTo(this.trail.length - 2);
    const actions: Record<string, () => void> = {
      ArrowDown: () => this.move(1),
      ArrowUp: () => this.move(-1),
      ArrowRight: open,
      Enter: open,
      ArrowLeft: back,
      a: () => {
        const at = MEASURES.findIndex(({ value }) => value === this.measure);
        this.measure = MEASURES[(at + 1) % MEASURES.length]!.value;
        this.paint(true);
      },
      s: () => this.sort(),
      l: () => this.show(this.view === "folders" ? "largest" : "folders"),
    };
    const action = actions[key];
    if (action) {
      event.preventDefault();
      event.stopPropagation();
      if (isOnButton) {
        // The next Enter is for the line, and not for this button again.
        this.listEl.focus({ preventScroll: true });
      }
      action();
    }
  }
}
