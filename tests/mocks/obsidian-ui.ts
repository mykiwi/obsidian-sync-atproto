import type {
  SettingDefinition,
  SettingDefinitionGroup,
  SettingDefinitionItem,
  SettingDefinitionList,
  SettingDefinitionPage,
  SettingGroupItem,
} from "obsidian";
import type { App, Plugin } from "./obsidian.js";
import { newElement, setIcon, setTooltip } from "./obsidian-dom.js";
import { Component } from "./obsidian-events.js";

/**
 * The texts of the notices, oldest first. A test empties the list.
 */
export const notices: string[] = [];

/**
 * Read a text that may come as nodes.
 */
function plainText(text: string | DocumentFragment): string {
  return typeof text === "string" ? text : (text.textContent ?? "");
}

/**
 * A message at the corner of the window.
 */
export class Notice {
  /**
   * The current text.
   */
  message: string;

  /**
   * Indicates if the notice is gone.
   */
  hidden = false;

  /**
   * Create a new Notice instance.
   *
   * @param message The text to show.
   * @param duration The time before it leaves, `0` to stay.
   */
  constructor(
    message: string | DocumentFragment,
    readonly duration = 4_000,
  ) {
    this.message = plainText(message);
    notices.push(this.message);
  }

  /**
   * Change the text of a notice that is shown.
   *
   * @param message The new text.
   */
  setMessage(message: string | DocumentFragment): this {
    this.message = plainText(message);
    notices.push(this.message);
    return this;
  }

  /**
   * Remove the notice.
   */
  hide(): void {
    this.hidden = true;
  }
}

/**
 * Something that the user acts on, in a row of settings.
 */
export abstract class BaseComponent {
  /**
   * Indicates if the user cannot act on it.
   */
  disabled = false;

  /**
   * Configure the component in a chain of calls.
   *
   * @param callback What to do with the component.
   */
  then(callback: (component: this) => unknown): this {
    callback(this);
    return this;
  }

  /**
   * Prevent the user from acting on it.
   *
   * @param disabled Whether to prevent it.
   */
  setDisabled(disabled: boolean): this {
    this.disabled = disabled;
    return this;
  }
}

/**
 * A button with a text or an icon.
 */
export class ButtonComponent extends BaseComponent {
  /**
   * The element that the user clicks.
   */
  readonly buttonEl: HTMLButtonElement;

  /**
   * What a click does.
   */
  protected handler: ((event: MouseEvent) => unknown) | undefined;

  /**
   * Indicates if the last click did not end.
   */
  private running = false;

  /**
   * Create a new ButtonComponent instance.
   *
   * @param containerEl The parent element.
   */
  constructor(containerEl: HTMLElement) {
    super();
    this.buttonEl = containerEl.createEl("button");
    this.buttonEl.addEventListener("click", (event) => void this.run(event));
  }

  /**
   * Prevent the user from clicking.
   *
   * @param disabled Whether to prevent it.
   */
  override setDisabled(disabled: boolean): this {
    this.buttonEl.disabled = disabled;
    return super.setDisabled(disabled);
  }

  /**
   * Mark the button as the main one.
   */
  setCta(): this {
    this.buttonEl.addClass("mod-cta");
    return this;
  }

  /**
   * Mark the button as an ordinary one.
   */
  removeCta(): this {
    this.buttonEl.removeClass("mod-cta");
    return this;
  }

  /**
   * Mark the button as dangerous.
   */
  setDestructive(): this {
    this.buttonEl.addClass("mod-destructive");
    return this;
  }

  /**
   * Mark the button as dangerous, and as the main one.
   */
  setWarning(): this {
    return this.setDestructive().setCta();
  }

  /**
   * Write a text in the button.
   *
   * @param text The new text.
   */
  setButtonText(text: string): this {
    this.buttonEl.setText(text);
    return this;
  }

  /**
   * Draw an icon in the button.
   *
   * @param icon The name of the icon.
   */
  setIcon(icon: string): this {
    setIcon(this.buttonEl, icon);
    return this;
  }

  /**
   * Describe the button.
   *
   * @param tooltip The text to show on hover.
   */
  setTooltip(tooltip: string): this {
    setTooltip(this.buttonEl, tooltip);
    return this;
  }

  /**
   * Add a class to the button.
   */
  setClass(cls: string): this {
    this.buttonEl.addClass(cls);
    return this;
  }

  /**
   * Choose what a click does.
   *
   * @param handler The function to call. A second click waits for its end.
   */
  onClick(handler: (event: MouseEvent) => unknown): this {
    this.handler = handler;
    return this;
  }

  /**
   * Handle a click, unless the last one still runs.
   */
  private async run(event: MouseEvent): Promise<void> {
    if (this.disabled || this.running) {
      return;
    }
    this.running = true;
    try {
      await this.handler?.(event);
    } finally {
      this.running = false;
    }
  }
}

/**
 * A small button with an icon only.
 */
export class ExtraButtonComponent extends BaseComponent {
  /**
   * The element that the user clicks.
   */
  readonly extraSettingsEl: HTMLElement;

  /**
   * What a click does.
   */
  private handler: (() => unknown) | undefined;

  /**
   * Create a new ExtraButtonComponent instance.
   *
   * @param containerEl The parent element.
   */
  constructor(containerEl: HTMLElement) {
    super();
    this.extraSettingsEl = containerEl.createDiv(
      "clickable-icon extra-setting-button",
    );
    this.extraSettingsEl.addEventListener("click", () => {
      if (!this.disabled) {
        void this.handler?.();
      }
    });
  }

  /**
   * Prevent the user from clicking.
   *
   * @param disabled Whether to prevent it.
   */
  override setDisabled(disabled: boolean): this {
    this.extraSettingsEl.toggleClass("is-disabled", disabled);
    return super.setDisabled(disabled);
  }

  /**
   * Describe the button.
   *
   * @param tooltip The text to show on hover.
   */
  setTooltip(tooltip: string): this {
    setTooltip(this.extraSettingsEl, tooltip);
    return this;
  }

  /**
   * Draw an icon in the button.
   *
   * @param icon The name of the icon.
   */
  setIcon(icon: string): this {
    setIcon(this.extraSettingsEl, icon);
    return this;
  }

  /**
   * Choose what a click does.
   *
   * @param handler The function to call.
   */
  onClick(handler: () => unknown): this {
    this.handler = handler;
    return this;
  }
}

/**
 * Something that holds a value which the user changes.
 *
 * @template T What the user changes, such as a text.
 */
export abstract class ValueComponent<T> extends BaseComponent {
  /**
   * What to do with a new value.
   */
  protected changed: ((value: T) => unknown) | undefined;

  /**
   * Get the value that is shown.
   */
  abstract getValue(): T;

  /**
   * Show a value.
   *
   * @param value The new value.
   */
  abstract setValue(value: T): this;

  /**
   * Choose what to do with a new value.
   *
   * @param callback The function to call.
   */
  onChange(callback: (value: T) => unknown): this {
    this.changed = callback;
    return this;
  }
}

/**
 * A switch. A click on its element toggles it.
 */
export class ToggleComponent extends ValueComponent<boolean> {
  /**
   * The element that the user clicks.
   */
  readonly toggleEl: HTMLElement;

  /**
   * The current value.
   */
  private on = false;

  /**
   * Create a new ToggleComponent instance.
   *
   * @param containerEl The parent element.
   */
  constructor(containerEl: HTMLElement) {
    super();
    this.toggleEl = containerEl.createDiv("checkbox-container");
    this.toggleEl.addEventListener("click", () => this.onClick());
  }

  /**
   * Prevent the user from toggling.
   *
   * @param disabled Whether to prevent it.
   * @returns The switch.
   */
  override setDisabled(disabled: boolean): this {
    this.toggleEl.toggleClass("is-disabled", disabled);
    return super.setDisabled(disabled);
  }

  /**
   * Get the value that is shown.
   *
   * @returns Whether the switch is on.
   */
  getValue(): boolean {
    return this.on;
  }

  /**
   * Turn the switch on or off, and report a change even when code made it.
   *
   * @param on The new value.
   * @returns The switch.
   */
  setValue(on: boolean): this {
    if (this.on !== on) {
      this.on = on;
      this.toggleEl.toggleClass("is-enabled", on);
      void this.changed?.(on);
    }
    return this;
  }

  /**
   * Describe the switch.
   *
   * @param tooltip The text to show on hover.
   * @returns The switch.
   */
  setTooltip(tooltip: string): this {
    setTooltip(this.toggleEl, tooltip);
    return this;
  }

  /**
   * Toggle the switch, as a click does.
   */
  onClick(): void {
    if (!this.disabled) {
      this.setValue(!this.on);
    }
  }
}

/**
 * A field that holds a text. Every keystroke gives an `input` event.
 *
 * @template T The element of the field.
 */
export class AbstractTextComponent<
  T extends HTMLInputElement | HTMLTextAreaElement,
> extends ValueComponent<string> {
  /**
   * Create a new AbstractTextComponent instance.
   *
   * @param inputEl The element that the user types in.
   */
  constructor(readonly inputEl: T) {
    super();
    inputEl.addEventListener("input", () => this.onChanged());
  }

  /**
   * Prevent the user from typing.
   *
   * @param disabled Whether to prevent it.
   * @returns The field.
   */
  override setDisabled(disabled: boolean): this {
    this.inputEl.disabled = disabled;
    return super.setDisabled(disabled);
  }

  /**
   * Get the text of the field.
   */
  getValue(): string {
    return this.inputEl.value;
  }

  /**
   * Set the text of the field, without a change to report.
   *
   * @param value The new text.
   * @returns The field.
   */
  setValue(value: string): this {
    this.inputEl.value = value;
    return this;
  }

  /**
   * Set the hint of the empty field.
   *
   * @param placeholder The hint.
   * @returns The field.
   */
  setPlaceholder(placeholder: string): this {
    this.inputEl.setAttribute("placeholder", placeholder);
    return this;
  }

  /**
   * Report the current text.
   */
  onChanged(): void {
    void this.changed?.(this.inputEl.value);
  }
}

/**
 * A field of one line.
 */
export class TextComponent extends AbstractTextComponent<HTMLInputElement> {
  /**
   * Create a new TextComponent instance.
   *
   * @param containerEl The parent element.
   */
  constructor(containerEl: HTMLElement) {
    super(containerEl.createEl("input", { type: "text" }));
  }
}

/**
 * A field to search in a list.
 */
export class SearchComponent extends AbstractTextComponent<HTMLInputElement> {
  /**
   * Create a new SearchComponent instance.
   *
   * @param containerEl The parent element.
   */
  constructor(containerEl: HTMLElement) {
    super(containerEl.createEl("input", { type: "search" }));
  }
}

/**
 * A field of several lines.
 */
export class TextAreaComponent extends AbstractTextComponent<HTMLTextAreaElement> {
  /**
   * Create a new TextAreaComponent instance.
   *
   * @param containerEl The parent element.
   */
  constructor(containerEl: HTMLElement) {
    super(containerEl.createEl("textarea"));
  }
}

/**
 * A choice between a few values.
 */
export class DropdownComponent extends ValueComponent<string> {
  /**
   * The element that the user changes.
   */
  readonly selectEl: HTMLSelectElement;

  /**
   * Create a new DropdownComponent instance.
   *
   * @param containerEl The parent element.
   */
  constructor(containerEl: HTMLElement) {
    super();
    this.selectEl = containerEl.createEl("select", "dropdown");
    this.selectEl.addEventListener("change", () => {
      void this.changed?.(this.getValue());
    });
  }

  /**
   * Prevent the user from choosing.
   *
   * @param disabled Whether to prevent it.
   * @returns The choice.
   */
  override setDisabled(disabled: boolean): this {
    this.selectEl.disabled = disabled;
    return super.setDisabled(disabled);
  }

  /**
   * Add a value to choose from.
   *
   * @param value The value to store.
   * @param display The text to show.
   * @returns The choice.
   */
  addOption(value: string, display: string): this {
    this.selectEl.createEl("option", { value, text: display });
    return this;
  }

  /**
   * Add several values to choose from.
   *
   * @param options The texts to show, by value.
   * @returns The choice.
   */
  addOptions(options: Record<string, string>): this {
    for (const [value, display] of Object.entries(options)) {
      this.addOption(value, display);
    }
    return this;
  }

  /**
   * Get the value that is chosen.
   */
  getValue(): string {
    return this.selectEl.value;
  }

  /**
   * Choose a value, without a change to report.
   *
   * @param value The new value.
   * @returns The choice.
   */
  setValue(value: string): this {
    this.selectEl.value = value;
    return this;
  }
}

/**
 * A number to choose by sliding.
 */
export class SliderComponent extends ValueComponent<number> {
  /**
   * The element that the user moves.
   */
  readonly sliderEl: HTMLInputElement;

  /**
   * Create a new SliderComponent instance.
   *
   * @param containerEl The parent element.
   */
  constructor(containerEl: HTMLElement) {
    super();
    this.sliderEl = containerEl.createEl("input", { type: "range" });
    this.sliderEl.addEventListener("change", () => {
      void this.changed?.(this.getValue());
    });
  }

  /**
   * Prevent the user from sliding.
   *
   * @param disabled Whether to prevent it.
   */
  override setDisabled(disabled: boolean): this {
    this.sliderEl.disabled = disabled;
    return super.setDisabled(disabled);
  }

  /**
   * Set the values that can be chosen.
   *
   * @param min The smallest value.
   * @param max The largest value.
   * @param step The distance between two values.
   */
  setLimits(
    min: number | null,
    max: number | null,
    step: number | "any",
  ): this {
    this.sliderEl.setAttrs({ min, max, step });
    return this;
  }

  /**
   * Get the value that is chosen.
   *
   * @returns The number.
   */
  getValue(): number {
    return Number(this.sliderEl.value);
  }

  /**
   * Choose a value, and report a change even when code made it.
   *
   * @param value The new number.
   */
  setValue(value: number): this {
    if (this.getValue() !== value) {
      this.sliderEl.value = String(value);
      void this.changed?.(value);
    }
    return this;
  }

  /**
   * Show the value on hover, which the app now always does.
   */
  setDynamicTooltip(): this {
    return this;
  }
}

/**
 * The advance of a long work.
 */
export class ProgressBarComponent extends ValueComponent<number> {
  /**
   * The element whose attribute `data-value` holds the advance.
   */
  readonly progressBar: HTMLElement;

  /**
   * Create a new ProgressBarComponent instance.
   *
   * @param containerEl The parent element.
   */
  constructor(containerEl: HTMLElement) {
    super();
    this.progressBar = containerEl.createDiv("setting-progress-bar");
  }

  /**
   * Get the advance that is shown.
   *
   * @returns A number from 0 to 100.
   */
  getValue(): number {
    return Number(this.progressBar.dataset.value ?? 0);
  }

  /**
   * Show an advance.
   *
   * @param value A number, that is kept from 0 to 100.
   */
  setValue(value: number): this {
    this.progressBar.dataset.value = String(Math.min(Math.max(value, 0), 100));
    return this;
  }
}

/**
 * A choice of a secret of the keychain, by its identifier.
 */
export class SecretComponent extends ValueComponent<string | null> {
  /**
   * The field that holds the identifier.
   */
  readonly inputEl: HTMLInputElement;

  /**
   * Create a new SecretComponent instance.
   *
   * @param app The app that holds the secrets.
   * @param containerEl The parent element.
   */
  constructor(app: App, containerEl: HTMLElement) {
    super();
    void app;
    this.inputEl = containerEl.createEl("input", {
      type: "text",
      cls: "secret-id",
    });
    this.inputEl.addEventListener("change", () => {
      void this.changed?.(this.getValue());
    });
  }

  /**
   * Get the identifier that is chosen.
   *
   * @returns The identifier, or `null` for none.
   */
  getValue(): string | null {
    return this.inputEl.value === "" ? null : this.inputEl.value;
  }

  /**
   * Choose a secret.
   *
   * @param value The identifier.
   * @returns The choice.
   */
  setValue(value: string | null): this {
    this.inputEl.value = value ?? "";
    return this;
  }
}

/**
 * A row with a name, a description and controls.
 */
export class Setting {
  /**
   * The element of the row.
   */
  readonly settingEl: HTMLElement;

  /**
   * The element on the left.
   */
  readonly infoEl: HTMLElement;

  /**
   * The element of the name.
   */
  readonly nameEl: HTMLElement;

  /**
   * The element of the description.
   */
  readonly descEl: HTMLElement;

  /**
   * The element on the right.
   */
  readonly controlEl: HTMLElement;

  /**
   * The element of the error, when there is one.
   */
  errorEl: HTMLElement | null = null;

  /**
   * The controls, in their order.
   */
  components: BaseComponent[] = [];

  /**
   * Create a new Setting instance.
   *
   * @param containerEl The parent element.
   */
  constructor(containerEl: HTMLElement) {
    this.settingEl = containerEl.createDiv("setting-item");
    this.infoEl = this.settingEl.createDiv("setting-item-info");
    this.nameEl = this.infoEl.createDiv("setting-item-name");
    this.descEl = this.infoEl.createDiv("setting-item-description");
    this.controlEl = this.settingEl.createDiv("setting-item-control");
  }

  /**
   * Write what the row is about.
   *
   * @param name The text to show.
   * @returns The row.
   */
  setName(name: string | DocumentFragment): this {
    this.nameEl.setText(name);
    return this;
  }

  /**
   * Set the description.
   *
   * @param desc The text to show.
   * @returns The row.
   */
  setDesc(desc: string | DocumentFragment): this {
    this.descEl.setText(desc);
    return this;
  }

  /**
   * Add a class to the row.
   *
   * @returns The row.
   */
  setClass(cls: string): this {
    this.settingEl.addClass(cls);
    return this;
  }

  /**
   * Describe the row.
   *
   * @param tooltip The text to show on hover.
   * @returns The row.
   */
  setTooltip(tooltip: string): this {
    setTooltip(this.settingEl, tooltip);
    return this;
  }

  /**
   * Turn the row into a title.
   *
   * @returns The row.
   */
  setHeading(): this {
    return this.setClass("setting-item-heading");
  }

  /**
   * Prevent the user from acting on the row.
   *
   * @param disabled Whether to prevent it.
   * @returns The row.
   */
  setDisabled(disabled: boolean): this {
    this.settingEl.toggleClass("is-disabled", disabled);
    for (const component of this.components) {
      component.setDisabled(disabled);
    }
    return this;
  }

  /**
   * Show an error under the row.
   *
   * @param message The error, or `null` to remove it.
   * @returns The row.
   */
  setErrorMessage(message: string | null): this {
    this.errorEl?.detach();
    this.errorEl =
      message === null
        ? null
        : this.infoEl.createDiv({ cls: "setting-item-error", text: message });
    return this;
  }

  /**
   * Add a button.
   *
   * @param setUp What to do with the button.
   * @returns The row.
   */
  addButton(setUp: (component: ButtonComponent) => unknown): this {
    return this.add(new ButtonComponent(this.controlEl), setUp);
  }

  /**
   * Add a small button.
   *
   * @param setUp What to do with the button.
   * @returns The row.
   */
  addExtraButton(setUp: (component: ExtraButtonComponent) => unknown): this {
    return this.add(new ExtraButtonComponent(this.controlEl), setUp);
  }

  /**
   * Add a switch.
   *
   * @param setUp What to do with the switch.
   * @returns The row.
   */
  addToggle(setUp: (component: ToggleComponent) => unknown): this {
    return this.add(new ToggleComponent(this.controlEl), setUp);
  }

  /**
   * Add a field of one line.
   *
   * @param setUp What to do with the field.
   * @returns The row.
   */
  addText(setUp: (component: TextComponent) => unknown): this {
    return this.add(new TextComponent(this.controlEl), setUp);
  }

  /**
   * Add a field to search.
   *
   * @param setUp What to do with the field.
   * @returns The row.
   */
  addSearch(setUp: (component: SearchComponent) => unknown): this {
    return this.add(new SearchComponent(this.controlEl), setUp);
  }

  /**
   * Add a field of several lines.
   *
   * @param setUp What to do with the field.
   * @returns The row.
   */
  addTextArea(setUp: (component: TextAreaComponent) => unknown): this {
    return this.add(new TextAreaComponent(this.controlEl), setUp);
  }

  /**
   * Add a choice.
   *
   * @param setUp What to do with the choice.
   * @returns The row.
   */
  addDropdown(setUp: (component: DropdownComponent) => unknown): this {
    return this.add(new DropdownComponent(this.controlEl), setUp);
  }

  /**
   * Add a slider.
   *
   * @param setUp What to do with the slider.
   * @returns The row.
   */
  addSlider(setUp: (component: SliderComponent) => unknown): this {
    return this.add(new SliderComponent(this.controlEl), setUp);
  }

  /**
   * Add a progress bar.
   *
   * @param setUp What to do with the bar.
   * @returns The row.
   */
  addProgressBar(setUp: (component: ProgressBarComponent) => unknown): this {
    return this.add(new ProgressBarComponent(this.controlEl), setUp);
  }

  /**
   * Add any other component.
   *
   * @template T What the function creates.
   *
   * @param create The function that creates it in the row.
   * @returns The row.
   */
  addComponent<T extends BaseComponent>(create: (el: HTMLElement) => T): this {
    this.components.push(create(this.controlEl));
    return this;
  }

  /**
   * Configure the row in a chain of calls.
   *
   * @param callback What to do with the row.
   * @returns The row.
   */
  then(callback: (setting: this) => unknown): this {
    callback(this);
    return this;
  }

  /**
   * Remove the controls.
   *
   * @returns The row.
   */
  clear(): this {
    this.controlEl.empty();
    this.components = [];
    return this;
  }

  /**
   * Keep a control, then configure it.
   */
  private add<T extends BaseComponent>(
    component: T,
    setUp: (component: T) => unknown,
  ): this {
    this.components.push(component);
    setUp(component);
    return this;
  }
}

/**
 * A list of rows, with an optional title.
 */
export class SettingGroup {
  /**
   * The element of the group.
   */
  readonly groupEl: HTMLElement;

  /**
   * The element of the rows.
   */
  readonly listEl: HTMLElement;

  /**
   * The row of the title.
   */
  private readonly headerEl: HTMLElement;

  /**
   * Create a new SettingGroup instance.
   *
   * @param containerEl The parent element.
   */
  constructor(containerEl: HTMLElement) {
    this.groupEl = containerEl.createDiv("setting-group");
    this.headerEl = this.groupEl.createDiv("setting-group-header");
    this.listEl = this.groupEl.createDiv("setting-items");
  }

  /**
   * Write the title of the window.
   *
   * @param text The text to show.
   */
  setHeading(text: string | DocumentFragment): this {
    this.headerEl.createDiv({ cls: "setting-item-heading", text });
    return this;
  }

  /**
   * Add classes to the group.
   */
  addClass(...classes: string[]): this {
    this.groupEl.addClass(...classes);
    return this;
  }

  /**
   * Add a row.
   *
   * @param setUp What to do with the row.
   */
  addSetting(setUp: (setting: Setting) => void): this {
    setUp(new Setting(this.listEl));
    return this;
  }

  /**
   * Add a small button to the title.
   *
   * @param setUp What to do with the button.
   */
  addExtraButton(setUp: (component: ExtraButtonComponent) => unknown): this {
    setUp(new ExtraButtonComponent(this.headerEl));
    return this;
  }
}

/**
 * Read a condition that may be a function.
 */
function isTrue(
  value: boolean | (() => boolean) | undefined,
  fallback: boolean,
): boolean {
  return typeof value === "function" ? value() : (value ?? fallback);
}

/**
 * A page that opens from a tab of the settings, and draws itself.
 */
export abstract class SettingPage {
  /**
   * The element with the title and the content.
   */
  rootEl = newElement("div", "setting-page");

  /**
   * The element of the title.
   */
  titlebarEl = newElement("div", "setting-page-titlebar");

  /**
   * The element of the content.
   */
  containerEl = newElement("div", "setting-page-content");

  /**
   * What the app writes at the top, next to the way back.
   */
  title = "";

  /**
   * Draw the content.
   */
  abstract display(): void;

  /**
   * Leave the page. A subclass may have more to do.
   */
  hide(): void {
    this.containerEl.empty();
  }
}

/**
 * The page of a plugin in the settings of the app.
 */
export abstract class SettingTab {
  /**
   * What the tab shows, as it was given last.
   */
  settingItems: SettingDefinitionItem[] = [];

  /**
   * The element of the tab, once something asked for it.
   */
  private outer: HTMLElement | undefined;

  /**
   * What to refresh when a value changes.
   */
  private conditions: (() => void)[] = [];

  /**
   * What to run before the rows are drawn again.
   */
  private cleanups: (() => void)[] = [];

  /**
   * Create a new SettingTab instance.
   *
   * @param app The app that shows the tab.
   */
  constructor(readonly app: App) {}

  /**
   * The element of the tab.
   */
  get containerEl(): HTMLElement {
    this.outer ??= newElement("div", "vertical-tab-content");
    return this.outer;
  }

  /**
   * Describe what the tab shows.
   *
   * @returns The rows and groups. A subclass overrides it.
   */
  getSettingDefinitions(): SettingDefinitionItem[] {
    return [];
  }

  /**
   * Get the value of a control.
   */
  abstract getControlValue(key: string): unknown;

  /**
   * Store the value of a control.
   *
   * @param key The key that the definition gave.
   * @param value The new value.
   */
  abstract setControlValue(key: string, value: unknown): void | Promise<void>;

  /**
   * Read the definitions, and draw the tab again.
   */
  update(): void {
    for (const cleanup of this.cleanups.splice(0)) {
      cleanup();
    }
    this.conditions = [];
    this.settingItems = this.getSettingDefinitions();
    this.containerEl.empty();
    this.drawItems(this.settingItems, this.containerEl);
    this.refreshDomState();
  }

  /**
   * Evaluate again what is visible and what is disabled.
   */
  refreshDomState(): void {
    for (const condition of this.conditions) {
      condition();
    }
  }

  /**
   * Leave the tab. A subclass overrides it.
   */
  hide(): void {}

  /**
   * Draw groups, and single rows as a group without a title.
   */
  private drawItems(
    items: SettingDefinitionItem[],
    containerEl: HTMLElement,
  ): void {
    let loose: SettingGroup | undefined;
    for (const item of items) {
      if ("type" in item && item.type !== "page") {
        this.drawGroup(item, containerEl);
        loose = undefined;
      } else {
        loose ??= new SettingGroup(containerEl);
        this.drawRow(item, loose, 0);
      }
    }
  }

  /**
   * Draw a group or a list, with its rows.
   */
  private drawGroup(
    definition: SettingDefinitionGroup | SettingDefinitionList,
    containerEl: HTMLElement,
  ): void {
    const group = new SettingGroup(containerEl);
    if (definition.heading !== undefined) {
      group.setHeading(definition.heading);
    }
    for (const setUp of definition.extraButtons ?? []) {
      group.addExtraButton(setUp as (component: unknown) => unknown);
    }
    const items = definition.items ?? [];
    if (definition.type === "list") {
      const { addItem, emptyState } = definition as SettingDefinitionList;
      if (items.length === 0 && emptyState !== undefined) {
        group.addSetting((row) => {
          row.setName(emptyState);
        });
      }
      if (addItem) {
        group.addExtraButton((button) =>
          button
            .setTooltip(addItem.name)
            .onClick(() => addItem.action(button.extraSettingsEl)),
        );
      }
    }
    items.forEach((item, index) => {
      const row = this.drawRow(item, group, index);
      const { onDelete } = definition as SettingDefinitionList;
      if (onDelete) {
        row.addExtraButton((button) =>
          button.setTooltip("Delete").onClick(() => onDelete(index)),
        );
      }
    });
    this.conditions.push(() =>
      group.groupEl.toggle(isTrue(definition.visible, true)),
    );
  }

  /**
   * Draw a row, or the link to a page with the content of this page.
   */
  private drawRow(
    item: SettingGroupItem,
    group: SettingGroup,
    index: number,
  ): Setting {
    const row = new Setting(group.listEl).setName(item.name);
    if (item.desc !== undefined) {
      row.setDesc(item.desc);
    }
    this.conditions.push(() =>
      row.settingEl.toggle(isTrue(item.visible, true)),
    );
    if ("type" in item) {
      this.drawPage(item, row);
      return row;
    }
    const definition = item as SettingDefinition;
    if (definition.render) {
      const cleanup = definition.render(row as never, group as never);
      if (cleanup) {
        this.cleanups.push(cleanup);
      }
    } else if (definition.action) {
      const { action, disabled } = definition;
      row.settingEl.addEventListener("click", () => {
        if (!isTrue(disabled, false)) {
          action(row.settingEl, index);
        }
      });
      this.conditions.push(() => {
        row.setDisabled(isTrue(disabled, false));
      });
    } else if (definition.control) {
      const { control } = definition;
      this.drawControl(control, row);
      this.conditions.push(() => {
        row.setDisabled(isTrue(control.disabled, false));
      });
    }
    return row;
  }

  /**
   * Draw the link to a page, which a click opens in place of the tab.
   */
  private drawPage(page: SettingDefinitionPage, row: Setting): void {
    const shown =
      typeof page.displayValue === "function"
        ? page.displayValue()
        : page.displayValue;
    if (shown !== undefined) {
      row.controlEl.createDiv({ cls: "setting-item-value", text: shown });
    }
    row.settingEl.addEventListener("click", () => {
      this.containerEl.empty();
      if (page.page) {
        const view = page.page();
        view.display();
        this.containerEl.append(view.containerEl);
        this.cleanups.push(() => view.hide());
      } else {
        this.drawItems(page.items ?? [], this.containerEl);
        this.refreshDomState();
      }
    });
  }

  /**
   * Draw the control of a row, bound to its value.
   */
  private drawControl(
    control: NonNullable<SettingDefinition["control"]>,
    row: Setting,
  ): void {
    const { key } = control;
    const value = this.getControlValue(key) ?? control.defaultValue;
    const validate = control.validate as
      | ((value: unknown) => string | void | Promise<string | void>)
      | undefined;
    const store = async (next: unknown): Promise<void> => {
      const problem = await validate?.(next);
      row.setErrorMessage(problem ? problem : null);
      if (!problem) {
        await this.setControlValue(key, next);
        this.refreshDomState();
      }
    };
    switch (control.type) {
      case "toggle":
        row.addToggle((toggle) =>
          toggle.setValue(value === true).onChange(store),
        );
        return;
      case "dropdown":
        row.addDropdown((dropdown) =>
          dropdown
            .addOptions(control.options)
            .setValue(value as string)
            .onChange(store),
        );
        return;
      case "slider":
        row.addSlider((slider) =>
          slider
            .setLimits(control.min, control.max, control.step)
            .setValue(value as number)
            .onChange(store),
        );
        return;
      case "textarea":
        row.addTextArea((area) =>
          area
            .setPlaceholder(control.placeholder ?? "")
            .setValue((value as string | undefined) ?? "")
            .onChange(store),
        );
        return;
      case "number":
        row.addText((field) => {
          field.setValue(typeof value === "number" ? String(value) : "");
          field.inputEl.setAttribute("type", "number");
          // A number is stored once the user leaves the field.
          field.inputEl.addEventListener("blur", () => {
            const next = Number.parseFloat(field.getValue());
            const { min = -Infinity, max = Infinity } = control;
            if (Number.isNaN(next)) {
              row.setErrorMessage("Enter a valid number.");
            } else if (next < min || next > max) {
              row.setErrorMessage("This number is out of range.");
            } else {
              void store(next);
            }
          });
        });
        return;
      case "secret":
        row.addComponent((el) =>
          new SecretComponent(this.app, el)
            .setValue((value as string | undefined) ?? "")
            .onChange(store),
        );
        return;
      default:
        row.addText((field) =>
          field
            .setPlaceholder(
              "placeholder" in control ? (control.placeholder ?? "") : "",
            )
            .setValue((value as string | undefined) ?? "")
            .onChange(store),
        );
    }
  }
}

/**
 * The settings of a plugin, stored in its `settings` by default.
 */
export abstract class PluginSettingTab extends SettingTab {
  /**
   * Create a new PluginSettingTab instance.
   *
   * @param app The app that shows the tab.
   * @param plugin The plugin that has these settings.
   */
  constructor(
    app: App,
    readonly plugin: Plugin,
  ) {
    super(app);
  }

  /**
   * Get the value of a control.
   *
   * @returns The property of the settings with this name.
   */
  getControlValue(key: string): unknown {
    return (this.plugin.settings as Record<string, unknown> | undefined)?.[key];
  }

  /**
   * Store the value of a control, then every setting.
   *
   * @param key The key that the definition gave.
   * @param value The new value.
   */
  async setControlValue(key: string, value: unknown): Promise<void> {
    (this.plugin.settings as Record<string, unknown>)[key] = value;
    await this.plugin.saveData(this.plugin.settings);
  }
}

/**
 * A window above the app.
 */
export class Modal {
  /**
   * The outer element.
   */
  readonly containerEl: HTMLElement;

  /**
   * The element of the window.
   */
  readonly modalEl: HTMLElement;

  /**
   * The element of the title.
   */
  readonly titleEl: HTMLElement;

  /**
   * The element that a subclass fills.
   */
  readonly contentEl: HTMLElement;

  /**
   * Indicates if the window is shown.
   */
  private isOpen = false;

  /**
   * What to do after the window closed.
   */
  private closed: (() => unknown) | undefined;

  /**
   * Create a new Modal instance.
   *
   * @param app The app under the window.
   */
  constructor(readonly app: App) {
    this.containerEl = newElement("div", "modal-container");
    this.modalEl = this.containerEl.createDiv("modal");
    const closeEl = this.modalEl.createDiv("modal-close-button");
    closeEl.addEventListener("click", () => this.close());
    this.titleEl = this.modalEl.createDiv("modal-title");
    this.contentEl = this.modalEl.createDiv("modal-content");
  }

  /**
   * Show the window.
   */
  open(): void {
    if (!this.isOpen) {
      this.isOpen = true;
      document.body.append(this.containerEl);
      void this.onOpen();
    }
  }

  /**
   * Remove the window.
   */
  close(): void {
    if (this.isOpen) {
      this.isOpen = false;
      this.containerEl.detach();
      this.onClose();
      this.closed?.();
    }
  }

  /**
   * Fill the window. A subclass overrides it.
   */
  onOpen(): Promise<void> | void {
    return undefined;
  }

  /**
   * Clean the window. A subclass overrides it.
   */
  onClose(): void {}

  /**
   * Write the title of the window.
   *
   * @param title The text to show.
   * @returns The window.
   */
  setTitle(title: string): this {
    this.titleEl.setText(title);
    return this;
  }

  /**
   * Fill the window without a subclass.
   *
   * @param content The text or the nodes to show.
   * @returns The window.
   */
  setContent(content: string | DocumentFragment): this {
    this.contentEl.setText(content);
    return this;
  }

  /**
   * Choose what to do after the window closed.
   *
   * @param callback The function to call.
   * @returns The window.
   */
  setCloseCallback(callback: () => unknown): this {
    this.closed = callback;
    return this;
  }
}

/**
 * A button that closes its window, unless its handler returns `true`.
 */
export class ConfirmationButton extends ButtonComponent {
  /**
   * Create a new ConfirmationButton instance.
   *
   * @param containerEl The parent element.
   * @param close The function that closes the window.
   */
  constructor(
    containerEl: HTMLElement,
    private readonly close: () => void,
  ) {
    super(containerEl);
    super.onClick(close);
  }

  /**
   * Choose what a click does before the window closes.
   *
   * @param handler The function to call.
   */
  override onClick(handler: (event: MouseEvent) => unknown): this {
    return super.onClick(async (event) => {
      if (!(await handler(event))) {
        this.close();
      }
    });
  }

  /**
   * Give the focus to the button when the window opens.
   */
  setInitialFocus(): this {
    return this.setClass("mod-initial-focus");
  }

  /**
   * Mark the button as a second choice.
   */
  setSecondary(): this {
    return this.setClass("mod-secondary");
  }

  /**
   * Mark the button as the one that gives up.
   */
  setCancel(): this {
    return this.setClass("mod-cancel");
  }
}

/**
 * A window that asks for a decision.
 */
export class ConfirmationModal extends Modal {
  /**
   * The element of the buttons.
   */
  readonly buttonContainerEl: HTMLElement;

  /**
   * Create a new ConfirmationModal instance.
   *
   * @param app The app under the window.
   */
  constructor(app: App) {
    super(app);
    this.buttonContainerEl = this.modalEl.createDiv("modal-button-container");
  }

  /**
   * Add a class to the window.
   *
   * @returns The window.
   */
  addClass(cls: string): this {
    this.modalEl.addClass(cls);
    return this;
  }

  /**
   * Add a box to tick.
   *
   * @param label The text next to the box.
   * @param callback What to do with its value.
   * @returns The window.
   */
  addCheckbox(label: string, callback: (value: boolean) => unknown): this {
    const labelEl = this.buttonContainerEl.createEl("label", { text: label });
    const input = labelEl.createEl("input", { type: "checkbox" });
    input.addEventListener("change", () => void callback(input.checked));
    return this;
  }

  /**
   * Add a button.
   *
   * @param setUp What to do with the button.
   * @returns The window.
   */
  addButton(setUp: (button: ConfirmationButton) => unknown): this {
    setUp(new ConfirmationButton(this.buttonContainerEl, () => this.close()));
    return this;
  }

  /**
   * Add a button that only closes the window.
   *
   * @returns The window.
   */
  addCancelButton(text = "Cancel"): this {
    return this.addButton((button) => button.setButtonText(text).setCancel());
  }
}

/**
 * A line of a menu.
 */
export class MenuItem {
  /**
   * The text of the line.
   */
  title = "";

  /**
   * The name of the icon.
   */
  icon: string | null = null;

  /**
   * Indicates if the user cannot choose the line.
   */
  disabled = false;

  /**
   * Indicates if the line has a mark.
   */
  checked: boolean | null = null;

  /**
   * The part of the menu that holds the line.
   */
  section = "";

  /**
   * What the line does.
   */
  private handler: ((event: MouseEvent) => unknown) | undefined;

  /**
   * Set the text of the line.
   *
   * @param title The new text.
   * @returns The line.
   */
  setTitle(title: string | DocumentFragment): this {
    this.title = plainText(title);
    return this;
  }

  /**
   * Set the icon of the line.
   *
   * @param icon The name of the icon.
   * @returns The line.
   */
  setIcon(icon: string | null): this {
    this.icon = icon;
    return this;
  }

  /**
   * Set the mark of the line.
   *
   * @param checked Whether the line has a mark.
   * @returns The line.
   */
  setChecked(checked: boolean | null): this {
    this.checked = checked;
    return this;
  }

  /**
   * Prevent the user from choosing the line.
   *
   * @param disabled Whether to prevent it.
   * @returns The line.
   */
  setDisabled(disabled: boolean): this {
    this.disabled = disabled;
    return this;
  }

  /**
   * Mark the line as dangerous, which changes its color only.
   *
   * @returns The line.
   */
  setWarning(): this {
    return this;
  }

  /**
   * Put the line in a part of the menu.
   *
   * @param section The name of the part.
   * @returns The line.
   */
  setSection(section: string): this {
    this.section = section;
    return this;
  }

  /**
   * Choose what the line does.
   *
   * @param handler The function to call.
   * @returns The line.
   */
  onClick(handler: (event: MouseEvent) => unknown): this {
    this.handler = handler;
    return this;
  }

  /**
   * Choose the line, as the user does.
   */
  async choose(): Promise<void> {
    if (!this.disabled) {
      await this.handler?.(new MouseEvent("click"));
    }
  }
}

/**
 * A menu. The last shown one is in `Menu.shown`.
 */
export class Menu extends Component {
  /**
   * The menu that the user sees.
   */
  static shown: Menu | null = null;

  /**
   * The lines, without the separators.
   */
  readonly items: MenuItem[] = [];

  /**
   * What to do when the menu closes.
   */
  private hiding: (() => unknown) | undefined;

  /**
   * Create a menu for the place of an event.
   *
   * @returns The new menu.
   */
  static forEvent(): Menu {
    return new Menu();
  }

  /**
   * Add a line.
   *
   * @param setUp What to do with the line.
   */
  addItem(setUp: (item: MenuItem) => unknown): this {
    const item = new MenuItem();
    this.items.push(item);
    setUp(item);
    return this;
  }

  /**
   * Add a line between two groups, which has no text to look at.
   */
  addSeparator(): this {
    return this;
  }

  /**
   * Find a line by its text.
   *
   * @param title The text of the line.
   * @returns The line, or `undefined`.
   */
  item(title: string): MenuItem | undefined {
    return this.items.find((item) => item.title === title);
  }

  /**
   * Show the menu under the pointer.
   */
  showAtMouseEvent(): this {
    return this.showAtPosition();
  }

  /**
   * Show the menu, unless it is empty.
   */
  showAtPosition(): this {
    Menu.shown = this.items.length > 0 ? this : null;
    return this;
  }

  /**
   * Remove the menu.
   */
  hide(): this {
    if (Menu.shown === this) {
      Menu.shown = null;
      this.hiding?.();
    }
    return this;
  }

  /**
   * Choose what to do when the menu closes.
   *
   * @param callback The function to call.
   */
  onHide(callback: () => unknown): void {
    this.hiding = callback;
  }
}
