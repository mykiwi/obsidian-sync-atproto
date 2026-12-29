import { Modal, Notice, Platform, type App } from "obsidian";
import type { Progress } from "../../core/contracts.js";
import type { PassphraseProblem } from "../../core/crypto/passphrase.js";
import {
  UserError,
  type AppModel,
  type Outcome,
  type UserErrorCode,
  type WorkOptions,
} from "../../core/app/model.js";

/**
 * The number of rows that a list shows before asking to show more.
 */
const LIST_PAGE = 100;

/**
 * The bytes in the unit of the maximum file size.
 */
export const MEGABYTE = 1024 * 1024;

/**
 * The reasons to refuse a passphrase, in words.
 */
const PASSPHRASE_PROBLEMS: Record<PassphraseProblem, string> = {
  "too-short": "Use at least 12 characters.",
  "too-simple": "Use at least 6 different characters.",
  sequence: "Do not use a row of keys or a series of digits.",
  repeated: "Do not repeat the same block.",
  common: "This is a common password. Use several unrelated words.",
  personal: "Do not use the name of your account or of the vault.",
};

/**
 * What to say of an order that waits, for instance without network.
 */
const LATER = "Saved. This will be done at the next sync.";

/**
 * The way out for a user who does not have the passphrase anymore.
 */
export const FORGOTTEN =
  "Forgot your passphrase? Use your recovery key, or open the settings of this plugin on a device that is still unlocked, and choose Change passphrase there.";

/**
 * The attributes that keep a keyboard from changing what the user types.
 */
const EXACT_INPUT = {
  autocomplete: "off",
  autocorrect: "off",
  autocapitalize: "none",
  spellcheck: "false",
};

/**
 * The last number used to link a label to its field.
 */
let lastFieldId = 0;

// --- Texts ------------------------------------------------------------------

/**
 * Write a number with its noun.
 *
 * @param count The number of things.
 * @param one The noun for a single thing.
 * @param many The noun for any other number.
 * @returns The text, for instance `1,200 files`.
 */
export function plural(
  count: number,
  one: string,
  many: string = `${one}s`,
): string {
  return `${count.toLocaleString("en")} ${count === 1 ? one : many}`;
}

/**
 * Write a size in the largest unit that keeps it readable.
 *
 * @param bytes What was measured on a file or a server.
 * @param decimals How many decimals a number keeps from 10 up. A smaller one
 *   always keeps one.
 * @returns The text, for instance `1.5 MB`.
 */
export function formatSize(bytes: number, decimals = 0): string {
  let size = bytes;
  let unit = "B";
  for (const next of ["KB", "MB", "GB", "TB"]) {
    if (size < 1024) {
      break;
    }
    size /= 1024;
    unit = next;
  }
  const digits = unit === "B" ? 0 : size >= 10 ? decimals : 1;
  return `${size.toLocaleString("en", { maximumFractionDigits: digits })} ${unit}`;
}

/**
 * Write a day in the format of this device.
 *
 * @param at A moment of that day, in milliseconds.
 * @returns The text without the hour.
 */
export function formatDate(at: number): string {
  return new Date(at).toLocaleDateString(undefined, { dateStyle: "medium" });
}

/**
 * Write an hour, with its day when it is not today.
 *
 * @param at The time in milliseconds.
 * @returns The hour in the format of this device.
 */
export function formatTime(at: number): string {
  const date = new Date(at);
  const isToday = date.toDateString() === new Date().toDateString();
  return isToday
    ? date.toLocaleTimeString(undefined, { timeStyle: "short" })
    : date.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
}

/**
 * Describe the phase of a running cycle.
 *
 * @param progress The phase and its counters.
 * @returns The text, in lower case.
 */
export function describeProgress(progress: Progress): string {
  const text = {
    "reading-history": "reading the history",
    "checking-files": "checking files",
    sending: "sending",
    receiving: "receiving",
  }[progress.phase];
  const done = progress.done.toLocaleString("en");
  if (progress.total !== null) {
    return `${text}, ${done} of ${progress.total.toLocaleString("en")}`;
  }
  return progress.done > 0 ? `${text}, ${done}` : text;
}

/**
 * Describe a running cycle where there is little room.
 *
 * @param progress The phase and its counters, or `null` when none is known.
 * @returns The text, with the direction, the part of the size that is done, and
 *   the number of files when there are several. A single small file has none.
 */
export function describeProgressShortly(progress: Progress | null): string {
  // The files that are only checked say nothing of what is left to send.
  if (
    (progress?.phase !== "sending" && progress?.phase !== "receiving") ||
    progress.total === null
  ) {
    return "Syncing";
  }
  const { phase, done, total, bytes } = progress;
  const size = bytes?.total ?? 0;
  if (total < 2 && size <= MEGABYTE) {
    // It is gone before anyone reads a percentage.
    return "Syncing";
  }
  // One large file can take longer than all the others: their number says
  // little of what is left. Renamed and deleted files have no size to count.
  const part =
    bytes && size > 0 ? (bytes.done * 100) / size : (done * 100) / total;
  // The last contents go through before their files are counted.
  const percent = done < total ? Math.min(99, Math.floor(part)) : 100;
  // A sync can do both, one after the other, and each one has its own count.
  const text = `Syncing ${phase === "sending" ? "↑" : "↓"} ${percent}%`;
  return total < 2
    ? text
    : `${text} (${done.toLocaleString("en")}/${total.toLocaleString("en")} files)`;
}

/**
 * Describe what a running cycle is doing, under the text that sums it up.
 *
 * @param progress The phase and its counters, or `null` when none is known.
 * @returns The text, with the size of the contents that are on their way.
 */
export function describeProgressInDetail(progress: Progress | null): string {
  if (progress === null) {
    return "Looking for changes";
  }
  const { phase, bytes } = progress;
  if (phase === "sending" || phase === "receiving") {
    const [doing, done] =
      phase === "sending" ? ["Sending", "Sent"] : ["Receiving", "Received"];
    if (!bytes || bytes.total === 0) {
      // Renamed and deleted files have no content to send.
      return doing;
    }
    // In a larger unit, the size would stand still for minutes, and look
    // complete long before the last file leaves.
    const write = (size: number): string =>
      bytes.total < MEGABYTE
        ? formatSize(size)
        : `${(size / MEGABYTE).toLocaleString("en", { maximumFractionDigits: 1 })} MB`;
    return `${done} ${write(bytes.done)} of ${write(bytes.total)}`;
  }
  const text = describeProgress(progress);
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/**
 * Remove what must not reach the console from a technical message.
 *
 * @param message The message of an error.
 * @returns The message without link parameters nor recovery keys.
 */
function redact(message: string): string {
  return message
    .replace(/([a-z][a-z0-9+.-]*:\/{0,2}[^\s?#]*)[?#]\S*/giu, "$1?…")
    .replace(/(?:[0-9A-Z]{4}[\s-]){7}[0-9A-Z]{4}/giu, "…");
}

/**
 * Get the message to show for an error.
 *
 * An unexpected error is written to the console, without any secret.
 *
 * @param error The value that was thrown.
 * @returns The sentence for the user.
 */
export function describeError(error: unknown): string {
  if (error instanceof UserError) {
    return error.message;
  }
  console.error(
    "Unexpected error in the sync interface:",
    error instanceof Error
      ? `${error.name}: ${redact(error.message)}`
      : typeof error,
  );
  return "Something went wrong. Try again. If it happens again, copy the debug info from the settings of this plugin and report it.";
}

/**
 * Tell how far an order went.
 *
 * @param outcome What the model answered.
 * @param done The message to show when the order is carried out.
 */
export function announce(outcome: Outcome, done: string): void {
  new Notice(outcome === "later" ? LATER : done);
}

// --- Elements ---------------------------------------------------------------

/**
 * What a button looks like and does.
 */
export interface ButtonOptions {
  /**
   * The label of the button.
   */
  text: string;

  /**
   * The function to call, unless the button submits its form.
   */
  onClick?: () => unknown;

  /**
   * Indicates if this is the main action of the screen.
   */
  cta?: boolean;

  /**
   * Indicates if the action is hard to undo.
   */
  destructive?: boolean;

  /**
   * Indicates if the button stays active while something runs.
   */
  always?: boolean;

  /**
   * The name that finds the button again after its list is drawn again.
   */
  key?: string;

  /**
   * The full label for a screen reader, when the text alone is ambiguous.
   */
  label?: string;
}

/**
 * Add a button.
 *
 * @param parent The element that receives it.
 * @param options What the user sees, and what a click does.
 * @returns The new element.
 */
export function addButton(
  parent: HTMLElement,
  options: ButtonOptions,
): HTMLButtonElement {
  const button = parent.createEl("button", {
    text: options.text,
    attr: { type: options.onClick ? "button" : "submit" },
  });
  button.classList.toggle("mod-cta", options.cta === true);
  button.classList.toggle("mod-destructive", options.destructive === true);
  if (options.always) {
    button.dataset.atprotoAlways = "true";
  }
  if (options.key !== undefined) {
    button.dataset.atprotoKey = options.key;
  }
  if (options.label !== undefined) {
    button.setAttribute("aria-label", options.label);
  }
  const { onClick } = options;
  if (onClick) {
    button.addEventListener("click", () => void onClick());
  }
  return button;
}

/**
 * Add a form, so that the keyboard of a phone can send it too.
 *
 * @param parent The element that receives it.
 * @param onSubmit The function to call instead of leaving the page.
 * @returns The element that takes the fields.
 */
export function addForm(
  parent: HTMLElement,
  onSubmit: () => unknown,
): HTMLFormElement {
  const form = parent.createEl("form", { cls: "atproto-form" });
  form.noValidate = true;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void onSubmit();
  });
  return form;
}

/**
 * Add the row that holds the buttons of a screen.
 *
 * @param parent The element that receives it.
 * @returns The element that takes the buttons.
 */
export function addButtonRow(parent: HTMLElement): HTMLElement {
  return parent.createDiv({
    cls: "modal-button-container atproto-buttons",
  });
}

/**
 * Add a text field with its label.
 *
 * @param parent The element that receives it.
 * @param label The text above the field.
 * @param desc The help under this text.
 * @returns The input element.
 */
export function addField(
  parent: HTMLElement,
  label: string,
  desc?: string,
): HTMLInputElement {
  lastFieldId += 1;
  const id = `atproto-field-${lastFieldId}`;
  const field = parent.createDiv({ cls: "atproto-field" });
  field.createEl("label", { text: label, attr: { for: id } });
  if (desc !== undefined) {
    field.createDiv({
      cls: "setting-item-description",
      text: desc,
      attr: { id: `${id}-help` },
    });
  }
  const line = field.createDiv({ cls: "atproto-field-line" });
  const input = line.createEl("input", {
    attr: { id, type: "text", ...EXACT_INPUT },
  });
  if (desc !== undefined) {
    input.setAttribute("aria-describedby", `${id}-help`);
  }
  return input;
}

/**
 * Add a hidden field with a button that shows it.
 *
 * @param parent The element that receives it.
 * @param label The text above the field.
 * @param desc The help under this text.
 * @returns The input element.
 */
export function addSecretField(
  parent: HTMLElement,
  label: string,
  desc?: string,
): HTMLInputElement {
  const input = addField(parent, label, desc);
  input.type = "password";
  const toggle = addButton(input.parentElement!, {
    text: "Show",
    label: `Show: ${label}`,
    onClick: () => {
      const isHidden = input.type === "password";
      input.type = isHidden ? "text" : "password";
      toggle.textContent = isHidden ? "Hide" : "Show";
      toggle.setAttribute(
        "aria-label",
        `${isHidden ? "Hide" : "Show"}: ${label}`,
      );
    },
  });
  return input;
}

/**
 * Draw a part of a screen again, without losing the place of the keyboard.
 *
 * @param el The element to draw again.
 * @param draw The function that fills it.
 * @param options Whether to scroll to the element that had the focus, which is
 *   done by default.
 */
export function redraw(
  el: HTMLElement,
  draw: () => void,
  options?: FocusOptions,
): void {
  const active = el.ownerDocument.activeElement as HTMLElement | null;
  const key = el.contains(active) ? active?.dataset.atprotoKey : undefined;
  el.empty();
  draw();
  if (key !== undefined) {
    Array.from(el.querySelectorAll<HTMLElement>("[data-atproto-key]"))
      .find((candidate) => candidate.dataset.atprotoKey === key)
      ?.focus(options);
  }
}

/**
 * Add a list that stays quick with thousands of rows.
 *
 * @template T The items of the list.
 *
 * @param parent The element that receives it.
 * @param items The items to show.
 * @param draw The function that fills one row.
 */
export function addList<T>(
  parent: HTMLElement,
  items: T[],
  draw: (row: HTMLElement, item: T) => void,
): void {
  const list = parent.createEl("ul", { cls: "atproto-list" });
  let shown = 0;
  const showPage = () => {
    for (const item of items.slice(shown, shown + LIST_PAGE)) {
      draw(list.createEl("li"), item);
    }
    shown = Math.min(shown + LIST_PAGE, items.length);
  };
  showPage();
  if (shown < items.length) {
    const more = addButton(parent, {
      text: "Show more",
      onClick: () => {
        showPage();
        if (shown === items.length) {
          more.remove();
        }
      },
    });
  }
}

/**
 * Add a folded text that only helps to understand a failure.
 *
 * @param parent The element that receives it.
 * @param text The text to fold.
 */
export function addTechnicalDetail(parent: HTMLElement, text: string): void {
  const details = parent.createEl("details", {
    cls: "setting-item-description",
  });
  details.createEl("summary", { text: "Technical detail" });
  details.createDiv({ text });
}

/**
 * Copy a text, and say whether it worked.
 *
 * @param text The text to copy.
 * @param done The message to show afterwards.
 */
export async function copyText(text: string, done: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    new Notice(done);
  } catch {
    new Notice("Could not copy. Select the text and copy it yourself.");
  }
}

// --- Windows ----------------------------------------------------------------

/**
 * A window that runs one action at a time, and says so.
 */
export abstract class TaskModal extends Modal {
  /**
   * The element that holds the current page.
   */
  protected bodyEl!: HTMLElement;

  /**
   * Indicates if the window was closed.
   */
  protected isClosed = false;

  /**
   * The element that announces an error.
   */
  private errorEl!: HTMLElement;

  /**
   * The element that shows the running action.
   */
  private workEl!: HTMLElement;

  /**
   * The cancellation of the running action, or `null` when nothing runs.
   */
  private running: AbortController | null = null;

  /**
   * The elements that the running action disabled.
   */
  private readonly disabled: (HTMLInputElement | HTMLButtonElement)[] = [];

  /**
   * The form that was sent last, whose buttons its error goes above.
   */
  private formEl: HTMLElement | null = null;

  /**
   * What stopped the last action, or `null` when it succeeded or when the user
   * stopped it.
   */
  protected failure: UserErrorCode | null = null;

  /**
   * The functions to call when the window closes.
   */
  private readonly cleanups: (() => void)[] = [];

  /**
   * Create a new task window instance.
   *
   * @param app The Obsidian application.
   * @param model The state and the actions of the plugin.
   */
  constructor(
    app: App,
    readonly model: AppModel,
  ) {
    super(app);
  }

  /**
   * Prepare the window, then fill it.
   */
  onOpen(): void {
    this.modalEl.classList.add("atproto-modal");
    this.bodyEl = this.contentEl.createDiv({ cls: "atproto-page" });
    this.errorEl = this.contentEl.createEl("p", {
      cls: "atproto-error",
      attr: { role: "alert" },
    });
    this.workEl = this.contentEl.createDiv({ cls: "atproto-work" });
    this.bodyEl.addEventListener(
      "submit",
      (event) => {
        this.formEl = event.target as HTMLElement;
      },
      // Before the form itself, which may refuse at once what was typed.
      { capture: true },
    );
    this.draw();
  }

  /**
   * Cancel what runs, and forget everything that was typed.
   */
  onClose(): void {
    this.isClosed = true;
    this.running?.abort();
    for (const cleanup of this.cleanups.splice(0)) {
      cleanup();
    }
    this.contentEl.empty();
  }

  /**
   * Fill the window for the first time.
   */
  protected abstract draw(): void;

  /**
   * Call a function when the window closes.
   *
   * @param cleanup The function to call once.
   */
  atClose(cleanup: () => void): void {
    this.cleanups.push(cleanup);
  }

  /**
   * Call a function at each change of the model, until the window closes.
   *
   * @param listener The function to call.
   */
  protected follow(listener: () => void): void {
    this.atClose(this.model.subscribe(listener));
  }

  /**
   * Determine if an action is running.
   *
   * @returns Whether the next action would be ignored.
   */
  isBusy(): boolean {
    return this.running !== null;
  }

  /**
   * Replace the content of the window.
   *
   * @param draw The function that fills the page.
   */
  showPage(draw: (el: HTMLElement) => void): void {
    this.showError("");
    this.bodyEl.empty();
    draw(this.bodyEl);
    const { bodyEl } = this;
    (
      bodyEl.querySelector("input") ??
      bodyEl.querySelector("h3") ??
      bodyEl.querySelector("button")
    )?.focus();
  }

  /**
   * Show an error above the buttons, where a keyboard does not hide it.
   *
   * @param message The sentence to show, or an empty text to clear it.
   */
  showError(message: string): void {
    this.errorEl.textContent = message;
    if (message !== "") {
      const page = this.formEl?.isConnected ? this.formEl : this.bodyEl;
      const row = page.querySelector(".atproto-buttons");
      (row ?? this.workEl).before(this.errorEl);
    }
  }

  /**
   * Run an action, unless another one runs.
   *
   * The page is disabled meanwhile, and shows the error of a failure.
   *
   * @param text What is being done.
   * @param work The action, with the progress and the signal to follow.
   * @param canStop Whether to offer a button that stops the action.
   * @returns Whether the action ended without error.
   */
  async run(
    text: string,
    work: (
      options: Required<WorkOptions>,
      say: (text: string) => void,
    ) => Promise<unknown>,
    canStop = false,
  ): Promise<boolean> {
    if (this.running || this.isClosed) {
      return false;
    }
    const controller = new AbortController();
    this.running = controller;
    this.failure = null;
    this.showError("");
    const active = this.bodyEl.ownerDocument.activeElement;
    this.disablePage(false);
    const label = this.workEl.createEl("p", {
      text,
      attr: { role: "status" },
    });
    const bar = this.workEl.createEl("progress", {
      attr: { max: "1", "aria-label": text },
    });
    if (canStop) {
      const stop = addButton(this.workEl, {
        text: "Stop",
        onClick: () => {
          stop.disabled = true;
          controller.abort();
        },
      });
    }
    let message = "";
    try {
      await work(
        {
          signal: controller.signal,
          onProgress: (fraction) => {
            bar.value = fraction;
          },
          onFinal: () => {
            if (this.running === controller) {
              const stop = this.workEl.querySelector("button");
              if (stop) {
                stop.disabled = true;
              }
              this.disablePage(true);
            }
          },
        },
        (next) => {
          label.textContent = next;
        },
      );
      return true;
    } catch (error) {
      // Work that cannot be stopped has no reason to fail when the window
      // closes.
      const isExpected =
        controller.signal.aborted &&
        !(error instanceof UserError) &&
        (canStop || (error as Error | null)?.name === "AbortError");
      if (!isExpected) {
        this.failure = error instanceof UserError ? error.code : "other";
        message = describeError(error);
      }
      return false;
    } finally {
      this.running = null;
      this.workEl.empty();
      this.enablePage(active);
      if (!this.isClosed) {
        this.showError(message);
      } else if (message !== "") {
        // The window that would show it is gone.
        new Notice(message);
      }
    }
  }

  /**
   * Run an action that nothing can cancel once it started.
   *
   * @param text What is being done.
   * @param work The action, with the progress to report.
   * @returns Whether the action ended without error.
   */
  protected runFinal(
    text: string,
    work: (options: Required<WorkOptions>) => Promise<unknown>,
  ): Promise<boolean> {
    return this.run(text, (options) => {
      options.onFinal();
      return work(options);
    });
  }

  /**
   * Disable the page while an action runs.
   *
   * @param isFinal Whether to disable what cancels too.
   */
  private disablePage(isFinal: boolean): void {
    this.bodyEl.setAttribute("aria-busy", "true");
    for (const control of Array.from(
      this.bodyEl.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
        "input:not(:disabled), button:not(:disabled)",
      ),
    )) {
      if (isFinal || control.dataset.atprotoAlways === undefined) {
        control.disabled = true;
        this.disabled.push(control);
      }
    }
  }

  /**
   * Give the page back as it was.
   *
   * @param active The element that had the keyboard, and lost it with the
   *   others.
   */
  private enablePage(active: Element | null): void {
    this.bodyEl.removeAttribute("aria-busy");
    for (const control of this.disabled.splice(0)) {
      control.disabled = false;
      if (control === active) {
        control.focus();
      }
    }
  }
}

/**
 * The open windows of each model, by name.
 */
const openWindows = new WeakMap<AppModel, Map<string, TaskModal>>();

/**
 * Open a window, unless the same one is already open.
 *
 * @param name The name of the window.
 * @param modal The window to open.
 */
export function openOnce(name: string, modal: TaskModal): void {
  const windows = openWindows.get(modal.model) ?? new Map<string, TaskModal>();
  openWindows.set(modal.model, windows);
  if (windows.has(name)) {
    return;
  }
  windows.set(name, modal);
  modal.atClose(() => windows.delete(name));
  modal.open();
}

/**
 * Close the windows of the plugin, for instance when it is disabled.
 *
 * @param model The model that the windows show.
 * @param only The name of the only window to close.
 */
export function closeWindows(model: AppModel, only?: string): void {
  for (const [name, modal] of [...(openWindows.get(model) ?? [])]) {
    if (only === undefined || name === only) {
      modal.close();
    }
  }
}

/**
 * What a confirmation window says and does.
 */
export interface Confirmation {
  /**
   * The question, as the title of the window.
   */
  title: string;

  /**
   * The consequences, one paragraph each.
   */
  texts: string[];

  /**
   * The label of the button that confirms.
   */
  action: string;

  /**
   * Indicates if the action is hard to undo.
   */
  destructive?: boolean;

  /**
   * What is shown while the action runs.
   */
  running: string;

  /**
   * Do what the user confirmed, and tell how far it went.
   */
  work: () => Promise<Outcome | void>;

  /**
   * The message to show once it is done.
   */
  done: string;
}

/**
 * A window that explains an action before doing it.
 */
export class ConfirmModal extends TaskModal {
  /**
   * Create a new confirmation window instance.
   *
   * @param app The Obsidian application.
   * @param model The state and the actions of the plugin.
   * @param confirmation The texts and the action.
   */
  constructor(
    app: App,
    model: AppModel,
    private readonly confirmation: Confirmation,
  ) {
    super(app, model);
  }

  /**
   * Show the consequences and the two buttons.
   */
  protected draw(): void {
    const { title, texts, action, destructive, running, work, done } =
      this.confirmation;
    this.setTitle(title);
    this.showPage((el) => {
      for (const text of texts) {
        el.createEl("p", { text });
      }
      const row = addButtonRow(el);
      addButton(row, {
        text: action,
        cta: true,
        destructive,
        onClick: async () => {
          let outcome: Outcome = "done";
          const isDone = await this.runFinal(running, async () => {
            outcome = (await work()) ?? "done";
          });
          if (isDone) {
            announce(outcome, done);
            this.close();
          }
        },
      });
      addButton(row, {
        text: "Cancel",
        always: true,
        onClick: () => this.close(),
      });
    });
  }
}

// --- Forms shared by several windows ----------------------------------------

/**
 * Add the fields that ask for a new passphrase twice.
 *
 * @param modal The window that shows the errors.
 * @param form The form that receives them.
 * @param vaultName The name that the passphrase must not contain.
 * @returns The function that gives the passphrase, or `null` when it is
 *   refused, which the window then explains.
 */
export function addNewPassphrase(
  modal: TaskModal,
  form: HTMLFormElement,
  vaultName: string,
): () => string | null {
  form.createEl("p", {
    cls: "atproto-warning",
    text: "The server can try passphrases without any limit. Use a long one that you use nowhere else.",
  });
  const first = addSecretField(form, "New passphrase");
  const second = addSecretField(form, "Type it again");
  return () => {
    const problem = modal.model.checkPassphrase(first.value, vaultName);
    if (problem) {
      modal.showError(PASSPHRASE_PROBLEMS[problem]);
      first.focus();
      return null;
    }
    if (first.value !== second.value) {
      modal.showError("The two passphrases are different.");
      second.focus();
      return null;
    }
    return first.value;
  };
}

/**
 * Simplify a part of a recovery key as the unlock field reads it.
 *
 * @param text The characters that the user typed.
 * @returns The characters to compare.
 */
function plainGroup(text: string): string {
  return text
    .toUpperCase()
    .replace(/[\s-]/gu, "")
    .replace(/O/gu, "0")
    .replace(/[IL]/gu, "1");
}

/**
 * Show a new recovery key, then ask for one of its groups.
 *
 * @param modal The window to use.
 * @param key The generated key.
 * @param submit The label of the last button.
 * @param addNavigation The function that adds the other buttons of a page.
 * @param onDone The function to call once the user proved to have the key.
 */
export function showRecoveryKey(
  modal: TaskModal,
  key: string,
  submit: string,
  addNavigation: (row: HTMLElement) => void,
  onDone: () => unknown,
): void {
  const groups = key.split("-");
  const asked = Math.floor(Math.random() * groups.length);
  const showKey = () =>
    modal.showPage((el) => {
      el.createEl("h3", { text: "Your recovery key", attr: { tabindex: -1 } });
      el.createEl("p", {
        text: "Anyone with this key and access to your server can read your notes. Save it in a password manager or on paper: the plugin does not keep it.",
      });
      const code = el.createEl("code", { cls: "atproto-key" });
      // Two lines of the same length are easier to copy and to count.
      const half = Math.ceil(key.length / 2);
      code.createSpan({ text: key.slice(0, half) });
      code.createSpan({ text: key.slice(half) });
      const row = addButtonRow(el);
      addButton(row, {
        text: "I saved it",
        cta: true,
        onClick: askGroup,
      });
      addButton(row, {
        text: "Copy",
        onClick: () => copyText(key, "Recovery key copied."),
      });
      addNavigation(row);
    });
  const askGroup = () =>
    modal.showPage((el) => {
      el.createEl("h3", {
        text: "Check your recovery key",
        attr: { tabindex: -1 },
      });
      const form = addForm(el, () => {
        if (plainGroup(field.value) === groups[asked]) {
          onDone();
        } else {
          modal.showError(
            `This is not group ${asked + 1}. Check what you saved.`,
          );
          field.focus();
        }
      });
      const field = addField(
        form,
        `Type group ${asked + 1} of the ${groups.length} groups of the key`,
      );
      const row = addButtonRow(form);
      addButton(row, { text: submit, cta: true });
      addButton(row, { text: "Show the key again", onClick: showKey });
      addNavigation(row);
    });
  showKey();
}

/**
 * Add what is needed to sign in: a link to open, and a field for the answer.
 *
 * @param modal The window to use.
 * @param el The element that receives it.
 * @param known The account to propose, or `null` when it cannot be another
 *   one than the account of the vault.
 * @param onAttempt The function to call after each attempt, with whether it
 *   finished the sign-in.
 */
export function addSignIn(
  modal: TaskModal,
  el: HTMLElement,
  known: string | null,
  onAttempt: (isDone: boolean) => void,
): void {
  const { model } = modal;
  const prepare = async (account: string) => {
    linkEl.empty();
    await modal.run("Looking for your server", async () => {
      const url = await model.signIn(account);
      linkEl.createEl("a", {
        cls: "atproto-link",
        text: "Open the sign-in page",
        attr: { href: url, target: "_blank", rel: "noopener" },
      });
      linkEl.createEl("p", {
        text: "Sign in on this page, then come back here.",
      });
      // A phone only opens a page from a touch.
      if (Platform.isDesktopApp && !Platform.isMobile) {
        window.open(url, "_blank");
      }
    });
    onAttempt(false);
  };
  const form = addForm(el, () => {
    const account = field?.value.trim() ?? "";
    if (field && account === "") {
      modal.showError("Type your handle or the address of your server.");
      field.focus();
      return;
    }
    return prepare(account);
  });
  const field =
    known === null
      ? null
      : addField(
          form,
          "Account",
          "Your handle, for instance alice.bsky.social. The service bsky.social receives it, to find your server. To avoid this, type the address of your server instead, for instance https://pds.example.com.",
        );
  if (field && known !== null) {
    field.value = known;
  }
  addButton(addButtonRow(form), {
    text: field ? "Continue" : "Get a new link",
    cta: true,
  });
  const linkEl = el.createDiv({ attr: { "aria-live": "polite" } });
  const paste = addForm(el, async () => {
    const link = answer.value.trim();
    if (link === "") {
      modal.showError("Paste the link of the last page first.");
      answer.focus();
      return;
    }
    const isDone = await modal.run("Finishing the sign-in", () =>
      model.finishSignIn(link),
    );
    if (isDone) {
      // The link holds a code.
      answer.value = "";
    }
    onAttempt(isDone);
  });
  const answer = addField(
    paste,
    "Link of the last page",
    "If Obsidian does not open by itself after you sign in, copy the link of the page and paste it here.",
  );
  addButton(addButtonRow(paste), { text: "Finish sign-in" });
  if (!field) {
    void prepare("");
  }
}
