/**
 * An Obsidian in memory, which the tests get in place of the `obsidian`
 * package: this one only has types.
 *
 * The behavior follows what the app does, versions 1.13 to 1.16. In
 * particular, the events of a writing come before its promise resolves, and
 * every existing file gives a `create` event while the app starts.
 */
import { newElement, setIcon, setTooltip } from "./obsidian-dom.js";
import { Component, Events } from "./obsidian-events.js";
import type { PluginSettingTab } from "./obsidian-ui.js";
import { Disk, FileManager, Vault } from "./obsidian-vault.js";
import {
  Workspace,
  type View,
  type WorkspaceLeaf,
} from "./obsidian-workspace.js";

/**
 * The version that the app announces.
 */
export const apiVersion = "1.16.0";

export { setIcon, setTooltip } from "./obsidian-dom.js";
export * from "./obsidian-events.js";
export * from "./obsidian-platform.js";
export * from "./obsidian-ui.js";
export * from "./obsidian-vault.js";
export * from "./obsidian-workspace.js";

/**
 * The secrets of the device, that every plugin of the vault can read.
 */
export class SecretStorage extends Events {
  /**
   * Indicates if the system has a place for secrets.
   */
  available = true;

  /**
   * The secrets, by identifier.
   */
  private readonly secrets = new Map<string, string>();

  /**
   * Store a secret.
   *
   * @param id The identifier: at most 64 lower-case letters, digits, dashes.
   * @param secret The value. There is no way to remove a secret.
   *
   * @throws {Error} When the identifier is not valid, or there is no place.
   */
  setSecret(id: string, secret: string): void {
    if (!this.available) {
      throw new Error("Secure storage is not available.");
    }
    if (!/^[a-z0-9-]{1,64}$/u.test(id)) {
      throw new Error("Invalid secret ID.");
    }
    this.secrets.set(id, secret);
    this.trigger("changed");
  }

  /**
   * Read a secret.
   *
   * @param id The identifier.
   * @returns The value, or `null`.
   */
  getSecret(id: string): string | null {
    return this.secrets.get(id) ?? null;
  }

  /**
   * List the identifiers of the secrets.
   *
   * @returns The identifiers.
   */
  listSecrets(): string[] {
    return [...this.secrets.keys()];
  }
}

/**
 * A command of the palette.
 */
export interface Command {
  /**
   * The identifier. The app adds the one of the plugin before it.
   */
  id: string;

  /**
   * The text of the palette. The app adds the name of the plugin before it.
   */
  name: string;

  /**
   * What the command does.
   */
  callback?: () => unknown;

  /**
   * What the command does, when it is not always possible.
   */
  checkCallback?: (checking: boolean) => boolean | void;
}

/**
 * The parameters of an `obsidian://` link.
 */
export type ObsidianProtocolData = Record<string, string>;

/**
 * What a plugin added to the ribbon.
 */
export interface RibbonIcon {
  /**
   * The name of the icon.
   */
  icon: string;

  /**
   * The tooltip.
   */
  title: string;

  /**
   * The element that the user clicks.
   */
  element: HTMLElement;
}

/**
 * The settings of a simulated app.
 */
export interface AppOptions {
  /**
   * The identifier of the vault on this device.
   */
  appId?: string;

  /**
   * Whether the disk takes two names that differ only by case for the same.
   */
  ignoreCase?: boolean;

  /**
   * The content of the disk before the app starts, by path.
   */
  files?: Record<string, string | Uint8Array>;
}

/**
 * The app. It has no file in its index before `start`.
 */
export class App {
  /**
   * The disk. A test uses it to act as another program.
   */
  readonly disk: Disk;

  /**
   * The files that Obsidian indexes.
   */
  readonly vault: Vault;

  /**
   * The tabs.
   */
  readonly workspace: Workspace;

  /**
   * The deletions, as the user configured them.
   */
  readonly fileManager: FileManager;

  /**
   * The secrets.
   */
  readonly secretStorage = new SecretStorage();

  /**
   * The identifier of the vault on this device. It has no public type.
   */
  readonly appId: string;

  /**
   * The commands, by complete identifier.
   */
  readonly commands = new Map<string, Command>();

  /**
   * The kinds of view, by identifier.
   */
  readonly viewCreators = new Map<string, (leaf: WorkspaceLeaf) => View>();

  /**
   * The handlers of the `obsidian://` links, by action.
   */
  readonly protocolHandlers = new Map<
    string,
    (data: ObsidianProtocolData) => unknown
  >();

  /**
   * The commands of the terminal, by complete identifier.
   */
  readonly cliCommands = new Map<string, CliCommand>();

  /**
   * The pages of settings.
   */
  settingTabs: PluginSettingTab[] = [];

  /**
   * The icons of the ribbon.
   */
  ribbon: RibbonIcon[] = [];

  /**
   * The elements of the status bar.
   */
  statusBar: HTMLElement[] = [];

  /**
   * What the vault keeps on this device, as JSON.
   */
  private readonly local = new Map<string, string>();

  /**
   * Create a new App instance.
   *
   * @param options The settings to use.
   */
  constructor(options: AppOptions = {}) {
    this.appId = options.appId ?? "test-app-id";
    this.disk = new Disk({ ignoreCase: options.ignoreCase ?? false });
    this.vault = new Vault(this.disk);
    this.workspace = new Workspace(this);
    this.fileManager = new FileManager(this.vault);
    this.disk.makeFolder(this.vault.configDir);
    for (const [path, content] of Object.entries(options.files ?? {})) {
      this.disk.put(path, content);
    }
  }

  /**
   * Finish the start: index the disk, then prepare the tabs.
   *
   * A plugin loaded before sees the `create` event of every file.
   */
  async start(): Promise<this> {
    await this.vault.load();
    await this.workspace.finishLayout();
    return this;
  }

  /**
   * Read a value that the vault keeps on this device.
   *
   * @param key The key, which every plugin shares.
   * @returns The value, or `null`.
   */
  loadLocalStorage(key: string): unknown {
    const value = this.local.get(key);
    return value === undefined ? null : JSON.parse(value);
  }

  /**
   * Keep a value on this device.
   *
   * @param key The key, which every plugin shares.
   * @param data The value. Every falsy value removes the key.
   */
  saveLocalStorage(key: string, data: unknown): void {
    if (data) {
      this.local.set(key, JSON.stringify(data));
    } else {
      this.local.delete(key);
    }
  }

  /**
   * Run a command, as the palette does.
   *
   * @param id The complete identifier.
   * @returns Whether the command exists and is possible now.
   */
  runCommand(id: string): boolean {
    const command = this.commands.get(id);
    if (command?.checkCallback) {
      if (command.checkCallback(true) !== true) {
        return false;
      }
      command.checkCallback(false);
      return true;
    }
    void command?.callback?.();
    return command !== undefined;
  }

  /**
   * Run a command of the terminal, as `obsidian <id> name=value` does.
   *
   * @param id The complete identifier.
   * @param parameters What follows it.
   * @returns What the terminal shows.
   *
   * @throws {Error} When the command does not exist, or misses a parameter.
   */
  async runCli(id: string, parameters: CliData = {}): Promise<string> {
    const command = this.cliCommands.get(id);
    if (!command) {
      throw new Error(`Command "${id}" not found.`);
    }
    for (const [name, flag] of Object.entries(command.flags ?? {})) {
      if (flag.required && parameters[name] === undefined) {
        throw new Error(`Missing required parameter: ${name}`);
      }
    }
    return command.handler(parameters);
  }

  /**
   * Open an `obsidian://` link, as the system does.
   *
   * @param action The host of the link.
   * @param data The parameters of the link.
   */
  async openLink(action: string, data: ObsidianProtocolData): Promise<void> {
    await this.protocolHandlers.get(action)?.({ action, ...data });
  }
}

/**
 * The description of a plugin.
 */
export interface PluginManifest {
  /**
   * The identifier.
   */
  id: string;

  /**
   * The name to show.
   */
  name: string;

  /**
   * The number of the release.
   */
  version: string;

  /**
   * The folder of the plugin, in the vault.
   */
  dir: string;
}

/**
 * The manifest that a test plugin gets by default.
 */
export const TEST_MANIFEST: PluginManifest = {
  id: "atproto",
  name: "Sync AT Protocol",
  version: "0.0.0",
  dir: ".obsidian/plugins/atproto",
};

/**
 * The entry point of a plugin. What it adds to the app leaves with it.
 */
export abstract class Plugin extends Component {
  /**
   * The settings. The controls of the declarative settings use it.
   */
  declare settings?: unknown;

  /**
   * Create a new Plugin instance.
   *
   * @param app The app that loads the plugin.
   * @param manifest The description of the plugin.
   */
  constructor(
    readonly app: App,
    readonly manifest: PluginManifest = TEST_MANIFEST,
  ) {
    super();
  }

  /**
   * Read the settings of the plugin.
   *
   * @returns The parsed `data.json`, or `null` when there is none.
   */
  async loadData(): Promise<unknown> {
    const text = this.app.disk.text(`${this.manifest.dir}/data.json`);
    return text === null ? null : JSON.parse(text);
  }

  /**
   * Write the settings of the plugin.
   *
   * @param data The value to write in `data.json`.
   */
  async saveData(data: unknown): Promise<void> {
    this.app.disk.put(
      `${this.manifest.dir}/data.json`,
      JSON.stringify(data, undefined, 2),
    );
  }

  /**
   * Add a command to the palette.
   *
   * @param command The command. The app changes its identifier and its name.
   * @returns The same command.
   */
  addCommand(command: Command): Command {
    command.id = `${this.manifest.id}:${command.id}`;
    command.name = `${this.manifest.name}: ${command.name}`;
    this.app.commands.set(command.id, command);
    this.register(() => this.app.commands.delete(command.id));
    return command;
  }

  /**
   * Add an icon to the ribbon.
   *
   * @param icon The name of the icon.
   * @param title The tooltip.
   * @param callback What a click does.
   * @returns The element of the icon.
   */
  addRibbonIcon(
    icon: string,
    title: string,
    callback: (event: MouseEvent) => unknown,
  ): HTMLElement {
    const element = newElement("div", "clickable-icon side-dock-ribbon-action");
    setIcon(element, icon);
    setTooltip(element, title);
    element.addEventListener("click", callback);
    const entry = { icon, title, element };
    this.app.ribbon.push(entry);
    this.register(() => {
      this.app.ribbon = this.app.ribbon.filter((other) => other !== entry);
    });
    return element;
  }

  /**
   * Add an element to the status bar, which only the desktop app shows.
   *
   * @returns The empty element.
   */
  addStatusBarItem(): HTMLElement {
    const element = newElement("div", "status-bar-item");
    this.app.statusBar.push(element);
    this.register(() => {
      this.app.statusBar = this.app.statusBar.filter(
        (other) => other !== element,
      );
    });
    return element;
  }

  /**
   * Add a page to the settings.
   *
   * @param tab The page.
   */
  addSettingTab(tab: PluginSettingTab): void {
    this.app.settingTabs.push(tab);
    this.register(() => {
      this.app.settingTabs = this.app.settingTabs.filter(
        (other) => other !== tab,
      );
    });
  }

  /**
   * Add a kind of view.
   *
   * @param type The identifier of the kind of view.
   * @param create The function that creates a view in a tab.
   *
   * @throws {Error} When the identifier is taken.
   */
  registerView(type: string, create: (leaf: WorkspaceLeaf) => View): void {
    if (this.app.viewCreators.has(type)) {
      throw new Error(`Attempting to register an existing view type "${type}"`);
    }
    this.app.viewCreators.set(type, create);
    this.register(() => this.app.viewCreators.delete(type));
  }

  /**
   * Handle the `obsidian://` links with an action.
   *
   * @param action The host of the links.
   * @param handler What to do with the parameters.
   *
   * @throws {Error} When something already handles the action.
   */
  registerObsidianProtocolHandler(
    action: string,
    handler: (data: ObsidianProtocolData) => unknown,
  ): void {
    if (this.app.protocolHandlers.has(action)) {
      throw new Error(`Action "${action}" is already registered as a handler.`);
    }
    this.app.protocolHandlers.set(action, handler);
    this.register(() => this.app.protocolHandlers.delete(action));
  }

  /**
   * Add a command to the terminal.
   *
   * @param id The complete identifier.
   * @param description The explanation that the help shows.
   * @param flags The parameters, by name.
   * @param handler What to run, which gives the text to show.
   *
   * @throws {Error} When something already has the identifier.
   */
  registerCliHandler(
    id: string,
    description: string,
    flags: CliFlags | null,
    handler: CliHandler,
  ): void {
    if (this.app.cliCommands.has(id)) {
      throw new Error(`Command "${id}" is already registered as a handler.`);
    }
    this.app.cliCommands.set(id, { description, flags, handler });
    this.register(() => this.app.cliCommands.delete(id));
  }
}

/**
 * The parameters of a command of the terminal.
 */
export type CliData = Record<string, string>;

/**
 * The description of these parameters, by name.
 */
export type CliFlags = Record<
  string,
  { value?: string; description: string; required?: boolean }
>;

/**
 * What a command of the terminal runs.
 */
export type CliHandler = (parameters: CliData) => string | Promise<string>;

/**
 * A command of the terminal.
 */
export interface CliCommand {
  /**
   * The explanation that the help shows.
   */
  description: string;

  /**
   * The parameters, by name.
   */
  flags: CliFlags | null;

  /**
   * What gives the text to show.
   */
  handler: CliHandler;
}

/**
 * A request, as `requestUrl` takes it.
 */
export interface RequestUrlParam {
  /**
   * The address.
   */
  url: string;

  /**
   * The method, `GET` when absent.
   */
  method?: string;

  /**
   * The media type of the body.
   */
  contentType?: string;

  /**
   * The body. Anything else than these two types is not sent, in silence.
   */
  body?: string | ArrayBuffer;

  /**
   * The metadata to send, by header name.
   */
  headers?: Record<string, string>;

  /**
   * Whether a status of 400 or more is an error, which is the default.
   */
  throw?: boolean;
}

/**
 * An answer, as `requestUrl` gives it.
 */
export interface RequestUrlResponse {
  /**
   * The HTTP status.
   */
  status: number;

  /**
   * The headers, with lower-case names.
   */
  headers: Record<string, string>;

  /**
   * The raw body.
   */
  arrayBuffer: ArrayBuffer;

  /**
   * The body as text.
   */
  text: string;

  /**
   * The parsed body. Reading it throws when the body is not JSON.
   */
  json: unknown;
}

/**
 * The network of the test. Nothing leaves without an answer set here.
 */
export const network: {
  /**
   * The requests, oldest first.
   */
  requests: RequestUrlParam[];

  /**
   * Give the answer to a request.
   */
  answer: (
    request: RequestUrlParam,
  ) => RequestUrlResponse | Promise<RequestUrlResponse>;
} = {
  requests: [],
  answer: (request) => {
    throw new Error(`net::ERR_INTERNET_DISCONNECTED: ${request.url}`);
  },
};

/**
 * Build an answer of the network.
 *
 * @param status The HTTP status.
 * @param body The body: a text, bytes, or a value to turn into JSON.
 * @param headers The metadata, by header name.
 * @returns The answer.
 */
export function response(
  status: number,
  body: unknown = "",
  headers: Record<string, string> = {},
): RequestUrlResponse {
  const bytes =
    body instanceof Uint8Array
      ? body.slice()
      : new TextEncoder().encode(
          typeof body === "string" ? body : JSON.stringify(body),
        );
  return {
    status,
    headers,
    arrayBuffer: bytes.buffer,
    get text() {
      return new TextDecoder().decode(bytes);
    },
    get json(): unknown {
      return JSON.parse(this.text) as unknown;
    },
  };
}

/**
 * Send a request, without the limits that a web page has.
 *
 * @param request The request, or its address.
 * @returns The answer.
 *
 * @throws {Error} When the network fails, or on a status of 400 or more.
 */
export async function requestUrl(
  request: RequestUrlParam | string,
): Promise<RequestUrlResponse> {
  const { body, ...rest } =
    typeof request === "string" ? { url: request } : request;
  const sent: RequestUrlParam =
    typeof body === "string" || body instanceof ArrayBuffer
      ? { ...rest, body }
      : rest;
  network.requests.push(sent);
  const answer = await network.answer(sent);
  if (answer.status >= 400 && sent.throw !== false) {
    throw Object.assign(new Error(`Request failed, status ${answer.status}`), {
      status: answer.status,
      headers: answer.headers,
    });
  }
  return answer;
}
