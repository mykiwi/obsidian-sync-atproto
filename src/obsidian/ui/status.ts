import { Notice, Platform, setIcon, type App, type Plugin } from "obsidian";
import type {
  HeldDeletion,
  Problem,
  ProblemCode,
  StopReason,
} from "../../core/contracts.js";
import {
  ConfirmModal,
  MEGABYTE,
  TaskModal,
  addButton,
  addButtonRow,
  addList,
  addTechnicalDetail,
  announce,
  describeError,
  describeProgressInDetail,
  describeProgressShortly,
  formatSize,
  formatTime,
  openOnce,
  plural,
  redraw,
} from "./common.js";
import {
  openDisconnect,
  openRepair,
  openResync,
  openSignIn,
  openUnlock,
} from "./keys.js";
import type {
  Activity,
  AppModel,
  Outcome,
  Status,
} from "../../core/app/model.js";
import { LARGEST_FILE } from "../../core/app/settings.js";
import { openSetup } from "./setup.js";

/**
 * Something the user can do about a state.
 */
export type StatusAction =
  | "set-up"
  | "sign-in"
  | "unlock"
  | "repair"
  | "resync"
  | "disconnect"
  | "review-deletions"
  | "show-conflicts"
  | "show-problems";

/**
 * One line of the state.
 */
export interface StatusRow {
  /**
   * The text to show, in sentence case.
   */
  text: string;

  /**
   * The identifier of the Lucide drawing.
   */
  icon: string;

  /**
   * The explanation, when the text is not enough.
   */
  detail?: string;

  /**
   * The way out, when there is one.
   */
  action?: StatusAction;
}

/**
 * The labels of the buttons.
 */
const ACTION_TEXTS: Record<Exclude<StatusAction, "show-problems">, string> = {
  "set-up": "Set up sync",
  "sign-in": "Sign in",
  unlock: "Unlock",
  repair: "Repair",
  resync: "Resync from scratch",
  disconnect: "Disconnect this device",
  "review-deletions": "Review",
  "show-conflicts": "Show conflicts",
};

/**
 * What to say and to propose for each reason to stop.
 */
const STOPS: Record<
  StopReason,
  {
    reason: string;
    detail: string;
    action: StatusAction;
  }
> = {
  "vault-missing": {
    reason: "the vault is no longer on the server",
    detail:
      "Your notes are still on this device. Disconnect it, then create a new vault from them.",
    action: "disconnect",
  },
  "history-lost": {
    reason: "the server lost a part of the history",
    detail:
      "Your notes are still on this device. A resync compares them with what the server still has, and keeps your version of each file.",
    action: "resync",
  },
  "other-key": {
    reason: "the vault on the server has another key",
    detail:
      "Someone replaced the vault on the server. To join the new one, disconnect this device, then set up sync again with its passphrase or recovery key.",
    action: "disconnect",
  },
  "account-unavailable": {
    reason: "the account is suspended or deactivated",
    detail:
      "Ask your server about the account, then sync again. Disconnect this device only if the account does not come back.",
    action: "disconnect",
  },
  "app-refused": {
    reason: "the server does not accept this plugin",
    detail:
      "Ask your server about it, then sync again. Disconnect this device only to use another account.",
    action: "disconnect",
  },
};

/**
 * The problems whose detail is the size of the file.
 */
type SizeProblem = "too-large" | "too-large-for-server";

/**
 * The reasons for which a file is not synchronized, in words.
 */
const PROBLEM_TEXTS: Record<Exclude<ProblemCode, SizeProblem>, string> = {
  excluded: "Excluded by your settings.",
  hidden: "Hidden files and the Obsidian folder are not synchronized.",
  "path-invalid":
    "This path cannot be used on every device. Rename the file or its folder.",
  "name-impossible":
    "This name is impossible on this device. Rename the file on another one.",
  "case-clash":
    "Another file or folder has this name, or the same one with other capital letters. Rename one of them.",
  "not-downloaded":
    "Your cloud storage did not download this file. Open it in the Files app.",
  "read-failed": "This file could not be read.",
  "write-failed": "This file could not be written.",
  "write-interrupted":
    "Obsidian closed while it was writing this file. It may be too large for this device.",
  "move-interrupted":
    "Obsidian closed while it was moving a file, and left this copy, which is not synchronized. Check that the vault has the file, then delete this one.",
  "content-missing": "The server does not have the content of this file.",
  "content-altered":
    "The content that the server gave is not the one that was sent.",
  "history-incomplete":
    "A part of the history of this file is missing on the server.",
  "change-invalid": "A change of this file cannot be used.",
  "commit-unreadable":
    "This entry of the history cannot be read. An update of the plugin may help.",
  "server-refused": "The server refused this file.",
};

/**
 * The problems that a new attempt may solve.
 */
const RETRIABLE: ReadonlySet<ProblemCode> = new Set<ProblemCode>([
  "read-failed",
  "write-failed",
  "write-interrupted",
  "content-missing",
  "content-altered",
  "server-refused",
]);

/**
 * The problems of a file whose content or change is lost for good, and that
 * only a deletion may end.
 */
const REMOVABLE: ReadonlySet<ProblemCode> = new Set<ProblemCode>([
  "content-missing",
  "change-invalid",
]);

/**
 * The number of deleted files that a list shows without a touch.
 */
const SHORT_LIST = 5;

/**
 * The activities during which a synchronization can start.
 */
const SYNCABLE: ReadonlySet<Activity["kind"]> = new Set<Activity["kind"]>([
  "synced",
  "offline",
  "waiting",
  "stopped",
  "failed",
  "keyring-damaged",
]);

/**
 * The activities that leave their place to what waits for the user.
 */
const QUIET: ReadonlySet<Activity["kind"]> = new Set<Activity["kind"]>([
  "starting",
  "synced",
  "offline",
  "waiting",
]);

/**
 * Describe what the plugin is doing.
 *
 * @param activity The activity given by the model.
 * @returns The line to show.
 */
function describeActivity(activity: Activity): StatusRow {
  switch (activity.kind) {
    case "not-set-up":
      return {
        text: "Sync is not set up",
        icon: "refresh-cw-off",
        action: "set-up",
      };
    case "starting":
      return { text: "Starting", icon: "refresh-cw" };
    case "synced":
      if (activity.at === null) {
        return { text: "Not synced yet", icon: "clock" };
      }
      return activity.pending
        ? {
            text: "Changes to send",
            icon: "clock",
            detail: `Automatic sync is off, so they wait until you sync now. The last sync ended at ${formatTime(activity.at)}.`,
          }
        : {
            text: `Synced at ${formatTime(activity.at)}`,
            icon: "circle-check",
          };
    case "syncing":
      return {
        text: describeProgressShortly(activity.progress),
        icon: "refresh-cw",
        detail: describeProgressInDetail(activity.progress),
      };
    case "offline":
      return {
        text: "Offline",
        icon: "wifi-off",
        detail: "Sync goes on by itself when the server answers again.",
      };
    case "waiting":
      return {
        text: `Waiting for the server until ${formatTime(activity.until)}`,
        icon: "clock",
        detail:
          "The server limits the number of requests. Sync goes on by itself.",
      };
    case "signed-out":
      return {
        text: "Sign in again",
        icon: "log-in",
        detail: "Your server asks for it before sync can go on.",
        action: "sign-in",
      };
    case "locked":
      return {
        text: "Locked",
        icon: "lock",
        detail: "The key of your vault is not on this device.",
        action: "unlock",
      };
    case "update-needed":
      return {
        text: "Update the plugin to continue",
        icon: "circle-alert",
        detail: "Another device uses a newer version of the plugin.",
      };
    case "stopped": {
      const { reason, detail, action } = STOPS[activity.reason];
      return {
        text: `Sync stopped: ${reason}`,
        icon: "circle-alert",
        detail,
        action,
      };
    }
    case "failed":
      return {
        text: "Sync failed",
        icon: "circle-alert",
        detail: `${activity.detail} Sync again to retry. If it fails again, copy the debug info from the settings of the plugin and report it.`,
      };
    case "keyring-damaged":
      return {
        text: "Vault damaged on the server",
        icon: "circle-alert",
        detail:
          "A new device cannot open it until it is repaired. This device has a good copy.",
        action: "repair",
      };
  }
}

/**
 * Describe why a file is not synchronized.
 *
 * @param problem The problem given by the model.
 * @param limit The maximum file size of this device, in bytes.
 * @returns The sentence, and the technical detail when it says more.
 */
function describeProblem(
  { code, detail }: Problem,
  limit: number,
): { text: string; detail: string } {
  if (code !== "too-large" && code !== "too-large-for-server") {
    return { text: PROBLEM_TEXTS[code], detail };
  }
  const bytes = Number(detail);
  const size = formatSize(bytes, 1);
  // Once rounded, a size may read like the limit that it exceeds.
  const over = (most: number): string =>
    size === formatSize(most, 1) ? `A little over ${size}` : size;
  let text = `${over(limit)}, larger than the maximum size of your settings.`;
  if (code === "too-large-for-server") {
    text = `${size}, too large for your server.`;
  } else if (bytes > LARGEST_FILE) {
    text = `${over(LARGEST_FILE)}. The plugin cannot synchronize a file over ${formatSize(LARGEST_FILE)}.`;
  } else if (bytes <= limit) {
    // The limit was raised since the last cycle.
    text = `${size}. Waiting to be synchronized.`;
  }
  return { text, detail: "" };
}

/**
 * Describe the whole state, one line for each thing to know.
 *
 * @param status The state given by the model.
 * @returns The activity first, then what waits for the user.
 */
export function describeStatus(status: Status): StatusRow[] {
  const rows = [describeActivity(status.activity)];
  if (status.signInNeeded && status.activity.kind !== "signed-out") {
    rows.push(describeActivity({ kind: "signed-out" }));
  }
  if (status.deletions > 0) {
    rows.push({
      text: `Waiting for your decision: ${plural(status.deletions, "deletion")}`,
      icon: "trash-2",
      action: "review-deletions",
    });
  }
  if (status.conflicts > 0) {
    rows.push({
      text: plural(status.conflicts, "conflict"),
      icon: "git-compare",
      action: "show-conflicts",
    });
  }
  if (status.problems > 0) {
    rows.push({
      text: plural(status.problems, "problem"),
      icon: "file-warning",
      action: "show-problems",
    });
  }
  if (status.requests > 0) {
    rows.push({
      text: `${plural(status.requests, "request")} saved for the next sync`,
      icon: "clock",
    });
  }
  return rows;
}

/**
 * Choose the line to show where there is room for only one.
 *
 * @param status The state given by the model.
 * @returns What waits for the user, or else the activity. A running cycle is
 *   always shown, with what waits after it.
 */
export function mainRow(status: Status): StatusRow {
  const [activity, ...others] = describeStatus(status);
  const waiting = others.find((row) => row.action !== undefined);
  if (status.activity.kind === "syncing" && waiting) {
    return { ...activity!, text: `${activity!.text} · ${waiting.text}` };
  }
  return (QUIET.has(status.activity.kind) && waiting) || activity!;
}

/**
 * The window that shows the state and everything to do about it.
 */
class StatusModal extends TaskModal {
  /**
   * Indicates if a cycle that was asked for here did not end yet.
   */
  private isSyncing = false;

  /**
   * Bring the window up to date.
   */
  private refresh: () => void = () => {};

  /**
   * Create a new status window instance.
   *
   * @param app The Obsidian application.
   * @param model The state and the actions of the plugin.
   * @param showConflicts The function that opens the screen of conflicts.
   */
  constructor(
    app: App,
    model: AppModel,
    private readonly showConflicts: () => void,
  ) {
    super(app, model);
  }

  /**
   * Show the state, and follow it.
   */
  protected draw(): void {
    this.setTitle("Sync status");
    const rowsEl = this.bodyEl.createDiv();
    const footer = addButtonRow(this.bodyEl);
    const sync = addButton(footer, {
      text: "Sync now",
      cta: true,
      onClick: () => this.sync(),
    });
    const problemsEl = this.bodyEl.createDiv();
    let shownRows = "";
    let shownProblems = "";
    const update = () => {
      const status = this.model.status();
      // Only what changed is drawn again: the state changes many times in a
      // second, and would take the button from under a finger.
      const rows = describeStatus(status);
      const [activity, ...others] = rows;
      const structure = JSON.stringify([
        activity!.icon,
        activity!.detail === undefined,
        activity!.action,
        others,
      ]);
      if (structure !== shownRows) {
        shownRows = structure;
        redraw(rowsEl, () => {
          for (const row of rows) {
            this.addRow(rowsEl, row);
          }
        });
      }
      rowsEl.querySelector(".atproto-status-text")!.textContent =
        activity!.text;
      if (activity!.detail !== undefined) {
        // The activity is the first line, so this is its explanation.
        rowsEl.querySelector(".setting-item-description")!.textContent =
          activity!.detail;
      }
      if (!this.isBusy()) {
        sync.disabled = this.isSyncing || !SYNCABLE.has(status.activity.kind);
      }
      const problems = this.model.problems();
      const { maxSize } = this.model.settings();
      const content = JSON.stringify([
        maxSize,
        problems.map(({ subject, path, code, detail }) => [
          subject,
          path,
          code,
          detail,
        ]),
      ]);
      // An action ends with a refresh. Until then, new buttons would do nothing.
      if (content !== shownProblems && !this.isBusy()) {
        shownProblems = content;
        redraw(problemsEl, () =>
          this.addProblems(problemsEl, problems, maxSize),
        );
      }
    };
    update();
    this.follow(update);
    this.refresh = update;
  }

  /**
   * Synchronize, without holding the window: a cycle can take hours.
   */
  private async sync(): Promise<void> {
    this.isSyncing = true;
    this.showError("");
    this.refresh();
    let message = "";
    try {
      await this.model.syncNow();
    } catch (error) {
      message = describeError(error);
    }
    this.isSyncing = false;
    if (!this.isClosed) {
      this.showError(message);
      this.refresh();
    } else if (message !== "") {
      new Notice(message);
    }
  }

  /**
   * Run an action, then show the state that changed meanwhile.
   *
   * @param args The text and the action.
   * @returns Whether the action ended without error.
   */
  async run(...args: Parameters<TaskModal["run"]>): Promise<boolean> {
    const isDone = await super.run(...args);
    if (!this.isClosed) {
      this.refresh();
    }
    return isDone;
  }

  /**
   * Add a line of the state.
   *
   * @param el The element that receives it.
   * @param row The line to show.
   */
  private addRow(el: HTMLElement, row: StatusRow): void {
    const line = el.createDiv({ cls: "atproto-status" });
    const icon = line.createSpan({
      cls: "atproto-status-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(icon, row.icon);
    icon.classList.toggle("atproto-spin", row.icon === "refresh-cw");
    const text = line.createDiv({ cls: "atproto-row-text" });
    text.createDiv({ cls: "atproto-status-text", text: row.text });
    if (row.detail !== undefined) {
      text.createDiv({ cls: "setting-item-description", text: row.detail });
    }
    const { action } = row;
    // The list of problems is already in this window.
    if (action !== undefined && action !== "show-problems") {
      addButton(line, {
        text: ACTION_TEXTS[action],
        key: action,
        onClick: () => this.act(action),
      });
    }
  }

  /**
   * Open the screen of an action.
   *
   * @param action What the user chose.
   */
  private act(action: Exclude<StatusAction, "show-problems">): void {
    const { app, model } = this;
    this.close();
    ({
      "set-up": () => openSetup(app, model),
      "sign-in": () => openSignIn(app, model),
      unlock: () => openUnlock(app, model),
      repair: () => openRepair(app, model),
      resync: () => openResync(app, model),
      disconnect: () => openDisconnect(app, model),
      "review-deletions": () => openDeletions(app, model),
      "show-conflicts": this.showConflicts,
    })[action]();
  }

  /**
   * Add the problems, file by file.
   *
   * @param el The element that receives them.
   * @param problems The problems of the last cycle.
   * @param limit The maximum file size of this device, in bytes.
   */
  private addProblems(
    el: HTMLElement,
    problems: Problem[],
    limit: number,
  ): void {
    if (problems.length === 0) {
      return;
    }
    el.createEl("h3", { text: "Problems", attr: { tabindex: -1 } });
    this.addLimit(el, problems, limit);
    addList(el, problems, (row, problem) => {
      const isEntry = problem.code === "commit-unreadable";
      const name = isEntry
        ? "An entry of the history"
        : (problem.path ?? problem.subject);
      const text = row.createDiv({ cls: "atproto-row-text" });
      text.createDiv({ cls: "atproto-path", text: name });
      const reason = describeProblem(problem, limit);
      text.createDiv({ cls: "setting-item-description", text: reason.text });
      const detail = isEntry
        ? `${problem.subject}: ${reason.detail}`
        : reason.detail;
      if (detail !== "") {
        addTechnicalDetail(text, detail);
      }
      if (RETRIABLE.has(problem.code)) {
        addButton(row, {
          text: "Retry",
          label: `Retry: ${name}`,
          key: `problem:${problem.subject}`,
          onClick: () =>
            this.order("Trying again", `Tried again: ${name}`, () =>
              this.model.retry(problem.subject),
            ),
        });
      }
      if (problem.code === "history-incomplete") {
        addButton(row, {
          text: "Continue from the newest version",
          label: `Continue from the newest version: ${name}`,
          key: `problem:${problem.subject}`,
          onClick: () =>
            this.order("Continuing", `Continued: ${name}`, () =>
              this.model.continueFile(problem.subject),
            ),
        });
      }
      if (REMOVABLE.has(problem.code)) {
        addButton(row, {
          text: "Delete from the vault",
          label: `Delete from the vault: ${name}`,
          key: `remove:${problem.subject}`,
          destructive: true,
          onClick: () => openRemoval(this.app, this.model, problem, name),
        });
      }
    });
  }

  /**
   * Add the way to synchronize the files that only the settings hold back.
   *
   * @param el The element that receives it.
   * @param problems The problems of the last cycle.
   * @param limit The maximum file size of this device, in bytes.
   */
  private addLimit(el: HTMLElement, problems: Problem[], limit: number): void {
    const sizes = problems
      .filter(({ code }) => code === "too-large")
      .map(({ detail }) => Number(detail))
      .filter((size) => size > limit && size <= LARGEST_FILE);
    if (sizes.length === 0) {
      return;
    }
    const next = Math.ceil(Math.max(...sizes) / MEGABYTE) * MEGABYTE;
    const row = el.createDiv({ cls: "atproto-status" });
    const text = row.createDiv({ cls: "atproto-row-text" });
    text.createDiv({
      cls: "atproto-status-text",
      text: `Maximum file size of this device: ${formatSize(limit, 1)}`,
    });
    const effect = `${plural(sizes.length, "file")} can sync with a higher limit.`;
    text.createDiv({
      cls: "setting-item-description",
      text: Platform.isMobile
        ? `${effect} A large file can close Obsidian on a phone.`
        : effect,
    });
    addButton(row, {
      text: `Raise it to ${formatSize(next)}`,
      label: `Raise it to ${formatSize(next)}: maximum file size`,
      key: "raise",
      onClick: () => this.raise(next),
    });
  }

  /**
   * Raise the maximum file size, then synchronize what it held back.
   *
   * @param maxSize The new limit, in bytes.
   */
  private async raise(maxSize: number): Promise<void> {
    const isDone = await this.run("Changing the maximum file size", () =>
      this.model.updateSettings({ maxSize }),
    );
    if (!isDone || this.isClosed) {
      return;
    }
    new Notice(`Maximum file size raised to ${formatSize(maxSize)}.`);
    // The button is gone, and the keyboard must stay in the window.
    this.bodyEl.querySelector("h3")?.focus();
    await this.sync();
  }

  /**
   * Give an order about a file, and tell how far it went.
   *
   * @param text What is being done.
   * @param done The message to show when it is carried out.
   * @param work The function that asks the model.
   */
  private async order(
    text: string,
    done: string,
    work: () => Promise<Outcome>,
  ): Promise<void> {
    await this.run(text, async () => announce(await work(), done));
  }
}

/**
 * The window that asks what to do with many deletions.
 */
class DeletionsModal extends TaskModal {
  /**
   * Show the deletions, and follow them.
   */
  protected draw(): void {
    this.setTitle("Review deletions");
    let shown = "";
    const update = () => {
      const held = this.model.heldDeletions();
      const content = JSON.stringify(held);
      if (content === shown || this.isBusy()) {
        return;
      }
      const isFirst = shown === "";
      shown = content;
      this.showPage((el) => this.showDeletions(el, held));
      if (!isFirst && held.length > 0) {
        // The answer is about what is on screen: say that it moved.
        this.showError("The list has changed. Check it again.");
      }
    };
    update();
    this.follow(update);
  }

  /**
   * Fill the window.
   *
   * @param el The element that receives the list.
   * @param held The deletions that wait.
   */
  private showDeletions(el: HTMLElement, held: HeldDeletion[]): void {
    if (held.length === 0) {
      el.createEl("p", { text: "No deletion waits for your decision." });
      addButton(addButtonRow(el), {
        text: "Close",
        onClick: () => this.close(),
      });
      return;
    }
    el.createEl("p", {
      text: "Many files were deleted at once. These deletions wait for you, and everything else is synchronized.",
    });
    const local = held.filter((item) => item.side === "local");
    const remote = held.filter((item) => item.side === "remote");
    this.addSide(
      el,
      local,
      "Deleted on this device",
      "Delete them to remove them from your other devices too, or restore them on this one.",
    );
    this.addSide(
      el,
      remote,
      "Deleted on another device",
      "Delete them to move them to the trash of this device too, or restore them on every device.",
    );
    el.createEl("p", {
      text: "Deleted files stay in the history, and can be restored later.",
    });
    const row = addButtonRow(el);
    addButton(row, {
      text: `Delete ${plural(held.length, "file")}`,
      destructive: true,
      onClick: () => this.decide("Deleting", "delete"),
    });
    addButton(row, {
      text: "Restore these files",
      onClick: () => this.decide("Restoring", "restore"),
    });
    addButton(row, {
      text: "Decide later",
      always: true,
      onClick: () => this.close(),
    });
  }

  /**
   * Add the deletions made on one side.
   *
   * @param el The element that receives them.
   * @param items The deletions of this side.
   * @param title The heading of the list.
   * @param desc The effect of each answer.
   */
  private addSide(
    el: HTMLElement,
    items: HeldDeletion[],
    title: string,
    desc: string,
  ): void {
    if (items.length === 0) {
      return;
    }
    el.createEl("h3", {
      text: `${title}: ${items.length.toLocaleString("en")}`,
      attr: { tabindex: -1 },
    });
    el.createEl("p", { text: desc });
    // The answers stay in sight under a folded list.
    const list = el.createEl("details");
    list.open = items.length <= SHORT_LIST;
    list.createEl("summary", { text: "Show the files" });
    addList(list, items, (row, item) => {
      row.createDiv({ cls: "atproto-path", text: item.path });
    });
  }

  /**
   * Give the answer, and close the window.
   *
   * @param text What is being done.
   * @param answer Whether to delete the files, or to bring them back.
   */
  private async decide(
    text: string,
    answer: "delete" | "restore",
  ): Promise<void> {
    const count = plural(this.model.heldDeletions().length, "file");
    const isDone = await this.runFinal(text, async () =>
      announce(
        await this.model.decideDeletions(answer),
        `${answer === "delete" ? "Deleted" : "Restored"} ${count}.`,
      ),
    );
    if (isDone) {
      this.close();
    }
  }
}

/**
 * Open the window that shows the state.
 *
 * @param app The Obsidian application.
 * @param model The state and the actions of the plugin.
 * @param showConflicts The function that opens the screen of conflicts.
 */
export function openStatus(
  app: App,
  model: AppModel,
  showConflicts: () => void,
): void {
  openOnce("status", new StatusModal(app, model, showConflicts));
}

/**
 * Open the window that asks what to do with many deletions.
 *
 * @param app The Obsidian application.
 * @param model The state and the actions of the plugin.
 */
export function openDeletions(app: App, model: AppModel): void {
  openOnce("deletions", new DeletionsModal(app, model));
}

/**
 * Open the window that deletes a file that cannot be used anymore.
 *
 * @param app The Obsidian application.
 * @param model The state and the actions of the plugin.
 * @param problem What is wrong with the file, by its subject.
 * @param name How the file is shown.
 */
function openRemoval(
  app: App,
  model: AppModel,
  problem: Problem,
  name: string,
): void {
  openOnce(
    "removal",
    new ConfirmModal(app, model, {
      title: "Delete from the vault",
      texts: [
        name,
        "Every device loses this file. Only the history keeps its versions.",
        ...(problem.code === "content-missing"
          ? [
              "The server lost a content of this file, which the history cannot bring back. If a device still has the file, make a copy of it there first.",
            ]
          : []),
      ],
      action: "Delete from the vault",
      destructive: true,
      running: "Deleting",
      work: () => model.removeFile(problem.subject),
      done: `Deleted from the vault: ${name}`,
    }),
  );
}

/**
 * Show the state in the status bar and in the ribbon, until the plugin stops.
 *
 * @param plugin The plugin that owns both elements.
 * @param model The state and the actions of the plugin.
 * @param showConflicts The function that opens the screen of conflicts.
 */
export function addStatusIndicators(
  plugin: Plugin,
  model: AppModel,
  showConflicts: () => void,
): void {
  const open = () => openStatus(plugin.app, model, showConflicts);
  const ribbon = plugin.addRibbonIcon("refresh-cw", "Sync status", open);
  // The status bar does not exist on phones, where the ribbon is enough.
  const bar = plugin.addStatusBarItem();
  bar.classList.add("mod-clickable", "atproto-status-bar");
  bar.setAttribute("role", "button");
  bar.setAttribute("tabindex", "0");
  bar.setAttribute("data-tooltip-position", "top");
  plugin.registerDomEvent(bar, "click", open);
  plugin.registerDomEvent(bar, "keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      open();
    }
  });
  const icon = bar.createSpan({ cls: "status-bar-item-icon" });
  const text = bar.createSpan({ cls: "atproto-status-bar-text" });
  let shownIcon = "";
  const update = () => {
    const status = model.status();
    const main = mainRow(status);
    // An arrow needs its meaning in the tooltip, and for a screen reader.
    const label = `Sync status: ${describeStatus(status)
      .map((row) => row.text)
      .join(", ")}`
      .replace("Syncing ↑", "Sending")
      .replace("Syncing ↓", "Receiving");
    text.textContent = main.text;
    bar.setAttribute("aria-label", label);
    ribbon.setAttribute("aria-label", label);
    if (main.icon !== shownIcon) {
      shownIcon = main.icon;
      for (const el of [icon, ribbon]) {
        setIcon(el, main.icon);
        el.classList.toggle("atproto-spin", main.icon === "refresh-cw");
      }
    }
  };
  update();
  plugin.register(model.subscribe(update));
}
