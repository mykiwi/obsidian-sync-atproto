import type { App } from "./obsidian.js";
import { newElement } from "./obsidian-dom.js";
import { Component, Events } from "./obsidian-events.js";
import { Notice } from "./obsidian-ui.js";
import type { TFile } from "./obsidian-vault.js";

/**
 * How long an editor waits before it saves, in milliseconds.
 */
const SAVE_DELAY = 2_000;

/**
 * The class of a view, abstract or not.
 *
 * @template T What the class creates.
 */
type ViewClass<T extends View> = abstract new (...args: never[]) => T;

/**
 * The content of a tab.
 */
export abstract class View extends Component {
  /**
   * The app that shows the view.
   */
  readonly app: App;

  /**
   * The name of the icon.
   */
  icon = "";

  /**
   * Whether the view is a page that the user navigates to.
   */
  navigation = false;

  /**
   * The outer element, once something asked for it.
   */
  private outer: HTMLElement | undefined;

  /**
   * Create a new View instance.
   *
   * @param leaf The tab that shows the view.
   */
  constructor(readonly leaf: WorkspaceLeaf) {
    super();
    this.app = leaf.app;
  }

  /**
   * The element of the view. It needs a DOM, that most tests do without.
   */
  get containerEl(): HTMLElement {
    this.outer ??= newElement("div", "workspace-leaf-content");
    return this.outer;
  }

  /**
   * Get the identifier of the kind of view.
   */
  abstract getViewType(): string;

  /**
   * Get the title of the tab.
   */
  abstract getDisplayText(): string;

  /**
   * Get the name of the icon.
   */
  getIcon(): string {
    return this.icon;
  }

  /**
   * Get what restores the view after a restart.
   *
   * @returns The state, which JSON can hold.
   */
  getState(): Record<string, unknown> {
    return {};
  }

  /**
   * Restore the view.
   *
   * @param state What `getState` returned.
   */
  async setState(state: unknown): Promise<void> {
    void state;
  }

  /**
   * Draw the view. A subclass overrides it.
   */
  protected async onOpen(): Promise<void> {}

  /**
   * Clean the view. A subclass overrides it.
   */
  protected async onClose(): Promise<void> {}

  /**
   * Load and draw the view.
   */
  async open(): Promise<void> {
    void this.load();
    await this.onOpen();
  }

  /**
   * Clean and unload the view.
   */
  async close(): Promise<void> {
    await this.onClose();
    this.unload();
    this.outer?.remove();
  }
}

/**
 * A view with a header and a content.
 */
export abstract class ItemView extends View {
  /**
   * The element of the content, once something asked for it.
   */
  private inner: HTMLElement | undefined;

  /**
   * The element that a subclass fills.
   */
  get contentEl(): HTMLElement {
    this.inner ??= newElement(
      "div",
      "view-content",
      undefined,
      this.containerEl,
    );
    return this.inner;
  }

  /**
   * Add a button to the header.
   *
   * @param icon The name of the icon.
   * @param title The tooltip.
   * @param callback What a click does.
   * @returns The button.
   */
  addAction(
    icon: string,
    title: string,
    callback: (event: MouseEvent) => unknown,
  ): HTMLElement {
    const button = newElement("button", {
      cls: "view-action clickable-icon",
      attr: { "aria-label": title, "data-icon": icon },
      parent: this.containerEl,
    });
    button.addEventListener("click", callback);
    return button;
  }
}

/**
 * A view that shows a file.
 */
export abstract class FileView extends ItemView {
  /**
   * The file that is shown.
   */
  file: TFile | null = null;

  /**
   * Whether the view is a page that the user navigates to.
   */
  override navigation = true;

  /**
   * Get the title of the tab.
   *
   * @returns The name of the file.
   */
  getDisplayText(): string {
    return this.file?.basename ?? "No file";
  }

  /**
   * Read a file that comes into the view.
   *
   * @param file The file to show.
   */
  abstract onLoadFile(file: TFile): Promise<void>;

  /**
   * Release a file that leaves the view.
   *
   * @param file The file that was shown.
   */
  abstract onUnloadFile(file: TFile): Promise<void>;

  /**
   * Show a file in place of the current one.
   *
   * @param file The new file, or `null` for none.
   */
  async loadFile(file: TFile | null): Promise<void> {
    if (this.file) {
      await this.onUnloadFile(this.file);
    }
    this.file = file;
    if (file) {
      await this.onLoadFile(file);
    }
  }
}

/**
 * A view that edits a text, and saves it some time after the last change.
 */
export abstract class TextFileView extends FileView {
  /**
   * The text that was read or saved last.
   */
  data = "";

  /**
   * Indicates if a change was not saved. The real app does not type it.
   */
  dirty = false;

  /**
   * The text that the disk had at the last reading or saving.
   */
  private saved: string | null = null;

  /**
   * The saving in progress.
   */
  private savingNow: Promise<void> | null = null;

  /**
   * The timer of the next saving.
   */
  private timer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Get the text that the editor shows.
   */
  abstract getViewData(): string;

  /**
   * Show a text in the editor.
   *
   * @param data The text to show.
   * @param clear Whether the text belongs to another file.
   */
  abstract setViewData(data: string, clear: boolean): void;

  /**
   * Empty the editor before another file.
   */
  abstract clear(): void;

  /**
   * Follow the modifications that other programs make.
   */
  override onload(): void {
    this.registerEvent(
      this.app.vault.on("modify", (file: TFile) => {
        if (!this.savingNow && file === this.file) {
          void this.reload(file, false);
        }
      }),
    );
  }

  /**
   * Note a change of the user, and save it a little later.
   */
  requestSave = (): void => {
    this.dirty = true;
    this.timer ??= setTimeout(() => void this.save(), SAVE_DELAY);
  };

  /**
   * Save the text now, when it differs from the last saved one.
   *
   * @param clear Whether to empty the editor afterwards.
   *
   * @throws {Error} When the disk refuses. The text is still to save.
   */
  async save(clear = false): Promise<void> {
    this.dirty = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    await this.savingNow?.catch(() => undefined);
    const { file } = this;
    if (!file || file.deleted) {
      return;
    }
    const text = this.getViewData();
    const before = this.saved;
    if (before !== null && before !== text) {
      this.data = text;
      this.saved = text;
      this.savingNow = this.app.vault.modify(file, text);
      try {
        await this.savingNow;
      } catch (error) {
        this.saved = before;
        throw error;
      } finally {
        this.savingNow = null;
      }
    }
    if (clear) {
      this.saved = null;
      this.clear();
    }
  }

  /**
   * Read a file that comes into the view.
   *
   * @param file The file to show.
   */
  async onLoadFile(file: TFile): Promise<void> {
    await this.reload(file, true);
  }

  /**
   * Save the text before another file comes.
   */
  async onUnloadFile(): Promise<void> {
    await this.save(true);
  }

  /**
   * Save the text, then end the view.
   */
  override async close(): Promise<void> {
    await this.loadFile(null);
    await super.close();
  }

  /**
   * Show what the disk has, with the unsaved changes put back on it.
   */
  private async reload(file: TFile, clear: boolean): Promise<void> {
    const text = await this.app.vault.read(file);
    if (file !== this.file) {
      return;
    }
    const before = this.saved;
    this.saved = text;
    if (!clear && before !== null) {
      const shown = this.getViewData();
      if (before === text || shown === text) {
        return;
      }
      if (this.dirty && shown !== before) {
        new Notice(`"${file.path}" was modified externally.`);
        this.data = reapply(before, shown, text);
        this.setViewData(this.data, false);
        return;
      }
    }
    this.data = text;
    this.setViewData(text, clear);
  }
}

/**
 * Put a change of a text on another version of this text.
 *
 * The real app uses a fuzzy patch, and also drops in silence what does not
 * apply. This one only finds the changed part at the same distance of the
 * start or of the end.
 *
 * @param before The text before the change.
 * @param after The text after the change.
 * @param other The version to change.
 * @returns The changed version, or the version itself.
 */
function reapply(before: string, after: string, other: string): string {
  const shortest = Math.min(before.length, after.length);
  let start = 0;
  while (start < shortest && before[start] === after[start]) {
    start += 1;
  }
  let end = 0;
  while (
    end < shortest - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end += 1;
  }
  const added = after.slice(start, after.length - end);
  const tail = before.slice(before.length - end);
  if (other.startsWith(before.slice(0, before.length - end))) {
    return other.slice(0, start) + added + other.slice(before.length - end);
  }
  const rest = before.slice(start);
  return other.endsWith(rest)
    ? other.slice(0, other.length - rest.length) + added + tail
    : other;
}

/**
 * The editor of a note, without its keyboard.
 */
export class Editor {
  /**
   * The text that the user sees.
   */
  private text = "";

  /**
   * Create a new Editor instance.
   *
   * @param onChange What to do when the text changes.
   */
  constructor(private readonly onChange: () => void) {}

  /**
   * Get the whole text.
   *
   * @returns The text that the user sees.
   */
  getValue(): string {
    return this.text;
  }

  /**
   * Replace the whole text, as typing does.
   *
   * @param text The new text.
   */
  setValue(text: string): void {
    this.text = text;
    this.onChange();
  }

  /**
   * Show a text that comes from the disk.
   *
   * @param text The text to show.
   */
  load(text: string): void {
    this.text = text;
  }
}

/**
 * The view of a note.
 */
export class MarkdownView extends TextFileView {
  /**
   * The editor. `setValue` stands for what the user types.
   */
  readonly editor = new Editor(() => {
    this.requestSave();
    this.app.workspace.trigger("editor-change", this.editor, this);
  });

  /**
   * Get the identifier of the kind of view.
   *
   * @returns The one of the notes.
   */
  getViewType(): string {
    return "markdown";
  }

  /**
   * Get the text that the editor shows.
   *
   * @returns The text, saved or not.
   */
  getViewData(): string {
    return this.editor.getValue();
  }

  /**
   * Show a text in the editor.
   *
   * @param data The text to show.
   */
  setViewData(data: string): void {
    this.editor.load(data);
  }

  /**
   * Empty the editor before another file.
   */
  clear(): void {
    this.editor.load("");
  }
}

/**
 * The view of a tab without content.
 */
class EmptyView extends ItemView {
  /**
   * Get the identifier of the kind of view.
   *
   * @returns The one of the empty tabs.
   */
  getViewType(): string {
    return "empty";
  }

  /**
   * Get the title of the tab.
   *
   * @returns The title of an empty tab.
   */
  getDisplayText(): string {
    return "New tab";
  }
}

/**
 * A tab, in the center or in a sidebar.
 */
export class WorkspaceLeaf extends Events {
  /**
   * The content of the tab.
   */
  view: View;

  /**
   * Create a new WorkspaceLeaf instance.
   *
   * @param app The app that shows the tab.
   * @param side The part of the window that holds the tab.
   */
  constructor(
    readonly app: App,
    readonly side: "main" | "left" | "right",
  ) {
    super();
    this.view = new EmptyView(this);
  }

  /**
   * Indicates if the content waits for the tab to be shown.
   */
  get isDeferred(): boolean {
    return false;
  }

  /**
   * Load a deferred content.
   */
  async loadIfDeferred(): Promise<void> {}

  /**
   * Show a file.
   *
   * @param file The file to show. Every file is edited as a note.
   */
  async openFile(file: TFile): Promise<void> {
    const view = new MarkdownView(this);
    await this.open(view);
    await view.loadFile(file);
    this.app.workspace.trigger("file-open", file);
  }

  /**
   * Replace the content of the tab.
   *
   * @param view The new content.
   * @returns The new content.
   */
  async open(view: View): Promise<View> {
    await this.view.close();
    this.view = view;
    await view.open();
    this.app.workspace.trigger("layout-change");
    return view;
  }

  /**
   * Show a kind of view that the app or a plugin registered.
   *
   * @param next The kind of view, with its state.
   */
  async setViewState(next: { type: string; state?: unknown }): Promise<void> {
    const create = this.app.viewCreators.get(next.type);
    const view = await this.open(create ? create(this) : new EmptyView(this));
    await view.setState(next.state);
  }

  /**
   * Get what restores the tab after a restart.
   *
   * @returns The kind of view, with its state.
   */
  getViewState(): { type: string; state: Record<string, unknown> } {
    return { type: this.view.getViewType(), state: this.view.getState() };
  }

  /**
   * Close the tab.
   */
  detach(): void {
    const { workspace } = this.app;
    workspace.leaves = workspace.leaves.filter((leaf) => leaf !== this);
    void this.view.close();
    if (workspace.activeLeaf === this) {
      workspace.setActiveLeaf(null);
    }
    workspace.trigger("layout-change");
  }
}

/**
 * The tabs of the window.
 */
export class Workspace extends Events {
  /**
   * The open tabs.
   */
  leaves: WorkspaceLeaf[] = [];

  /**
   * The tab that has the focus.
   */
  activeLeaf: WorkspaceLeaf | null = null;

  /**
   * Indicates if the app finished to start.
   */
  layoutReady = false;

  /**
   * What waits for the end of the start.
   */
  private waiting: (() => unknown)[] = [];

  /**
   * Create a new Workspace instance.
   *
   * @param app The app that shows the tabs.
   */
  constructor(private readonly app: App) {
    super();
  }

  /**
   * Run a function once the app started, at once when it already did.
   *
   * @param callback The function to run.
   */
  onLayoutReady(callback: () => unknown): void {
    if (this.layoutReady) {
      callback();
    } else {
      this.waiting.push(callback);
    }
  }

  /**
   * End the start of the app.
   */
  async finishLayout(): Promise<void> {
    this.layoutReady = true;
    for (const callback of this.waiting.splice(0)) {
      await callback();
    }
  }

  /**
   * Call a function for every tab.
   *
   * @param callback The function to call.
   */
  iterateAllLeaves(callback: (leaf: WorkspaceLeaf) => unknown): void {
    for (const leaf of [...this.leaves]) {
      callback(leaf);
    }
  }

  /**
   * Find the tabs of one kind.
   *
   * @param type The identifier of the kind of view.
   * @returns The tabs.
   */
  getLeavesOfType(type: string): WorkspaceLeaf[] {
    return this.leaves.filter((leaf) => leaf.view.getViewType() === type);
  }

  /**
   * Close the tabs of one kind.
   *
   * @param type The identifier of the kind of view.
   */
  detachLeavesOfType(type: string): void {
    for (const leaf of this.getLeavesOfType(type)) {
      leaf.detach();
    }
  }

  /**
   * Get a tab of the center.
   *
   * @param fresh Whether the tab must be a new one.
   * @returns The tab, now active.
   */
  getLeaf(fresh: boolean | string = false): WorkspaceLeaf {
    const known = this.leaves.find((leaf) => leaf.side === "main");
    const leaf = !fresh && known ? known : this.addLeaf("main");
    this.setActiveLeaf(leaf);
    return leaf;
  }

  /**
   * Get a tab of the left sidebar.
   *
   * @returns The tab.
   */
  getLeftLeaf(): WorkspaceLeaf {
    return this.addLeaf("left");
  }

  /**
   * Get a tab of the right sidebar.
   *
   * @returns The tab.
   */
  getRightLeaf(): WorkspaceLeaf {
    return this.addLeaf("right");
  }

  /**
   * Show a kind of view in a sidebar, in its tab when it has one.
   *
   * @param type The identifier of the kind of view.
   * @param side The sidebar.
   * @param options Whether to show the tab, and the state of the view.
   * @returns The tab.
   */
  async ensureSideLeaf(
    type: string,
    side: "left" | "right",
    options: { active?: boolean; reveal?: boolean; state?: unknown } = {},
  ): Promise<WorkspaceLeaf> {
    const known = this.getLeavesOfType(type)[0];
    const leaf = known ?? this.addLeaf(side);
    if (!known || options.state !== undefined) {
      await leaf.setViewState({ type, state: options.state });
    }
    if (options.active || options.reveal !== false) {
      await this.revealLeaf(leaf);
    }
    return leaf;
  }

  /**
   * Bring a tab to the front.
   *
   * @param leaf The tab to show.
   */
  async revealLeaf(leaf: WorkspaceLeaf): Promise<void> {
    this.setActiveLeaf(leaf);
  }

  /**
   * Give the focus to a tab.
   *
   * @param leaf The tab, or `null` for none.
   */
  setActiveLeaf(leaf: WorkspaceLeaf | null): void {
    if (this.activeLeaf !== leaf) {
      this.activeLeaf = leaf;
      this.trigger("active-leaf-change", leaf);
    }
  }

  /**
   * Get the active view, when it has the wanted class.
   *
   * @template T The wanted view.
   *
   * @param type The class of the view.
   * @returns The view, or `null`.
   */
  getActiveViewOfType<T extends View>(type: ViewClass<T>): T | null {
    const view = this.activeLeaf?.view;
    return view instanceof type ? view : null;
  }

  /**
   * Get the file of the active tab.
   *
   * @returns The file, or `null`.
   */
  getActiveFile(): TFile | null {
    return this.getActiveViewOfType(FileView)?.file ?? null;
  }

  /**
   * Open a new tab.
   */
  private addLeaf(side: WorkspaceLeaf["side"]): WorkspaceLeaf {
    const leaf = new WorkspaceLeaf(this.app, side);
    this.leaves.push(leaf);
    return leaf;
  }
}
