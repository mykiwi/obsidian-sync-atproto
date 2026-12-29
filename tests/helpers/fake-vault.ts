import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type {
  DiskEvent,
  DiskResult,
  FileStat,
  OpenFile,
  PartialFiles,
  VaultFile,
  VaultIO,
} from "../../src/core/contracts.js";
import { nameProblem } from "../../src/core/format/paths.js";
import { around, type Hook } from "./hook.js";

/**
 * The name of an operating system, for its rules about file names.
 */
type System = Parameters<typeof nameProblem>[1];

/**
 * The way in which the disk fails on a path.
 *
 * `read` makes the readings throw, `write` refuses every change, and `partial`
 * stops a writing in the middle, as a full disk does.
 */
export type Fault = "read" | "write" | "partial";

/**
 * A file on the disk. Every change of its content makes a new object.
 */
interface DiskFile {
  /**
   * The path, with the case that the disk has.
   */
  readonly path: string;

  /**
   * The content.
   */
  readonly bytes: Uint8Array;

  /**
   * The modification time.
   */
  readonly mtime: number;
}

/**
 * The settings of a fake vault.
 */
export interface FakeVaultOptions {
  /**
   * The clock of the disk. Without it, two writes never get the same time.
   */
  now?: () => number;

  /**
   * Whether two paths that differ only by case are the same place.
   */
  ignoreCase?: boolean;

  /**
   * The hook to call around every asynchronous method.
   */
  hook?: Hook;

  /**
   * The system whose rules apply to file names, or none when absent.
   */
  system?: System;

  /**
   * The precision of the modification times, in milliseconds.
   */
  granularity?: number;
}

/**
 * Compute the fingerprint of a content.
 *
 * @param bytes The content.
 * @returns The SHA-256, lower-case hex.
 */
function hashOf(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

/**
 * Join two contents.
 *
 * @param first The beginning.
 * @param second What follows.
 * @returns A new array.
 */
function joined(first: Uint8Array, second: Uint8Array): Uint8Array {
  const both = new Uint8Array(first.length + second.length);
  both.set(first);
  both.set(second, first.length);
  return both;
}

/**
 * Get the folder that holds a path.
 *
 * @param path The path of a file or folder.
 * @returns The path of the folder, empty for the root.
 */
function parentOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

/**
 * Determine if Obsidian leaves a path out of its index.
 *
 * @param path The path to look at.
 * @returns Whether one of its segments starts with a dot.
 */
function isOutOfIndex(path: string): boolean {
  return path.split("/").some((segment) => segment.startsWith("."));
}

/**
 * Get the size and date of a file.
 *
 * @param file The file to describe.
 * @returns The size and date.
 */
function statOf(file: DiskFile): FileStat {
  return { size: file.bytes.length, mtime: file.mtime };
}

/**
 * A vault in memory, with the rules of a disk under Obsidian.
 *
 * The methods of `VaultIO` belong to the engine and call the hook. The other
 * ones are what the user does: they are immediate and never call it.
 */
export class FakeVault implements VaultIO {
  /**
   * The listener of the renames and deletions made by the user.
   */
  onEvent: ((event: DiskEvent) => void) | undefined;

  /**
   * The faults of the disk, by exact path.
   */
  readonly faults = new Map<string, Fault>();

  /**
   * The large files that the engine is receiving. The fault of the path
   * `partials` concerns all of them.
   */
  readonly partials: PartialFiles = {
    list: () =>
      around(this.options.hook, "partials.list", () => [
        ...this.received.keys(),
      ]),
    open: (name) =>
      around(this.options.hook, "partials.open", () =>
        this.received.has(name)
          ? this.reading(() => this.received.get(name))
          : null,
      ),
    append: (name, bytes) =>
      around(this.options.hook, "partials.append", async () => {
        if (this.faults.has("partials")) {
          throw new Error("ENOSPC: no space left on device");
        }
        const before = this.received.get(name) ?? new Uint8Array();
        const content = bytes.slice();
        const half = content.subarray(0, content.length >> 1);
        this.received.set(name, joined(before, half));
        await this.options.hook?.({
          method: "partials.append",
          when: "during",
        });
        this.received.set(name, joined(before, content));
      }),
    remove: (name) =>
      around(this.options.hook, "partials.remove", () => {
        this.received.delete(name);
      }),
  };

  /**
   * The files in the trash, oldest first.
   */
  readonly trash: { path: string; bytes: Uint8Array; mtime: number }[] = [];

  /**
   * The files, by the place that their path designates.
   */
  private readonly files = new Map<string, DiskFile>();

  /**
   * The paths of the folders, by the place that they designate.
   */
  private readonly folders = new Map<string, string>();

  /**
   * The contents of the partial files, by name.
   */
  private readonly received = new Map<string, Uint8Array>();

  /**
   * The files that only a cloud service holds, by place.
   */
  private readonly evicted = new Map<string, DiskFile>();

  /**
   * The last date given by the clock of the disk.
   */
  private lastTime = 0;

  /**
   * The settings.
   */
  private readonly options: FakeVaultOptions;

  /**
   * Create a new FakeVault instance.
   *
   * @param options The settings to use.
   */
  constructor(options: FakeVaultOptions = {}) {
    this.options = options;
  }

  // --- The engine ------------------------------------------------------------

  /**
   * List every file that Obsidian indexes.
   *
   * @returns The files, in no particular order.
   */
  list(): Promise<VaultFile[]> {
    return around(this.options.hook, "list", () =>
      [...this.files.values()]
        .filter((file) => !isOutOfIndex(file.path))
        .map((file) => ({ path: file.path, ...statOf(file) })),
    );
  }

  /**
   * Get the size and date of a file.
   *
   * @param path The file to look at.
   * @returns The size and date, or `null` when there is no such file.
   */
  stat(path: string): Promise<FileStat | null> {
    return around(this.options.hook, "stat", () => {
      const file = this.files.get(this.place(path));
      return file ? statOf(file) : null;
    });
  }

  /**
   * Read the raw bytes of a file.
   *
   * @param path The file to read.
   * @returns The bytes, or `null` when there is no such file.
   *
   * @throws {Error} When the disk refuses to read it.
   */
  read(path: string): Promise<Uint8Array | null> {
    return around(this.options.hook, "read", () => {
      const file = this.files.get(this.place(path));
      if (file && this.faults.get(file.path) === "read") {
        throw new Error(`EACCES: permission denied, open '${file.path}'`);
      }
      return file?.bytes.slice() ?? null;
    });
  }

  /**
   * Open a file, whose pieces are read from what the disk has at that time.
   *
   * @param path The file to read.
   * @returns The file, or `null` when there is no such file.
   *
   * @throws {Error} When the disk refuses to read it.
   */
  open(path: string): Promise<OpenFile | null> {
    return around(this.options.hook, "open", () => {
      const place = this.place(path);
      const read = (): Uint8Array | undefined => {
        const file = this.files.get(place);
        if (file && this.faults.get(file.path) === "read") {
          throw new Error(`EACCES: permission denied, open '${file.path}'`);
        }
        return file?.bytes;
      };
      return read() ? this.reading(read) : null;
    });
  }

  /**
   * Determine if the disk has something at a path.
   *
   * @param path The place to look at.
   * @returns Whether a file or folder exists there.
   */
  exists(path: string): Promise<boolean> {
    return around(this.options.hook, "exists", () => this.isTaken(path));
  }

  /**
   * Determine if a cloud service holds a file that is not on this device.
   *
   * @param path The file that may be elsewhere.
   * @returns Whether a placeholder stands for the file.
   */
  isPlaceholder(path: string): Promise<boolean> {
    return around(this.options.hook, "isPlaceholder", () =>
      this.evicted.has(this.place(path)),
    );
  }

  /**
   * Create or replace a file, then read it back.
   *
   * The file is emptied, then half written, then complete, with a call of the
   * hook at each of the two intermediate states: a throw there leaves the file
   * as it is. A change made by the user meanwhile wins over the writing.
   *
   * @param path The file to write.
   * @param bytes The new content.
   * @param expected The content expected there, or `null` for an absence.
   * @param mtime The modification time to give, when known.
   * @returns The result, `done` only when the new content was read back.
   */
  write(
    path: string,
    bytes: Uint8Array,
    expected: string | null,
    mtime?: number,
  ): Promise<DiskResult> {
    const content = bytes.slice();
    return around(
      this.options.hook,
      "write",
      () =>
        this.mismatch(path, expected) ??
        this.obstacle(path) ??
        this.fill("write", path, content, mtime),
    );
  }

  /**
   * Create or replace a file with a received one.
   *
   * A new file appears at once. A replacement goes through the same states as
   * a writing.
   *
   * @param name The name of the received file.
   * @param hash The SHA-256 of its content.
   * @param path The file to write.
   * @param expected The content expected there, or `null` for an absence.
   * @param mtime The modification time to give, when known.
   * @param onStart What to do once everything was checked, before the disk
   *   changes.
   * @returns The result, `done` only when the disk has the new content.
   */
  adopt(
    name: string,
    hash: string,
    path: string,
    expected: string | null,
    mtime?: number,
    onStart?: () => Promise<void>,
  ): Promise<DiskResult> {
    return around(this.options.hook, "adopt", async () => {
      const content = this.received.get(name);
      if (!content || hashOf(content) !== hash) {
        this.received.delete(name);
        return failed("The received file is damaged.");
      }
      const refuse = (): DiskResult | null =>
        this.mismatch(path, expected) ?? this.obstacle(path);
      const refusal = refuse();
      if (refusal) {
        return refusal;
      }
      await onStart?.();
      const late = refuse();
      if (late) {
        return late;
      }
      if (expected === null) {
        const actual = this.resolve(path);
        this.makeFolders(parentOf(actual));
        this.received.delete(name);
        this.save(actual, content, mtime);
        return this.readBack(this.place(path), content);
      }
      const result = await this.fill("adopt", path, content, mtime);
      if (result.done) {
        this.received.delete(name);
      }
      return result;
    });
  }

  /**
   * Move a file to a free path.
   *
   * @param from The current path.
   * @param to The new path.
   * @param expected The content expected at the current path.
   * @returns The result, `changed` also when the new path is taken.
   */
  move(from: string, to: string, expected: string): Promise<DiskResult> {
    return around(this.options.hook, "move", () => {
      const refusal = this.mismatch(from, expected);
      if (refusal) {
        return refusal;
      }
      const source = this.place(from);
      if (this.place(to) !== source && this.isTaken(to)) {
        return { done: false, reason: "changed", detail: "The path is taken." };
      }
      const obstacle = this.obstacle(from) ?? this.obstacle(to);
      if (obstacle) {
        return obstacle;
      }
      const file = this.files.get(source) as DiskFile;
      this.files.delete(source);
      const moved = { ...file, path: this.resolve(to) };
      this.makeFolders(parentOf(moved.path));
      this.files.set(this.place(to), moved);
      this.removeEmptied(parentOf(file.path));
      return { done: true, stat: statOf(moved) };
    });
  }

  /**
   * Move a file to the trash.
   *
   * @param path The file to delete.
   * @param expected The content expected there.
   * @returns The result, `done` only when the path is free afterwards.
   */
  remove(path: string, expected: string): Promise<DiskResult> {
    return around(this.options.hook, "remove", () => {
      const refusal = this.mismatch(path, expected);
      if (refusal) {
        return refusal;
      }
      const place = this.place(path);
      const file = this.files.get(place) as DiskFile;
      if (this.faults.get(file.path) === "write") {
        return failed("The file is still there.");
      }
      this.files.delete(place);
      this.trash.push(file);
      this.removeEmptied(parentOf(file.path));
      return { done: true, stat: null };
    });
  }

  /**
   * Get the path that this disk would use, given the case of its folders.
   *
   * @param path The path of a version.
   * @returns The same path, with the case of the existing parent folders.
   */
  localPath(path: string): Promise<string> {
    return around(this.options.hook, "localPath", () => this.resolve(path));
  }

  /**
   * Find a file whose path differs only by case.
   *
   * @param path The path to compare, exactly as the disk would have it.
   * @returns The existing path, or `null` when there is none, or when this
   *   disk tells the two paths apart.
   */
  caseClash(path: string): Promise<string | null> {
    return around(this.options.hook, "caseClash", () => {
      const existing = this.files.get(this.place(path))?.path;
      return existing === undefined || existing === path ? null : existing;
    });
  }

  /**
   * Explain why a file name is impossible on this system.
   *
   * @param path The path of a version.
   * @returns The reason, or `null` when the name is possible.
   */
  nameProblem(path: string): string | null {
    const { system } = this.options;
    return system ? nameProblem(path, system) : null;
  }

  // --- The user --------------------------------------------------------------

  /**
   * Create or modify a file, as the editor or another program does.
   *
   * @param path The file to write.
   * @param content The bytes, or a text to encode.
   * @param mtime The modification time, or the current one when absent.
   *
   * @throws {Error} When a folder is there, or a file stands for a folder.
   */
  put(path: string, content: Uint8Array | string, mtime?: number): void {
    const place = this.place(path);
    if (this.folders.has(place)) {
      throw new Error(`EISDIR: illegal operation on a directory: ${path}`);
    }
    const actual = this.files.get(place)?.path ?? this.resolve(path);
    this.makeFolders(parentOf(actual));
    const bytes =
      typeof content === "string"
        ? new TextEncoder().encode(content)
        : content.slice();
    this.save(actual, bytes, mtime);
  }

  /**
   * Get the content of a file.
   *
   * @param path The file to read.
   * @returns The bytes, or `null` when there is no such file.
   */
  bytes(path: string): Uint8Array | null {
    return this.files.get(this.place(path))?.bytes.slice() ?? null;
  }

  /**
   * Get the modification time of a file.
   *
   * @param path The file to look at.
   * @returns The time that the disk gives, or `null` when there is no such file.
   */
  dateOf(path: string): number | null {
    return this.files.get(this.place(path))?.mtime ?? null;
  }

  /**
   * Get the content of a text file, its byte order mark included.
   *
   * @param path The file to read.
   * @returns The text, or `null` when there is no such file.
   */
  text(path: string): string | null {
    const bytes = this.bytes(path);
    return bytes && new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  }

  /**
   * Create a folder and its parents.
   *
   * @param path The folder to create.
   *
   * @throws {Error} When a file is in the way.
   */
  makeFolder(path: string): void {
    this.makeFolders(this.resolve(path));
  }

  /**
   * Delete a file, or a folder with what it contains, to the trash.
   *
   * @param path The file or folder to delete.
   *
   * @throws {Error} When there is nothing at this path.
   */
  delete(path: string): void {
    const gone = this.demand(path);
    for (const [place, file] of gone) {
      this.files.delete(place);
      this.trash.push(file);
    }
    const root = this.place(path);
    for (const place of [...this.folders.keys()]) {
      if (place === root || place.startsWith(`${root}/`)) {
        this.folders.delete(place);
      }
    }
    for (const [, file] of gone) {
      this.onEvent?.({ kind: "delete", path: file.path });
    }
  }

  /**
   * Rename a file, or a folder with what it contains.
   *
   * @param from The current path.
   * @param to The new path.
   *
   * @throws {Error} When there is nothing to rename, or the new path is taken.
   */
  rename(from: string, to: string): void {
    const moving = this.demand(from);
    const source = this.place(from);
    const target = this.place(to);
    if (target.startsWith(`${source}/`)) {
      throw new Error(`EINVAL: invalid argument: ${to}`);
    }
    if (target !== source && this.isTaken(to)) {
      throw new Error("Destination file already exists!");
    }
    const folder = this.folders.get(source);
    const old = folder ?? (this.files.get(source) as DiskFile).path;
    const root = this.resolve(to);
    this.makeFolders(parentOf(root));
    const below = [...this.folders].filter(
      ([place]) => place === source || place.startsWith(`${source}/`),
    );
    for (const [place] of below) {
      this.folders.delete(place);
    }
    for (const [, path] of below) {
      const renamed = root + path.slice(old.length);
      this.folders.set(this.place(renamed), renamed);
    }
    for (const [place] of moving) {
      this.files.delete(place);
    }
    const events: DiskEvent[] = moving.map(([, file]) => {
      const path = root + file.path.slice(old.length);
      this.files.set(this.place(path), { ...file, path });
      return { kind: "rename", from: file.path, to: path };
    });
    for (const event of events) {
      this.onEvent?.(event);
    }
  }

  /**
   * Take the last deleted file with this path out of the trash.
   *
   * It comes back with its old date, and Obsidian announces no rename.
   *
   * @param path The path that the file had.
   *
   * @throws {Error} When the trash has no such file, or the path is taken.
   */
  restore(path: string): void {
    const at = this.trash.map((file) => file.path).lastIndexOf(path);
    const file = this.trash[at];
    if (!file || this.isTaken(path)) {
      throw new Error(`Cannot restore: ${path}`);
    }
    this.trash.splice(at, 1);
    this.put(path, file.bytes, file.mtime);
  }

  /**
   * Let the cloud service take a file away from this device.
   *
   * @param path The file to take away.
   *
   * @throws {Error} When there is no such file.
   */
  evict(path: string): void {
    const place = this.place(path);
    const file = this.files.get(place);
    if (!file) {
      throw new Error(`ENOENT: no such file: ${path}`);
    }
    this.files.delete(place);
    this.evicted.set(place, file);
  }

  /**
   * Let the cloud service bring a file back.
   *
   * @param path The file to bring back.
   *
   * @throws {Error} When the service does not hold it, or the path is taken.
   */
  download(path: string): void {
    const place = this.place(path);
    const file = this.evicted.get(place);
    if (!file || this.isTaken(path)) {
      throw new Error(`Cannot download: ${path}`);
    }
    this.evicted.delete(place);
    this.put(path, file.bytes, file.mtime);
  }

  /**
   * Get the fingerprint of every file that Obsidian indexes.
   *
   * @returns The SHA-256 by path, in the order of the paths.
   */
  snapshot(): Map<string, string> {
    return new Map(
      [...this.files.values()]
        .filter((file) => !isOutOfIndex(file.path))
        .sort((a, b) => (a.path < b.path ? -1 : 1))
        .map((file) => [file.path, hashOf(file.bytes)]),
    );
  }

  // --- The disk --------------------------------------------------------------

  /**
   * Write a content, with a call of the hook at each intermediate state.
   *
   * @param method The method to announce to the hook.
   * @param path The file to write.
   * @param content The new content.
   * @param mtime The modification time to give, when known.
   * @returns The result.
   */
  private async fill(
    method: string,
    path: string,
    content: Uint8Array,
    mtime: number | undefined,
  ): Promise<DiskResult> {
    const place = this.place(path);
    const actual = this.files.get(place)?.path ?? this.resolve(path);
    this.makeFolders(parentOf(actual));
    const half = content.subarray(0, content.length >> 1);
    for (const partial of [content.subarray(0, 0), half]) {
      const file = this.save(actual, partial);
      await this.options.hook?.({ method, when: "during" });
      if (this.files.get(place) !== file) {
        return this.readBack(place, content);
      }
    }
    if (this.faults.get(actual) === "partial") {
      return failed("ENOSPC: no space left on device");
    }
    this.save(actual, content, mtime);
    return this.readBack(place, content);
  }

  /**
   * Open a content that may change between two pieces.
   *
   * @param look The function that gives the content of now.
   * @returns The file, with the size of now.
   */
  private reading(look: () => Uint8Array | undefined): OpenFile {
    return {
      size: look()!.length,
      read: (at, length) =>
        around(this.options.hook, "readPiece", () => {
          const bytes = look();
          if (!bytes || at + length > bytes.length) {
            throw new Error("The file ends too early.");
          }
          return bytes.slice(at, at + length);
        }),
      close: () => Promise.resolve(),
    };
  }

  /**
   * Get the place that a path designates on this disk.
   *
   * @param path The path to look at.
   * @returns The path itself, or a form without case.
   */
  private place(path: string): string {
    return this.options.ignoreCase ? path.toLowerCase() : path;
  }

  /**
   * Determine if there is a file or a folder at a path.
   *
   * @param path The path to look at.
   * @returns Whether the path is taken.
   */
  private isTaken(path: string): boolean {
    const place = this.place(path);
    return this.files.has(place) || this.folders.has(place);
  }

  /**
   * Give a path the case of the parent folders that exist.
   *
   * @param path The path to convert.
   * @returns The path that the disk would have.
   */
  private resolve(path: string): string {
    let folder = "";
    for (const segment of path.split("/").slice(0, -1)) {
      const next = folder ? `${folder}/${segment}` : segment;
      folder = this.folders.get(this.place(next)) ?? next;
    }
    const name = path.slice(path.lastIndexOf("/") + 1);
    return folder ? `${folder}/${name}` : name;
  }

  /**
   * Create a folder and its parents, when they do not exist.
   *
   * @param path The path that the disk would have, empty for the root.
   *
   * @throws {Error} When a file is in the way.
   */
  private makeFolders(path: string): void {
    if (path === "") {
      return;
    }
    this.makeFolders(parentOf(path));
    const place = this.place(path);
    if (this.files.has(place)) {
      throw new Error(`ENOTDIR: not a directory: ${path}`);
    }
    if (!this.folders.has(place)) {
      this.folders.set(place, path);
    }
  }

  /**
   * Remove a folder that the engine emptied, then its parents.
   *
   * @param path The folder that lost a file.
   */
  private removeEmptied(path: string): void {
    const place = this.place(path);
    const inside = (other: string) => other.startsWith(`${place}/`);
    if (
      path === "" ||
      [...this.files.keys()].some(inside) ||
      [...this.folders.keys()].some(inside)
    ) {
      return;
    }
    this.folders.delete(place);
    this.removeEmptied(parentOf(path));
  }

  /**
   * Store a content at once.
   *
   * @param path The path that the disk would have.
   * @param bytes The content.
   * @param mtime The modification time, or the current one when absent.
   * @returns The new state of the file.
   */
  private save(path: string, bytes: Uint8Array, mtime?: number): DiskFile {
    const step = this.options.granularity ?? 1;
    const time = Math.floor((mtime ?? this.time()) / step) * step;
    const file = { path, bytes: bytes.slice(), mtime: time };
    this.files.set(this.place(path), file);
    return file;
  }

  /**
   * Get the date of a change.
   *
   * @returns The time of the given clock, or one that never repeats.
   */
  private time(): number {
    const { now, granularity = 1 } = this.options;
    if (now) {
      return now();
    }
    // Two edits of the same size in one tick would look like none, by chance.
    this.lastTime = Math.max(this.lastTime + granularity, Date.now());
    return this.lastTime;
  }

  /**
   * Compare what a path holds with an expectation.
   *
   * @param path The path to look at.
   * @param expected The content expected there, or `null` for an absence.
   * @returns The refusal, or `null` when the expectation is met.
   */
  private mismatch(path: string, expected: string | null): DiskResult | null {
    const file = this.files.get(this.place(path));
    if (expected === null) {
      return this.isTaken(path) ? { done: false, reason: "changed" } : null;
    }
    if (!file) {
      return { done: false, reason: "absent" };
    }
    return hashOf(file.bytes) === expected
      ? null
      : { done: false, reason: "changed" };
  }

  /**
   * Find what prevents a change at a path.
   *
   * @param path The path to change.
   * @returns The failure, or `null` when the change is possible.
   */
  private obstacle(path: string): DiskResult | null {
    const actual = this.files.get(this.place(path))?.path ?? this.resolve(path);
    if (this.faults.get(actual) === "write") {
      return failed("EACCES: permission denied");
    }
    const problem = this.nameProblem(path);
    if (problem !== null) {
      return failed(problem);
    }
    for (let up = parentOf(actual); up !== ""; up = parentOf(up)) {
      if (this.files.has(this.place(up))) {
        return failed(`ENOTDIR: not a directory: ${up}`);
      }
    }
    return null;
  }

  /**
   * Compare a written file with the content that it should have.
   *
   * @param place The place of the file.
   * @param content The content that was written.
   * @returns The result of the writing.
   */
  private readBack(place: string, content: Uint8Array): DiskResult {
    const file = this.files.get(place);
    if (!file) {
      return { done: false, reason: "absent" };
    }
    return hashOf(file.bytes) === hashOf(content)
      ? { done: true, stat: statOf(file) }
      : { done: false, reason: "changed" };
  }

  /**
   * Get the files that a path designates.
   *
   * @param path The path of a file or folder.
   * @returns The file, or the files below the folder, by place.
   *
   * @throws {Error} When there is nothing at this path.
   */
  private demand(path: string): [string, DiskFile][] {
    const root = this.place(path);
    if (!this.isTaken(path)) {
      throw new Error(`ENOENT: no such file or directory: ${path}`);
    }
    const file = this.files.get(root);
    return file
      ? [[root, file]]
      : [...this.files].filter(([place]) => place.startsWith(`${root}/`));
  }
}

/**
 * Give the result of an operation that the disk refused.
 *
 * @param detail The message of the disk.
 * @returns The result.
 */
function failed(detail: string): DiskResult {
  return { done: false, reason: "failed", detail };
}
