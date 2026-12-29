import { Events } from "./obsidian-events.js";
import { Platform } from "./obsidian-platform.js";

/**
 * The way in which the disk fails, at a path and below it.
 *
 * - `read`: a reading is refused.
 * - `write`: a writing is refused, and changes nothing.
 * - `partial`: a writing stops in the middle, as on a full disk.
 * - `trash`: the system trash refuses the file, without an error.
 * - `lost`: nothing answers there anymore, as on a network share that is gone.
 */
export type Fault = "read" | "write" | "partial" | "trash" | "lost";

/**
 * The dates and the size of a file, as Obsidian gives them.
 */
export interface FileStats {
  /**
   * The creation time in milliseconds.
   */
  ctime: number;

  /**
   * The modification time in milliseconds.
   */
  mtime: number;

  /**
   * The length in bytes.
   */
  size: number;
}

/**
 * The dates to give to a written file.
 */
export interface DataWriteOptions {
  /**
   * The creation time in milliseconds.
   */
  ctime?: number;

  /**
   * The modification time in milliseconds.
   */
  mtime?: number;
}

/**
 * The settings of the disk under a vault.
 */
export interface DiskOptions {
  /**
   * Whether two names that differ only by case are the same place.
   */
  ignoreCase?: boolean;
}

/**
 * Something on the disk.
 */
interface Entry {
  /**
   * The path, with the case that the disk has.
   */
  path: string;

  /**
   * The content of a file, or `null` for a folder.
   */
  bytes: Uint8Array | null;

  /**
   * The creation time.
   */
  ctime: number;

  /**
   * The modification time.
   */
  mtime: number;
}

/**
 * Give a path the form that Obsidian uses everywhere.
 *
 * @param path The path to convert.
 * @returns The path in NFC, without useless slashes nor non-breaking spaces.
 */
export function normalizePath(path: string): string {
  const clean = path.replace(/[\\/]+/gu, "/").replace(/^\/+|\/+$/gu, "");
  return (clean === "" ? "/" : clean)
    .replace(/[\u00a0\u202f]/gu, " ")
    .normalize("NFC");
}

/**
 * Get the folder that holds a path.
 *
 * @returns The path of the folder, empty for the root.
 */
function parentOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

/**
 * Get the last segment of a path.
 */
function nameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/**
 * Determine if Obsidian leaves a path out of its index.
 */
function isHidden(path: string): boolean {
  return path.split("/").some((segment) => segment.startsWith("."));
}

/**
 * Copy a content that was given as text or as bytes.
 */
function toBytes(data: string | ArrayBuffer | Uint8Array): Uint8Array {
  return typeof data === "string"
    ? new TextEncoder().encode(data)
    : new Uint8Array(data).slice();
}

/**
 * Build an error of the file system.
 */
function failure(code: string, path: string): Error {
  return Object.assign(new Error(`${code}: the disk refused '${path}'`), {
    code,
  });
}

/**
 * A disk in memory. A test uses it to act as another program: nothing here
 * tells Obsidian that something changed.
 */
export class Disk {
  /**
   * The faults, by path.
   */
  readonly faults = new Map<string, Fault>();

  /**
   * The files and folders, by the place that their path designates.
   */
  private readonly entries = new Map<string, Entry>();

  /**
   * The time of the last change. Two changes never get the same.
   */
  private clock = 1_700_000_000_000;

  /**
   * Create a new Disk instance.
   *
   * @param options The settings to use.
   */
  constructor(private readonly options: DiskOptions = {}) {}

  /**
   * Indicates if two names that differ only by case are the same place.
   */
  get ignoresCase(): boolean {
    return this.options.ignoreCase === true;
  }

  /**
   * Find what is at a path.
   *
   * @param path The place to look at.
   * @returns The entry, or `null` when nothing is there.
   *
   * @throws {Error} When the disk cannot answer.
   */
  find(path: string): Entry | null {
    if (this.fault(path) === "lost") {
      throw failure("EIO", path);
    }
    if (toBytes(nameOf(path)).length > 255) {
      throw failure("ENAMETOOLONG", path);
    }
    for (let up = parentOf(path); up !== ""; up = parentOf(up)) {
      if (this.entries.get(this.place(up))?.bytes) {
        throw failure("ENOTDIR", path);
      }
    }
    return this.entries.get(this.place(path)) ?? null;
  }

  /**
   * List what a folder holds, hidden names included.
   *
   * @param path The folder to list, empty for the root.
   * @returns The entries, folders first come first served.
   *
   * @throws {Error} When there is no such folder.
   */
  children(path: string): Entry[] {
    if (path !== "" && this.find(path)?.bytes !== null) {
      throw failure("ENOENT", path);
    }
    const place = this.place(path);
    return [...this.entries.values()].filter(
      (entry) => this.place(parentOf(entry.path)) === place,
    );
  }

  /**
   * Create or replace a file, and create its folders.
   *
   * @param path The file to write.
   * @param data The new content.
   * @param mtime The modification time, or the current one when absent.
   */
  put(path: string, data: string | Uint8Array, mtime?: number): void {
    this.makeFolder(parentOf(path));
    this.save(path, toBytes(data), mtime === undefined ? {} : { mtime });
  }

  /**
   * Create a folder and its parents, unless they exist.
   *
   * @param path The folder to create, empty for the root.
   */
  makeFolder(path: string): void {
    if (path !== "" && !this.find(path)) {
      this.makeFolder(parentOf(path));
      this.clock += 1;
      this.entries.set(this.place(path), {
        path: this.resolve(path),
        bytes: null,
        ctime: this.clock,
        mtime: this.clock,
      });
    }
  }

  /**
   * Delete a file, or a folder with what it holds.
   *
   * @param path The file or folder to delete.
   */
  drop(path: string): void {
    for (const place of this.below(path)) {
      this.entries.delete(place);
    }
  }

  /**
   * Rename a file, or a folder with what it holds.
   *
   * @param from The current path.
   * @param to The new path.
   */
  rename(from: string, to: string): void {
    const old = this.find(from)!.path;
    const root = this.resolve(to);
    const moved = this.below(from).map((place) => this.entries.get(place)!);
    this.drop(from);
    for (const entry of moved) {
      const path = root + entry.path.slice(old.length);
      this.entries.set(this.place(path), { ...entry, path });
    }
  }

  /**
   * Get the raw content of a file.
   *
   * @param path The file to read.
   * @returns The bytes, or `null` when there is no such file.
   */
  bytes(path: string): Uint8Array | null {
    const entry = this.entries.get(this.place(path));
    return entry?.path === path ? (entry.bytes?.slice() ?? null) : null;
  }

  /**
   * Get the content of a text file.
   *
   * @param path The file to read.
   * @returns The text with its byte order mark, or `null` when there is no
   *   such file.
   */
  text(path: string): string | null {
    const bytes = this.bytes(path);
    return bytes && new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  }

  /**
   * List every path, hidden ones included. A folder ends with a slash.
   *
   * @returns The sorted paths.
   */
  paths(): string[] {
    return [...this.entries.values()]
      .map(({ path, bytes }) => (bytes ? path : `${path}/`))
      .sort();
  }

  /**
   * Write a file as a program does: emptied first, then filled.
   *
   * @param path The file to write.
   * @param bytes The new content.
   * @param options The dates to give.
   * @param kept The number of bytes that are there already, and stay.
   *
   * @throws {Error} When the disk refuses, or stops in the middle.
   */
  save(
    path: string,
    bytes: Uint8Array,
    options: DataWriteOptions = {},
    kept = 0,
  ): void {
    const known = this.find(path);
    const folder = parentOf(path);
    if (folder !== "" && !this.find(folder)) {
      throw failure("ENOENT", path);
    }
    if (known && !known.bytes) {
      throw failure("EISDIR", path);
    }
    const fault = this.fault(path);
    if (fault === "write") {
      throw failure("EACCES", path);
    }
    this.clock += 1;
    const mtime = this.clock;
    this.entries.set(this.place(path), {
      path: known?.path ?? this.resolve(path),
      bytes:
        fault === "partial"
          ? bytes.slice(0, kept + ((bytes.length - kept) >> 1))
          : bytes,
      ctime: options.ctime ?? known?.ctime ?? mtime,
      mtime: (fault === "partial" ? undefined : options.mtime) ?? mtime,
    });
    if (fault === "partial") {
      throw failure("ENOSPC", path);
    }
  }

  /**
   * Get the fault of a path.
   *
   * @param path The path to look at.
   * @returns Its own fault, or the one of a folder above it.
   */
  fault(path: string): Fault | undefined {
    for (let up = path; up !== ""; up = parentOf(up)) {
      const fault = this.faults.get(up);
      if (fault) {
        return fault;
      }
    }
    return undefined;
  }

  /**
   * Get the place that a path designates.
   */
  private place(path: string): string {
    return this.ignoresCase ? path.toLowerCase() : path;
  }

  /**
   * Give a path the case of the parent folders that exist.
   */
  private resolve(path: string): string {
    const folder = parentOf(path);
    if (folder === "") {
      return path;
    }
    const known = this.entries.get(this.place(folder));
    return `${known?.path ?? this.resolve(folder)}/${nameOf(path)}`;
  }

  /**
   * List the places of a path and of what it holds.
   */
  private below(path: string): string[] {
    const root = this.place(path);
    return [...this.entries.keys()].filter(
      (place) => place === root || place.startsWith(`${root}/`),
    );
  }
}

/**
 * A file or folder that Obsidian knows.
 */
export abstract class TAbstractFile {
  /**
   * The path in the vault.
   */
  path = "";

  /**
   * The last segment of the path.
   */
  name = "";

  /**
   * The folder that holds it, or `null` once deleted.
   */
  parent: TFolder | null = null;

  /**
   * Indicates if it is gone. The real app has it too, without a type.
   */
  deleted = false;

  /**
   * Create a new TAbstractFile instance.
   *
   * @param vault The vault that holds it.
   * @param path The path in the vault.
   */
  constructor(
    readonly vault: Vault,
    path: string,
  ) {
    this.setPath(path);
  }

  /**
   * Change the path, and what derives from it.
   *
   * @param path The new path.
   */
  setPath(path: string): void {
    this.path = path;
    this.name = nameOf(path);
  }
}

/**
 * A file that Obsidian knows.
 */
export class TFile extends TAbstractFile {
  /**
   * The dates and the size that Obsidian noted last.
   */
  stat: FileStats = { ctime: 0, mtime: 0, size: 0 };

  /**
   * The name without its extension.
   */
  declare basename: string;

  /**
   * The extension in lower case, without its dot.
   */
  declare extension: string;

  /**
   * The number of writings that Obsidian itself has in progress.
   */
  saving = 0;

  /**
   * Change the path, and what derives from it.
   *
   * @param path The new path.
   */
  override setPath(path: string): void {
    super.setPath(path);
    const dot = this.name.lastIndexOf(".");
    const cut = dot > 0 && dot < this.name.length - 1 ? dot : this.name.length;
    this.basename = this.name.slice(0, cut);
    this.extension = this.name.slice(cut + 1).toLowerCase();
  }
}

/**
 * A folder that Obsidian knows.
 */
export class TFolder extends TAbstractFile {
  /**
   * What the folder holds, hidden files left out.
   */
  children: TAbstractFile[] = [];

  /**
   * Determine if this is the root of the vault.
   *
   * @returns Whether nothing holds this folder.
   */
  isRoot(): boolean {
    return this.path === "/";
  }
}

/**
 * The access of Obsidian to the disk, one operation at a time.
 *
 * Every event of the vault comes from here: the disk is compared with the
 * index after each operation, before its promise resolves.
 */
export class DiskAdapter {
  /**
   * The end of the last operation.
   */
  private last: Promise<unknown> = Promise.resolve();

  /**
   * Create a new DiskAdapter instance.
   *
   * @param disk The disk to use.
   * @param vault The vault to inform.
   */
  constructor(
    readonly disk: Disk,
    private readonly vault: Vault,
  ) {}

  /**
   * Indicates if the adapter knows that its disk ignores case. The mobile one
   * never does.
   */
  private get insensitive(): boolean {
    return this.disk.ignoresCase && Platform.isDesktopApp;
  }

  /**
   * Get the name of the folder of the vault.
   */
  getName(): string {
    return "test-vault";
  }

  /**
   * Determine if something is at a path. An error counts for an absence.
   *
   * @param path The place to look at.
   * @param sensitive Whether the case must match, when the adapter can tell.
   * @returns Whether a file or folder is there.
   */
  exists(path: string, sensitive = false): Promise<boolean> {
    return this.queue(() => this.has(path, sensitive));
  }

  /**
   * Get the nature, the dates and the size of what is at a path.
   *
   * @param path The place to look at.
   * @returns The description, or `null` when nothing is there.
   */
  stat(
    path: string,
  ): Promise<(FileStats & { type: "file" | "folder" }) | null> {
    return this.queue(() => {
      const entry = this.disk.find(path);
      return (
        entry && {
          type: entry.bytes ? ("file" as const) : ("folder" as const),
          ctime: entry.ctime,
          mtime: entry.mtime,
          size: entry.bytes?.length ?? 0,
        }
      );
    });
  }

  /**
   * List what a folder holds, hidden names included.
   *
   * @param path The folder to list, empty or `/` for the root.
   * @returns The full paths.
   */
  list(path: string): Promise<{ files: string[]; folders: string[] }> {
    return this.queue(() => {
      const found = this.disk.children(path === "/" ? "" : path);
      return {
        files: found.filter(({ bytes }) => bytes).map((entry) => entry.path),
        folders: found.filter(({ bytes }) => !bytes).map((entry) => entry.path),
      };
    });
  }

  /**
   * Read a text, its byte order mark included.
   *
   * @param path The file to read.
   * @returns The text, with a replacement for each invalid sequence.
   */
  read(path: string): Promise<string> {
    return this.queue(() => this.textAt(path));
  }

  /**
   * Read the raw content of a file.
   *
   * @param path The file to read.
   * @returns The content.
   */
  readBinary(path: string): Promise<ArrayBuffer> {
    return this.queue(() => this.bytesAt(path).buffer as ArrayBuffer);
  }

  /**
   * Write a text, then inform the vault.
   *
   * @param path The file to write.
   * @param data The new text.
   * @param options The dates to give.
   */
  write(path: string, data: string, options?: DataWriteOptions): Promise<void> {
    return this.queue(() => this.save(path, toBytes(data), options));
  }

  /**
   * Write raw bytes, then inform the vault.
   *
   * @param path The file to write.
   * @param data The new content.
   * @param options The dates to give.
   */
  writeBinary(
    path: string,
    data: ArrayBuffer,
    options?: DataWriteOptions,
  ): Promise<void> {
    return this.queue(() => this.save(path, toBytes(data), options));
  }

  /**
   * Add raw bytes at the end of a file, which is created when it is missing.
   *
   * @param path The file to write.
   * @param data The bytes to add.
   * @param options The dates to give.
   */
  appendBinary(
    path: string,
    data: ArrayBuffer,
    options?: DataWriteOptions,
  ): Promise<void> {
    return this.queue(() => {
      const known = this.disk.find(path)?.bytes ?? new Uint8Array();
      const bytes = new Uint8Array(known.length + data.byteLength);
      bytes.set(known);
      bytes.set(new Uint8Array(data), known.length);
      this.save(path, bytes, options, known.length);
    });
  }

  /**
   * Copy a file, over another one if needed.
   *
   * @param from The file to copy.
   * @param to The path of the copy.
   */
  copy(from: string, to: string): Promise<void> {
    return this.queue(() => this.save(to, this.bytesAt(from)));
  }

  /**
   * Get the address of a file for the web view.
   *
   * @param path The file to show.
   * @returns The address, which ends with the date of the file.
   */
  getResourcePath(path: string): string {
    const mtime = this.disk.find(path)?.mtime ?? 0;
    return `app://test/${encodeURI(path)}?${mtime}`;
  }

  /**
   * Read, change and write a text in one operation.
   *
   * @param path The file to change.
   * @param change The function that gives the new text.
   * @param options The dates to give.
   * @returns The new text. The same text writes nothing.
   */
  process(
    path: string,
    change: (data: string) => string,
    options?: DataWriteOptions,
  ): Promise<string> {
    return this.queue(() => {
      const before = this.textAt(path);
      const after = change(before);
      if (after !== before) {
        this.save(path, toBytes(after), options);
      }
      return after;
    });
  }

  /**
   * Create a folder and its parents.
   *
   * @param path The folder to create.
   */
  mkdir(path: string): Promise<void> {
    return this.queue(() => {
      this.disk.makeFolder(path);
      this.reconcile(path);
    });
  }

  /**
   * Move something to the trash of the system.
   *
   * @param path The file or folder to move.
   * @returns Whether it worked. A failure is not an error.
   */
  trashSystem(path: string): Promise<boolean> {
    return this.queue(() => {
      if (this.disk.fault(path) !== undefined) {
        return false;
      }
      this.disk.drop(path);
      this.reconcile(path);
      return true;
    });
  }

  /**
   * Move something to the `.trash` folder of the vault.
   *
   * @param path The file or folder to move.
   */
  trashLocal(path: string): Promise<void> {
    return this.queue(() => {
      this.disk.makeFolder(".trash");
      let target = `.trash/${nameOf(path)}`;
      for (let count = 2; this.has(target); count += 1) {
        target = `.trash/${count} ${nameOf(path)}`;
      }
      this.disk.rename(path, target);
      this.reconcile(path);
    });
  }

  /**
   * Remove a folder.
   *
   * @param path The folder to remove.
   * @param recursive Whether to remove what it holds. The desktop app fails
   *   without it, even on an empty folder, and the mobile app ignores it.
   *
   * @throws {Error} When the desktop app does not get `recursive`.
   */
  rmdir(path: string, recursive: boolean): Promise<void> {
    return this.queue(() => {
      if (!recursive && Platform.isDesktopApp) {
        throw failure("ERR_FS_EISDIR", path);
      }
      this.disk.drop(path);
      this.reconcile(path);
    });
  }

  /**
   * Remove a file for good.
   *
   * @param path The file to remove.
   */
  remove(path: string): Promise<void> {
    return this.queue(() => {
      this.bytesAt(path);
      this.disk.drop(path);
      this.reconcile(path);
    });
  }

  /**
   * Rename a file, or a folder with what it holds.
   *
   * @param from The current path.
   * @param to The new path.
   *
   * @throws {Error} When the new path is taken.
   */
  rename(from: string, to: string): Promise<void> {
    return this.queue(() => {
      const caseOnly =
        this.insensitive && from.toLowerCase() === to.toLowerCase();
      if (this.has(to) && !caseOnly) {
        throw new Error("Destination file already exists!");
      }
      const folder = parentOf(to);
      if (!this.disk.find(from) || (folder && !this.disk.find(folder))) {
        throw failure("ENOENT", from);
      }
      if (this.disk.fault(from) === "write") {
        throw failure("EACCES", from);
      }
      this.disk.rename(from, to);
      this.vault.onRenamed(from, to);
    });
  }

  /**
   * Look at a path again, as the watcher of the disk does when another
   * program changed it.
   *
   * @param path The path that may have changed.
   */
  notice(path: string): Promise<void> {
    return this.queue(() => this.reconcile(path));
  }

  /**
   * Compare the disk with the index at a path, and give the events.
   *
   * @param path The path that may have changed.
   */
  private reconcile(path: string): void {
    if (path === "" || isHidden(path)) {
      return;
    }
    const folder = parentOf(path);
    if (folder !== "" && !this.vault.getFolderByPath(folder)) {
      this.reconcile(folder);
    }
    let entry: Entry | null = null;
    try {
      entry = this.disk.find(path);
    } catch {
      // What cannot be seen is not in the index.
    }
    if (entry && this.insensitive && nameOf(entry.path) !== nameOf(path)) {
      entry = null;
    }
    if (!entry) {
      this.vault.onGone(path);
    } else if (entry.bytes) {
      const { ctime, mtime, bytes } = entry;
      this.vault.onFile(path, { ctime, mtime, size: bytes.length });
    } else {
      this.vault.onFolder(path);
      for (const child of this.disk.children(path)) {
        this.reconcile(`${path}/${nameOf(child.path)}`);
      }
    }
  }

  /**
   * Compare the whole disk with the index.
   *
   * @returns Once every event was given.
   */
  watch(): Promise<void> {
    return this.queue(() => {
      for (const { path } of this.disk.children("")) {
        this.reconcile(path);
      }
    });
  }

  /**
   * Determine if something is at a path.
   */
  private has(path: string, sensitive = false): boolean {
    try {
      const entry = this.disk.find(path);
      return (
        entry !== null &&
        !(sensitive && this.insensitive && entry.path !== path)
      );
    } catch {
      return false;
    }
  }

  /**
   * Read a file, or fail as the disk does.
   *
   * @throws {Error} When the disk refuses.
   */
  private bytesAt(path: string): Uint8Array {
    const entry = this.disk.find(path);
    if (!entry?.bytes) {
      throw failure(entry ? "EISDIR" : "ENOENT", path);
    }
    if (this.disk.fault(path) === "read") {
      throw failure("EACCES", path);
    }
    return entry.bytes.slice();
  }

  /**
   * Read a file as text.
   */
  private textAt(path: string): string {
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      this.bytesAt(path),
    );
  }

  /**
   * Write a file, and inform the vault even after a failure.
   */
  private save(
    path: string,
    bytes: Uint8Array,
    options?: DataWriteOptions,
    kept?: number,
  ): void {
    try {
      this.disk.save(path, bytes, options, kept);
    } finally {
      this.reconcile(path);
    }
  }

  /**
   * Run an operation once the previous ones ended.
   */
  private queue<T>(operation: () => T): Promise<T> {
    const result = this.last.then(async () => {
      // The real disk always takes time: other code runs meanwhile.
      await Promise.resolve();
      return operation();
    });
    this.last = result.catch(() => undefined);
    return result;
  }
}

/**
 * The files and folders that Obsidian indexes.
 */
export class Vault extends Events {
  /**
   * The access to the disk.
   */
  readonly adapter: DiskAdapter;

  /**
   * The configuration folder.
   */
  readonly configDir = ".obsidian";

  /**
   * The index, by path.
   */
  private readonly index = new Map<string, TAbstractFile>();

  /**
   * The folder that holds everything.
   */
  private readonly root: TFolder;

  /**
   * Create a new Vault instance.
   *
   * @param disk The disk that holds the files.
   */
  constructor(disk: Disk) {
    super();
    this.adapter = new DiskAdapter(disk, this);
    this.root = new TFolder(this, "/");
    this.index.set("/", this.root);
  }

  /**
   * Get what identifies the vault for the user.
   *
   * @returns The name of its folder.
   */
  getName(): string {
    return this.adapter.getName();
  }

  /**
   * Get the folder that holds everything.
   *
   * @returns The root, whose path is `/`.
   */
  getRoot(): TFolder {
    return this.root;
  }

  /**
   * Find a file or folder in the index.
   *
   * @param path The path to look for, exactly.
   * @returns The entry, or `null`.
   */
  getAbstractFileByPath(path: string): TAbstractFile | null {
    return this.index.get(path) ?? null;
  }

  /**
   * Find a file in the index.
   *
   * @param path The path to look for, exactly.
   * @returns The file, or `null`.
   */
  getFileByPath(path: string): TFile | null {
    const found = this.index.get(path);
    return found instanceof TFile ? found : null;
  }

  /**
   * Find a folder in the index.
   *
   * @param path The path to look for, exactly.
   * @returns The folder, or `null`.
   */
  getFolderByPath(path: string): TFolder | null {
    const found = this.index.get(path);
    return found instanceof TFolder ? found : null;
  }

  /**
   * List the files that can be reached from the root.
   *
   * @returns The files, in no particular order.
   */
  getFiles(): TFile[] {
    const files: TFile[] = [];
    const visit = (folder: TFolder): void => {
      for (const child of folder.children) {
        if (child instanceof TFolder) {
          visit(child);
        } else if (child instanceof TFile) {
          files.push(child);
        }
      }
    };
    visit(this.root);
    return files;
  }

  /**
   * List the notes.
   *
   * @returns The files with the extension `md`.
   */
  getMarkdownFiles(): TFile[] {
    return this.getFiles().filter((file) => file.extension === "md");
  }

  /**
   * List the whole index.
   *
   * @returns The files and folders, the root included.
   */
  getAllLoadedFiles(): TAbstractFile[] {
    return [...this.index.values()];
  }

  /**
   * Create a text file.
   *
   * @param path The path of the new file.
   * @param data The text.
   * @param options The dates to give.
   * @returns The file, or `null` for a hidden path, in spite of the type.
   */
  create(
    path: string,
    data: string,
    options?: DataWriteOptions,
  ): Promise<TFile> {
    return this.createBinary(
      path,
      toBytes(data).buffer as ArrayBuffer,
      options,
    );
  }

  /**
   * Create a file. The parent folder must exist.
   *
   * @param path The path of the new file.
   * @param data The content.
   * @param options The dates to give.
   * @returns The file, or `null` for a hidden path, in spite of the type.
   *
   * @throws {Error} When the path is taken or forbidden.
   */
  async createBinary(
    path: string,
    data: ArrayBuffer,
    options?: DataWriteOptions,
  ): Promise<TFile> {
    const clean = normalizePath(path);
    this.checkPath(clean);
    if (await this.adapter.exists(clean)) {
      throw new Error("File already exists.");
    }
    await this.adapter.writeBinary(clean, data, options);
    return this.getFileByPath(clean) as TFile;
  }

  /**
   * Create a folder and its parents.
   *
   * @param path The path of the new folder.
   *
   * @throws {Error} When the path is taken or forbidden.
   */
  async createFolder(path: string): Promise<TFolder> {
    const clean = normalizePath(path);
    this.checkPath(clean);
    if (await this.adapter.exists(clean)) {
      throw new Error("Folder already exists.");
    }
    await this.adapter.mkdir(clean);
    return this.getFolderByPath(clean) as TFolder;
  }

  /**
   * Read a text, without its byte order mark.
   *
   * @param file The file to read.
   * @returns The text.
   */
  async read(file: TFile): Promise<string> {
    return (await this.adapter.read(file.path)).replace(/^\ufeff/u, "");
  }

  /**
   * Read a text for display.
   *
   * @param file The file to read.
   * @returns The text.
   */
  cachedRead(file: TFile): Promise<string> {
    return this.read(file);
  }

  /**
   * Read the raw content of a file.
   *
   * @param file The file to read.
   * @returns The content.
   */
  readBinary(file: TFile): Promise<ArrayBuffer> {
    return this.adapter.readBinary(file.path);
  }

  /**
   * Replace a text.
   *
   * @param file The file to write.
   * @param data The new text.
   * @param options The dates to give.
   */
  modify(file: TFile, data: string, options?: DataWriteOptions): Promise<void> {
    return this.saving(file, () =>
      this.adapter.write(file.path, data, options),
    );
  }

  /**
   * Replace a content.
   *
   * @param file The file to write.
   * @param data The new content.
   * @param options The dates to give.
   */
  modifyBinary(
    file: TFile,
    data: ArrayBuffer,
    options?: DataWriteOptions,
  ): Promise<void> {
    return this.saving(file, () =>
      this.adapter.writeBinary(file.path, data, options),
    );
  }

  /**
   * Read, change and write a text in one operation.
   *
   * @param file The file to change.
   * @param change The function that gives the new text.
   * @param options The dates to give.
   * @returns The new text.
   */
  process(
    file: TFile,
    change: (data: string) => string,
    options?: DataWriteOptions,
  ): Promise<string> {
    return this.saving(file, () =>
      this.adapter.process(file.path, change, options),
    );
  }

  /**
   * Rename a file or folder, and leave the links as they are.
   *
   * @param file The file or folder to rename.
   * @param newPath The new path. Its folder must exist.
   */
  async rename(file: TAbstractFile, newPath: string): Promise<void> {
    const clean = normalizePath(newPath);
    if (file.path !== clean) {
      this.checkPath(clean);
      await this.adapter.rename(file.path, clean);
    }
  }

  /**
   * Delete a file or folder for good.
   *
   * @param file The file or folder to delete.
   * @param force Whether to delete what a folder holds.
   */
  async delete(file: TAbstractFile, force = false): Promise<void> {
    if (file instanceof TFolder) {
      await this.adapter.rmdir(file.path, force);
    } else {
      await this.adapter.remove(file.path);
    }
  }

  /**
   * Move a file or folder to a trash.
   *
   * @param file The file or folder to delete.
   * @param system Whether to try the trash of the system first.
   */
  async trash(file: TAbstractFile, system: boolean): Promise<void> {
    if (!system || !(await this.adapter.trashSystem(file.path))) {
      await this.adapter.trashLocal(file.path);
    }
  }

  /**
   * Fill the index. Every existing file gives a `create` event.
   *
   * @returns Once the index is complete.
   */
  load(): Promise<void> {
    return this.adapter.watch();
  }

  /**
   * Record that a file is on the disk.
   *
   * @param path Where the disk has the file.
   * @param stat Its dates and size. The same ones give no event, whatever the
   *   content is.
   */
  onFile(path: string, stat: FileStats): void {
    const known = this.index.get(path);
    if (known instanceof TFile) {
      const { mtime, size } = known.stat;
      if (mtime !== stat.mtime || size !== stat.size) {
        known.stat = stat;
        this.trigger("modify", known);
      }
      return;
    }
    const file = new TFile(this, path);
    file.stat = stat;
    this.add(file);
  }

  /**
   * Record that a folder is on the disk.
   */
  onFolder(path: string): void {
    if (!this.index.has(path)) {
      this.add(new TFolder(this, path));
    }
  }

  /**
   * Record that nothing is at a path anymore.
   *
   * @param path The path of the file or folder that is gone.
   */
  onGone(path: string): void {
    const gone = [...this.index.keys()].filter((other) =>
      other.startsWith(`${path}/`),
    );
    for (const each of [...gone, path]) {
      const file = this.index.get(each);
      if (file) {
        this.index.delete(each);
        this.detach(file);
        file.deleted = true;
        this.trigger("delete", file);
      }
    }
  }

  /**
   * Record a rename: one event for a folder, then one for each path in it.
   *
   * @param from The old path.
   * @param to The new path.
   */
  onRenamed(from: string, to: string): void {
    const moved = [...this.index.keys()].filter(
      (path) => path === from || path.startsWith(`${from}/`),
    );
    for (const old of moved) {
      const file = this.index.get(old)!;
      const path = to + old.slice(from.length);
      this.detach(file);
      this.index.delete(old);
      file.setPath(path);
      this.index.set(path, file);
      this.attach(file);
      this.trigger("rename", file, old);
    }
  }

  /**
   * Add a new entry to the index.
   */
  private add(file: TAbstractFile): void {
    this.index.set(file.path, file);
    this.attach(file);
    this.trigger("create", file);
  }

  /**
   * Put an entry in its folder. Without one, nothing lists the entry.
   */
  private attach(file: TAbstractFile): void {
    const folder = parentOf(file.path);
    file.parent = folder === "" ? this.root : this.getFolderByPath(folder);
    file.parent?.children.push(file);
  }

  /**
   * Take an entry out of its folder.
   */
  private detach(file: TAbstractFile): void {
    const siblings = file.parent?.children ?? [];
    const index = siblings.indexOf(file);
    if (index !== -1) {
      siblings.splice(index, 1);
    }
    file.parent = null;
  }

  /**
   * Run a writing, during which the open views use what Obsidian writes.
   */
  private async saving<T>(file: TFile, write: () => Promise<T>): Promise<T> {
    file.saving += 1;
    try {
      return await write();
    } finally {
      file.saving -= 1;
    }
  }

  /**
   * Refuse the names that Obsidian refuses.
   *
   * @throws {Error} When a name is not possible.
   */
  private checkPath(path: string): void {
    const forbidden = Platform.isWin
      ? /[*"\\<>:|?]/u
      : Platform.isAndroidApp
        ? /[\\:*?<>"]/u
        : /[\\:]/u;
    if (forbidden.test(path)) {
      throw new Error(
        "File name cannot contain any of the following characters",
      );
    }
    if (Platform.isWin && /[. ]$/u.test(path)) {
      throw new Error("File names cannot end with a dot or a space.");
    }
    if (
      Platform.isWin &&
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.[^.]*)?$/iu.test(nameOf(path))
    ) {
      throw new Error(`File name is forbidden: ${nameOf(path)}`);
    }
  }
}

/**
 * The deletions, as the user configured them.
 */
export class FileManager {
  /**
   * Where a deleted file goes.
   */
  trashOption: "system" | "local" | "none" = "system";

  /**
   * Create a new FileManager instance.
   *
   * @param vault The vault whose files to manage.
   */
  constructor(private readonly vault: Vault) {}

  /**
   * Delete a file or folder in the way that the user chose.
   *
   * @param file The file or folder to delete.
   * @returns Whether it worked, as far as Obsidian knows.
   */
  async trashFile(file: TAbstractFile): Promise<boolean> {
    if (file === this.vault.getRoot()) {
      return false;
    }
    const option =
      this.trashOption === "system" && Platform.isAndroidApp
        ? "local"
        : this.trashOption;
    if (option === "system") {
      return this.vault.adapter.trashSystem(file.path);
    }
    if (option === "local") {
      await this.vault.trash(file, false);
    } else {
      await this.vault.delete(file, true);
    }
    return true;
  }

  /**
   * Rename a file, as the user does in the app.
   *
   * @param file The file or folder to rename.
   * @param newPath The place that it gets.
   */
  renameFile(file: TAbstractFile, newPath: string): Promise<void> {
    return this.vault.rename(file, newPath);
  }
}
