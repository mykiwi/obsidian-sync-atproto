import { ItemView, type WorkspaceLeaf } from "obsidian";
import type { VersionInfo } from "../../core/contracts.js";
import { addButton, formatTime, openOnce, plural, redraw } from "./common.js";
import { historyUnavailable, paintVersion } from "./history-parts.js";
import type { AppModel } from "../../core/app/model.js";
import { VersionModal } from "./version.js";

/**
 * The type of the view, for the workspace.
 */
export const FILE_HISTORY_VIEW = "atproto-file-history";

/**
 * The largest time between two versions of the same writing session.
 */
const SESSION_GAP = 10 * 60 * 1000;

/**
 * The entries added to the list at once.
 */
const PAGE = 100;

/**
 * Put together the versions of a same writing session.
 *
 * Only plain modifications are grouped, so a rename, a merge or a restoration
 * is never hidden.
 *
 * @param versions The versions, the most recent first.
 * @returns The groups, with the most recent version first in each one.
 */
function groupVersions(versions: VersionInfo[]): VersionInfo[][] {
  const groups: VersionInfo[][] = [];
  for (const version of versions) {
    const group = groups[groups.length - 1];
    const next = group?.[group.length - 1];
    if (
      group &&
      next &&
      next.kind === "modified" &&
      version.kind === "modified" &&
      next.oldPath === undefined &&
      version.oldPath === undefined &&
      next.device === version.device &&
      next.at - version.at <= SESSION_GAP
    ) {
      group.push(version);
    } else {
      groups.push([version]);
    }
  }
  return groups;
}

/**
 * The side view with the versions of the active file.
 */
export class FileHistoryView extends ItemView {
  /**
   * The path of the file on the screen, or `null` before any file is open.
   */
  private path: string | null = null;

  /**
   * The path before a renaming that the history does not know yet.
   */
  private formerPath: string | null = null;

  /**
   * What the list was built from, to leave the screen alone when nothing
   * changed.
   */
  private shown = "";

  /**
   * The number of groups on the screen.
   */
  private limit = PAGE;

  /**
   * The unfolded groups, by the commit of their oldest version, which stays
   * the same when a new version joins the group.
   */
  private readonly unfolded = new Set<string>();

  /**
   * Create a new file history view instance.
   *
   * @param leaf The place of the view.
   * @param model The model of the plugin.
   */
  constructor(
    leaf: WorkspaceLeaf,
    private readonly model: AppModel,
  ) {
    super(leaf);
  }

  /**
   * Name this kind of view for the workspace.
   *
   * @returns The type given to `registerView`.
   */
  getViewType(): string {
    return FILE_HISTORY_VIEW;
  }

  /**
   * Get the title of the tab.
   *
   * @returns The title.
   */
  getDisplayText(): string {
    return "File history";
  }

  /**
   * Get the icon of the tab.
   *
   * @returns The name of the icon.
   */
  getIcon(): string {
    return "file-clock";
  }

  /**
   * Show the active file, and follow it until the view closes.
   */
  async onOpen(): Promise<void> {
    const { vault, workspace } = this.app;
    this.contentEl.addClass("atproto-history");
    this.registerEvent(
      workspace.on("file-open", (file) => {
        // Nothing replaces the file when the user goes to a tab without one.
        if (file) {
          this.showFile(file.path);
        }
      }),
    );
    this.registerEvent(
      vault.on("rename", (file, oldPath) => {
        const { path } = this;
        // A folder that moves takes its files along.
        if (path === oldPath || path?.startsWith(`${oldPath}/`)) {
          this.path = file.path + path.slice(oldPath.length);
          this.formerPath ??= path;
          this.refresh();
        }
      }),
    );
    this.register(this.model.subscribe(() => this.refresh()));
    this.path ??= workspace.getActiveFile()?.path ?? null;
    this.refresh();
  }

  /**
   * Show the history of a file, until another one becomes active.
   *
   * @param path The path of the file in the vault.
   */
  showFile(path: string): void {
    if (path !== this.path) {
      this.path = path;
      this.formerPath = null;
      this.limit = PAGE;
      this.unfolded.clear();
    }
    this.refresh();
  }

  /**
   * Build the list again when something in it changed.
   */
  private refresh(): void {
    const { path } = this;
    const reason =
      historyUnavailable(this.model) ??
      (path === null ? "Open a file to see its history." : null);
    const versions = reason === null ? this.versions() : [];
    const next = JSON.stringify([path, reason, versions]);
    if (next === this.shown) {
      return;
    }
    this.shown = next;
    this.paint(reason, versions);
  }

  /**
   * Read the versions of the file on the screen.
   *
   * @returns The versions, the most recent first.
   */
  private versions(): VersionInfo[] {
    const versions = this.model.fileHistory(this.path!);
    if (versions.length > 0 || this.formerPath === null) {
      this.formerPath = null;
      return versions;
    }
    // Until the next cycle, the history has the file at its former path.
    return this.model.fileHistory(this.formerPath);
  }

  /**
   * Build the view.
   *
   * @param reason Why there is no list, or `null`.
   * @param versions The versions to list.
   */
  private paint(reason: string | null, versions: VersionInfo[]): void {
    redraw(this.contentEl, () => {
      if (reason !== null) {
        this.contentEl.createEl("p", { text: reason });
        return;
      }
      this.contentEl.createDiv({
        cls: "atproto-history-path",
        text: this.path!,
      });
      if (versions.length === 0) {
        this.contentEl.createEl("p", {
          text: "No version yet: this file was never synchronized.",
        });
        return;
      }
      const groups = groupVersions(versions);
      const listEl = this.contentEl.createEl("ul", {
        cls: "atproto-history-list",
      });
      for (const group of groups.slice(0, this.limit)) {
        this.paintGroup(listEl, group);
      }
      if (groups.length > this.limit) {
        addButton(this.contentEl, {
          text: "Show more",
          key: "more",
          onClick: () => {
            this.limit += PAGE;
            this.paint(reason, versions);
          },
        });
      }
    });
  }

  /**
   * Show a group: its last version, and a button for the others.
   *
   * @param listEl The list to add to.
   * @param group The versions, the most recent first.
   */
  private paintGroup(listEl: HTMLElement, group: VersionInfo[]): void {
    const [head, ...others] = group;
    const itemEl = listEl.createEl("li");
    this.paintVersion(itemEl, head!);
    if (others.length === 0) {
      return;
    }
    const key = others[others.length - 1]!.commit;
    const toggle = addButton(itemEl, {
      text: "",
      key: `group ${key}`,
      onClick: () => {
        if (!this.unfolded.delete(key)) {
          this.unfolded.add(key);
        }
        update();
      },
    });
    toggle.addClass("atproto-history-toggle");
    const othersEl = itemEl.createEl("ul", { cls: "atproto-history-list" });
    const update = (): void => {
      const open = this.unfolded.has(key);
      toggle.setAttribute("aria-expanded", String(open));
      toggle.setText(
        `${open ? "Hide" : "Show"} ${plural(others.length, "earlier version")}`,
      );
      othersEl.empty();
      if (open) {
        for (const version of others) {
          this.paintVersion(othersEl.createEl("li"), version);
        }
      }
    };
    update();
  }

  /**
   * Show a version, as a button that opens it.
   *
   * @param parentEl The element to add to.
   * @param version The version to show.
   */
  private paintVersion(parentEl: HTMLElement, version: VersionInfo): void {
    paintVersion(
      parentEl,
      version,
      formatTime(version.at),
      [version.device],
      () =>
        openOnce("version", new VersionModal(this.app, this.model, version)),
    );
  }
}
