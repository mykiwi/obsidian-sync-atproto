import { ItemView, type WorkspaceLeaf } from "obsidian";
import type { VersionInfo } from "../../core/contracts.js";
import { addButton, formatTime, openOnce, plural, redraw } from "./common.js";
import { historyUnavailable, paintVersion } from "./history-parts.js";
import type { AppModel } from "../../core/app/model.js";
import { VersionModal } from "./version.js";

/**
 * The type of the view, for the workspace.
 */
export const VAULT_HISTORY_VIEW = "atproto-vault-history";

/**
 * The commits added to the list at once.
 */
const PAGE = 50;

/**
 * The files shown for a commit before the user asks for the others.
 */
const FILES = 10;

/**
 * A commit of the history of the vault.
 */
type Commit = ReturnType<AppModel["vaultHistory"]>[number];

/**
 * The view with the commits of the vault.
 */
export class VaultHistoryView extends ItemView {
  /**
   * The number of commits that the user asked for.
   */
  private limit = PAGE;

  /**
   * The commits on the screen, to leave it alone when nothing changed.
   */
  private shown: string | null = null;

  /**
   * The commits whose files are all shown.
   */
  private readonly unfolded = new Set<string>();

  /**
   * Create a new vault history view instance.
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
    return VAULT_HISTORY_VIEW;
  }

  /**
   * Get the title of the tab.
   *
   * @returns The title.
   */
  getDisplayText(): string {
    return "Vault history";
  }

  /**
   * Get the icon of the tab.
   *
   * @returns The name of the icon.
   */
  getIcon(): string {
    return "history";
  }

  /**
   * Show the last commits, and the new ones until the view closes.
   */
  async onOpen(): Promise<void> {
    this.contentEl.addClass("atproto-history");
    this.register(this.model.subscribe(() => this.refresh()));
    this.refresh();
  }

  /**
   * Build the list again when it has other commits.
   */
  private refresh(): void {
    const reason = historyUnavailable(this.model);
    // One more than the page tells if there is another page.
    const commits =
      reason === null ? this.model.vaultHistory(this.limit + 1) : [];
    const next = [reason, ...commits.map(({ commit }) => commit)].join(" ");
    if (next === this.shown) {
      return;
    }
    this.shown = next;
    redraw(this.contentEl, () => {
      if (commits.length === 0) {
        this.contentEl.createEl("p", {
          text: reason ?? "Nothing was synchronized yet.",
        });
        return;
      }
      const listEl = this.contentEl.createEl("ul", {
        cls: "atproto-history-list",
      });
      this.paintPage(listEl, commits, this.limit);
    });
  }

  /**
   * Add commits at the end of the list, and a button for the next page.
   *
   * @param listEl The list to add to.
   * @param commits The commits, with one more when there is another page.
   * @param size The number of commits to show.
   */
  private paintPage(
    listEl: HTMLElement,
    commits: Commit[],
    size: number,
  ): void {
    const page = commits.slice(0, size);
    for (const commit of page) {
      this.paintCommit(listEl.createEl("li"), commit);
    }
    if (commits.length <= size) {
      return;
    }
    const button = addButton(this.contentEl, {
      text: "Show more",
      key: "more",
      onClick: () => {
        button.remove();
        const first = listEl.childElementCount;
        const more = this.model.vaultHistory(
          PAGE + 1,
          page[page.length - 1]!.commit,
        );
        this.limit += PAGE;
        this.shown = null;
        this.paintPage(listEl, more, PAGE);
        // The button is gone: the keyboard goes on from the new commits.
        listEl.children[first]?.querySelector("button")?.focus();
      },
    });
  }

  /**
   * Show a commit and the files that it touched.
   *
   * @param itemEl The element to fill.
   * @param commit The commit to show.
   */
  private paintCommit(itemEl: HTMLElement, commit: Commit): void {
    const { versions } = commit;
    itemEl.addClass("atproto-history-commit");
    itemEl.createDiv({
      cls: "atproto-history-title",
      text: formatTime(commit.at),
    });
    itemEl.createDiv({
      cls: "atproto-history-details",
      text: `${commit.device} \u00B7 ${plural(versions.length, "file")}`,
    });
    const listEl = itemEl.createEl("ul", { cls: "atproto-history-list" });
    const all = this.unfolded.has(commit.commit);
    for (const version of all ? versions : versions.slice(0, FILES)) {
      this.paintVersion(listEl.createEl("li"), version);
    }
    if (all || versions.length <= FILES) {
      return;
    }
    const button = addButton(itemEl, {
      text: `Show ${plural(versions.length - FILES, "more file")}`,
      key: `files ${commit.commit}`,
      onClick: () => {
        this.unfolded.add(commit.commit);
        button.remove();
        for (const version of versions.slice(FILES)) {
          this.paintVersion(listEl.createEl("li"), version);
        }
        listEl.children[FILES]?.querySelector("button")?.focus();
      },
    });
    button.addClass("atproto-history-toggle");
  }

  /**
   * Show a file of a commit, as a button that opens the version.
   *
   * @param itemEl The element to fill.
   * @param version The version of the file.
   */
  private paintVersion(itemEl: HTMLElement, version: VersionInfo): void {
    paintVersion(itemEl, version, version.path, [], () =>
      openOnce("version", new VersionModal(this.app, this.model, version)),
    );
  }
}
