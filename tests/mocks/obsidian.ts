/**
 * The Obsidian API surface used by the tests.
 *
 * The real module is a type-only package; tests import this file instead.
 */

/**
 * A file entry in the in-memory vault.
 */
export class TFile {
  /**
   * The vault-relative path of the file.
   */
  path: string;

  /**
   * Create a new file entry instance.
   *
   * @param path The vault-relative path of the file.
   */
  constructor(path: string) {
    this.path = path;
  }
}

/**
 * A folder entry in the in-memory vault.
 */
export class TFolder {
  /**
   * The vault-relative path of the folder.
   */
  path: string;

  /**
   * Create a new folder entry instance.
   *
   * @param path The vault-relative path of the folder.
   */
  constructor(path: string) {
    this.path = path;
  }
}

/**
 * A vault event recorded by the in-memory vault.
 */
export type VaultEvent =
  | { type: "create"; file: TFile }
  | { type: "modify"; file: TFile }
  | { type: "delete"; file: TFile }
  | { type: "rename"; file: TFile; oldPath: string };

/**
 * The in-memory vault used by the tests.
 *
 * It reproduces the event rules of the real vault: `create` and `modify`
 * fire before the `await` of the write resolves.
 */
export class FakeVault {
  /**
   * The files, keyed by vault-relative path.
   */
  files = new Map<string, Uint8Array>();

  /**
   * The recorded vault events.
   */
  events: VaultEvent[] = [];

  /**
   * Create a file and record a `create` event.
   *
   * @param path The vault-relative path of the file.
   * @param content The bytes to store.
   * @returns The file entry.
   */
  async create(path: string, content: Uint8Array): Promise<TFile> {
    this.files.set(path, content);
    const file = new TFile(path);
    this.events.push({ type: "create", file });
    return file;
  }

  /**
   * Modify a file and record a `modify` event.
   *
   * @param file The file entry to modify.
   * @param content The bytes to store.
   */
  async modify(file: TFile, content: Uint8Array): Promise<void> {
    this.files.set(file.path, content);
    this.events.push({ type: "modify", file });
  }

  /**
   * Read the raw bytes of a file.
   *
   * @param file The file entry to read.
   * @returns The stored bytes.
   *
   * @throws {Error} When the file does not exist.
   */
  async readBinary(file: TFile): Promise<ArrayBuffer> {
    const bytes = this.files.get(file.path);
    if (bytes === undefined) {
      throw new Error(`No such file: ${file.path}`);
    }
    return bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
  }

  /**
   * Determine if a path exists in the vault.
   *
   * @param path The vault-relative path to test.
   * @returns Whether the path exists.
   */
  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }

  /**
   * Delete a file and record a `delete` event.
   *
   * @param path The vault-relative path of the file.
   */
  async delete(path: string): Promise<void> {
    this.files.delete(path);
    this.events.push({ type: "delete", file: new TFile(path) });
  }

  /**
   * Rename a file and record a `rename` event.
   *
   * @param file The file entry to rename.
   * @param newPath The new vault-relative path.
   * @returns The renamed file entry.
   */
  async rename(file: TFile, newPath: string): Promise<TFile> {
    const bytes = this.files.get(file.path);
    this.files.delete(file.path);
    if (bytes !== undefined) {
      this.files.set(newPath, bytes);
    }
    const renamed = new TFile(newPath);
    this.events.push({ type: "rename", file: renamed, oldPath: file.path });
    return renamed;
  }
}

/**
 * The plugin base class for the tests.
 */
export class Plugin {
  /**
   * The app instance.
   */
  app: unknown;

  /**
   * Load the settings.
   *
   * @returns The settings data.
   */
  async loadData(): Promise<unknown> {
    return {};
  }

  /**
   * Add a setting tab.
   *
   * @param tab The tab to add.
   */
  addSettingTab(tab: unknown): void {
    void tab;
  }

  /**
   * Add a command.
   *
   * @param command The command to add.
   */
  addCommand(command: unknown): void {
    void command;
  }
}

/**
 * The settings tab base class for the tests.
 */
export class SettingTab {
  /**
   * The app instance.
   */
  app: unknown;

  /**
   * The container element handle.
   */
  containerEl = {
    /**
     * Create an element.
     *
     * @param tag The tag to create.
     * @param options The creation options.
     * @returns The element created.
     */
    createEl(tag: string, options: unknown): unknown {
      void tag;
      void options;
      return {};
    },
  };
}
