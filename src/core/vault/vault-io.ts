import { TFile, type App } from "obsidian";
import type { EngineVault } from "../sync/engine.js";

/**
 * The Obsidian vault adapter.
 */
export class ObsidianVaultIO implements EngineVault {
  /**
   * The Obsidian app instance.
   */
  readonly app: App;

  /**
   * Create a new vault adapter instance.
   *
   * @param app The Obsidian app to use.
   */
  constructor(app: App) {
    this.app = app;
  }

  /**
   * List the tracked files.
   *
   * @returns The vault-relative paths.
   */
  async list(): Promise<string[]> {
    return this.app.vault
      .getFiles()
      .filter((file) => !file.path.startsWith(`${this.app.vault.configDir}/`))
      .map((file) => file.path);
  }

  /**
   * Read the raw bytes of a file.
   *
   * @param path The vault-relative path.
   * @returns The bytes.
   *
   * @throws {Error} When the file is absent.
   */
  async read(path: string): Promise<Uint8Array> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      throw new Error(`No such file: ${path}`);
    }
    const buffer = await this.app.vault.readBinary(file);
    return new Uint8Array(buffer);
  }

  /**
   * Write a file.
   *
   * @param path The vault-relative path.
   * @param bytes The bytes to write.
   */
  async write(path: string, bytes: Uint8Array): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) {
      await this.app.vault.modifyBinary(file, bytes.buffer as ArrayBuffer);
      return;
    }
    await this.app.vault.createBinary(path, bytes.buffer as ArrayBuffer);
  }

  /**
   * Delete a file.
   *
   * @param path The vault-relative path.
   */
  async remove(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file) {
      await this.app.fileManager.trashFile(file);
    }
  }

  /**
   * Determine if a path exists.
   *
   * @param path The vault-relative path.
   * @returns Whether the path exists.
   */
  async exists(path: string): Promise<boolean> {
    return this.app.vault.getAbstractFileByPath(path) !== null;
  }
}

/**
 * The sync cadence.
 */
export const CADENCE = {
  /**
   * The delay after a modification, in seconds.
   */
  afterEdit: 10,

  /**
   * The delay for the active note, in seconds.
   */
  activeNote: 30,

  /**
   * The maximum delay for the active note, in seconds.
   */
  activeNoteMax: 180,

  /**
   * The polling interval, in seconds.
   */
  poll: 30,

  /**
   * The maximum idle polling, in seconds.
   */
  pollMax: 300,
} as const;
