import {
  Platform,
  TextFileView,
  TFile,
  TFolder,
  type App,
  type DataWriteOptions,
  type Stat,
  type TAbstractFile,
} from "obsidian";
import type {
  DiskResult,
  FileStat,
  OpenFile,
  VaultFile,
  VaultIO,
} from "../core/contracts.js";
import { utf8 } from "../core/crypto/bytes.js";
import { contentHash } from "../core/format/commit.js";
import {
  isCompressible,
  isHidden,
  MOVE_SUFFIX,
  nameProblem,
  pathProblem,
} from "../core/format/paths.js";
import {
  eachPiece,
  type Fingerprint,
  RunningHash,
  WHOLE_LIMIT,
} from "../core/sync/pieces.js";
import { OwnEvents } from "./events.js";
import { type FetchLocal, HeldFile, LargeFiles } from "./large-files.js";

/**
 * The largest text that is replaced at once, in bytes.
 *
 * An editor shows what a file has at each step of its replacement, and saves
 * it: a text that is not whole must never be there. It holds the text anyway.
 */
const TEXT_LIMIT = 64 * 1024 * 1024;

/**
 * The result of an operation that did not happen.
 */
type Refusal = Extract<DiskResult, { done: false }>;

/**
 * A file whose content is the expected one.
 */
interface Held {
  /**
   * The entry of the file in the index of Obsidian.
   */
  file: TFile;

  /**
   * The size and the date that it had when it was compared.
   */
  stat: FileStat;

  /**
   * The content that was compared, or `null` for a large one.
   */
  bytes: Uint8Array | null;
}

/**
 * The settings of the access to a vault.
 */
export interface VaultOptions {
  /**
   * The folder of the large files that are being received, out of the sight of
   * Obsidian.
   */
  partials: string;

  /**
   * The largest file that is held as a whole in memory.
   */
  wholeLimit?: number;

  /**
   * The function that asks the web view for a file of the vault.
   */
  fetchLocal?: FetchLocal;
}

/**
 * The codes of the errors that say that a path leads nowhere.
 */
const ABSENCE_CODES: unknown[] = ["ENOENT", "ENOTDIR", "ENAMETOOLONG"];

/**
 * The files of the vault, through the API of Obsidian.
 *
 * Every operation that changes a file first saves what an editor holds, then
 * reads the disk again, so that no work of the user is overwritten.
 */
export class ObsidianVaultIO implements VaultIO {
  /**
   * The events that the operations of this object cause.
   */
  readonly own = new OwnEvents();

  /**
   * The large files that are being received.
   */
  readonly partials: LargeFiles;

  /**
   * The largest file that is held as a whole in memory.
   */
  private readonly wholeLimit: number;

  /**
   * Create a new Obsidian vault instance.
   *
   * @param app The app that shows the vault.
   * @param options The settings to use.
   */
  constructor(
    private readonly app: App,
    options: VaultOptions,
  ) {
    this.wholeLimit = options.wholeLimit ?? WHOLE_LIMIT;
    this.partials = new LargeFiles(
      app.vault.adapter,
      options.partials,
      // `requestUrl` only knows the network, and not the files of the vault.
      options.fetchLocal ?? ((url, init) => window.fetch(url, init)),
    );
  }

  /**
   * List every file that Obsidian indexes.
   *
   * @returns The files, in no particular order.
   */
  async list(): Promise<VaultFile[]> {
    return this.app.vault.getFiles().map(({ path, stat }) => ({
      path,
      size: stat.size,
      mtime: stat.mtime,
    }));
  }

  /**
   * Get the size and date of a file.
   *
   * @param path The file to look at.
   * @returns The size and date, or `null` when there is no such file.
   *
   * @throws {Error} When the disk refuses to answer.
   */
  async stat(path: string): Promise<FileStat | null> {
    const found = await this.look(path);
    return found?.type === "file"
      ? { size: found.size, mtime: found.mtime }
      : null;
  }

  /**
   * Read the raw bytes of a file.
   *
   * @param path The file to read.
   * @returns The bytes, or `null` when there is no such file.
   *
   * @throws {Error} When the disk refuses to read it.
   */
  async read(path: string): Promise<Uint8Array | null> {
    if (isOutside(path)) {
      return null;
    }
    try {
      return new Uint8Array(await this.app.vault.adapter.readBinary(path));
    } catch (error) {
      if ((await this.stat(path)) === null) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Open a file, to read it without holding a large one as a whole.
   *
   * @param path The file to read.
   * @returns The file, or `null` when there is no such file.
   *
   * @throws {Error} When the disk refuses to read it.
   */
  async open(path: string): Promise<OpenFile | null> {
    const stat = await this.stat(path);
    if (!stat || stat.size <= this.wholeLimit) {
      const bytes = await this.read(path);
      return bytes && new HeldFile(bytes);
    }
    try {
      return await this.partials.openAt(path, stat.size);
    } catch (error) {
      if ((await this.stat(path)) === null) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Determine if the disk itself has something at a path.
   *
   * @param path The place to look at.
   * @returns Whether a file or folder exists there, and also `true` when the
   *   disk cannot tell: an absence would pass for a deletion.
   */
  async exists(path: string): Promise<boolean> {
    if (isOutside(path)) {
      return false;
    }
    try {
      // The adapter alone takes every error for an absence.
      return (
        (await this.look(path)) !== null ||
        (await this.app.vault.adapter.exists(path))
      );
    } catch {
      return true;
    }
  }

  /**
   * Determine if iCloud holds a file that is not on this device.
   *
   * @param path The file that may be elsewhere.
   * @returns Whether a placeholder stands for the file.
   */
  async isPlaceholder(path: string): Promise<boolean> {
    const name = path.lastIndexOf("/") + 1;
    return this.app.vault.adapter.exists(
      `${path.slice(0, name)}.${path.slice(name)}.icloud`,
    );
  }

  /**
   * Create or replace a file, then read it back.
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
    return this.attempt(path, () =>
      expected === null
        ? this.create(path, bytes, mtime)
        : this.replace(path, bytes, expected, mtime),
    );
  }

  /**
   * Create or replace a file with a received one, then read it back.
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
    onStart = async (): Promise<void> => {},
  ): Promise<DiskResult> {
    return this.attempt(path, async () => {
      const hidden = this.partials.pathOf(name);
      const source = await this.stat(hidden);
      const received = await this.digest(hidden);
      if (!source || received?.hash !== hash) {
        await this.partials.remove(name);
        return refused("failed", "The received file was damaged on the disk.");
      }
      if (expected === null) {
        await onStart();
        return this.settle(hidden, { ...source, hash }, path, mtime);
      }
      let result: DiskResult;
      if (received.size <= this.limitOf(path)) {
        const bytes = await this.app.vault.adapter.readBinary(hidden);
        await onStart();
        result = await this.replace(
          path,
          new Uint8Array(bytes),
          expected,
          mtime,
        );
      } else {
        result = await this.pour(name, hash, path, expected, mtime, onStart);
      }
      if (result.done) {
        await this.partials.remove(name);
      }
      return result;
    });
  }

  /**
   * Move a file to a free path.
   *
   * The links to the file in the other notes stay as they are: each device
   * would rewrite them, and the notes would change everywhere.
   *
   * @param from The current path.
   * @param to The new path.
   * @param expected The content expected at the current path.
   * @returns The result, `changed` also when the new path is taken.
   */
  move(from: string, to: string, expected: string): Promise<DiskResult> {
    return this.attempt(to, async () => {
      const held = await this.hold(from, expected);
      if ("done" in held) {
        return held;
      }
      const local = await this.localPath(to);
      if (local === from) {
        return this.readBack(from, expected);
      }
      const samePlace = (await this.caseClash(local)) === from;
      if (!samePlace && (await this.exists(local))) {
        return refused("changed", "The path is taken.");
      }
      await this.makeFolder(parentOf(local));
      try {
        await this.rename(held.file, local);
      } catch (error) {
        if (!samePlace) {
          throw error;
        }
        // The mobile app does not know that its disk ignores case: it takes
        // the file for another one that already has the new name.
        await this.renameInTwoSteps(held.file, local);
      }
      const result = await this.readBack(local, expected);
      if (result.done) {
        await this.removeEmptied(parentOf(from));
      }
      return result;
    });
  }

  /**
   * Move a file to the trash that the user chose.
   *
   * @param path The file to delete.
   * @param expected The content expected there.
   * @returns The result, `done` only when the path is free afterwards.
   */
  async remove(path: string, expected: string): Promise<DiskResult> {
    try {
      const held = await this.hold(path, expected);
      if ("done" in held) {
        return held;
      }
      // The answer says nothing useful: only the disk tells what happened.
      await this.own.during({ kind: "delete", path }, () =>
        this.app.fileManager.trashFile(held.file),
      );
      if (await this.exists(path)) {
        return refused("failed", "Obsidian could not move it to the trash.");
      }
      await this.removeEmptied(parentOf(path));
      return { done: true, stat: null };
    } catch (error) {
      return refused("failed", messageOf(error));
    }
  }

  /**
   * Get the path that this disk would use, given the case of its folders.
   *
   * @param path The path of a version.
   * @returns The same path, with the case of the existing parent folders.
   */
  async localPath(path: string): Promise<string> {
    const segments = path.split("/");
    const name = segments.pop()!;
    let folder = "";
    for (const segment of segments) {
      const wanted = join(folder, segment);
      const known =
        this.app.vault.getFolderByPath(wanted) ?? (await this.twinOf(wanted));
      folder = known instanceof TFolder ? known.path : wanted;
    }
    return join(folder, name);
  }

  /**
   * Find a file whose path differs only by case.
   *
   * @param path The path to compare, exactly as the disk would have it.
   * @returns The existing path, or `null` when there is none, or when this
   *   file system tells the two paths apart.
   */
  async caseClash(path: string): Promise<string | null> {
    const local = await this.localPath(path);
    const found =
      this.app.vault.getFileByPath(local) ?? (await this.twinOf(local));
    return found instanceof TFile && found.path !== path ? found.path : null;
  }

  /**
   * Explain why a file name is impossible on this system.
   *
   * @param path The path of a version.
   * @returns The reason, or `null` when the name is possible.
   */
  nameProblem(path: string): string | null {
    if (Platform.isAndroidApp) {
      return nameProblem(path, "android");
    }
    if (Platform.isIosApp || Platform.isMacOS) {
      return nameProblem(path, "apple");
    }
    return nameProblem(path, Platform.isWin ? "windows" : "linux");
  }

  /**
   * Run an operation that gives a path to a file.
   *
   * @param path The path that the file gets.
   * @param work The operation to run.
   * @returns The result of the operation, a failure when it threw.
   */
  private async attempt(
    path: string,
    work: () => Promise<DiskResult>,
  ): Promise<DiskResult> {
    const problem =
      pathProblem(path) ??
      this.nameProblem(path) ??
      (isHidden(path, this.app.vault.configDir)
        ? "Obsidian does not manage hidden files."
        : null);
    if (problem !== null) {
      return refused("failed", problem);
    }
    try {
      return await work();
    } catch (error) {
      return refused("failed", messageOf(error));
    }
  }

  /**
   * Create a file where nothing is expected.
   *
   * @param path The path of the version.
   * @param bytes The content.
   * @param mtime The modification time to give, when known.
   * @returns The result.
   */
  private async create(
    path: string,
    bytes: Uint8Array,
    mtime: number | undefined,
  ): Promise<DiskResult> {
    const local = await this.localPath(path);
    if (await this.exists(local)) {
      return refused("changed", "The path is taken.");
    }
    await this.makeFolder(parentOf(local));
    await this.own.during({ kind: "write", path: local }, () =>
      this.app.vault.createBinary(local, bufferOf(bytes), datedAt(mtime)),
    );
    return this.readBack(local, await contentHash(bytes));
  }

  /**
   * Give its place in the vault to a hidden file, whose content was read back.
   *
   * @param hidden The path of the hidden file.
   * @param source The SHA-256 of its content, with its size and date.
   * @param path The path of the version.
   * @param mtime The modification time to give, when known.
   * @returns The result.
   */
  private async settle(
    hidden: string,
    source: FileStat & { hash: string },
    path: string,
    mtime: number | undefined,
  ): Promise<DiskResult> {
    const { adapter } = this.app.vault;
    const local = await this.localPath(path);
    if (await this.exists(local)) {
      return refused("changed", "The path is taken.");
    }
    await this.makeFolder(parentOf(local));
    const event = { kind: "write", path: local } as const;
    let isMoved = true;
    await this.own.during(event, async () => {
      try {
        await adapter.rename(hidden, local);
      } catch (error) {
        if (await this.exists(local)) {
          throw error;
        }
        // The configuration folder may be a link to another disk.
        isMoved = false;
        await adapter.copy(hidden, local);
      }
    });
    // Another program may take or change the file as soon as it is there.
    const arrived = await this.stat(local);
    if (!arrived) {
      return refused("absent");
    }
    const isSteady = !isMoved || isSame(arrived, source);
    // Obsidian does not follow a file that leaves a hidden folder. Adding
    // nothing to it makes Obsidian look, and gives the date.
    await this.own.during(event, () =>
      adapter.appendBinary(
        local,
        new ArrayBuffer(0),
        datedAt(isSteady ? mtime : undefined),
      ),
    );
    if (!isMoved) {
      const result = await this.readBack(local, source.hash);
      if (result.done) {
        await adapter.remove(hidden);
      }
      return result;
    }
    const stat = await this.stat(local);
    if (stat?.size === 0) {
      // The file left just before: adding nothing created an empty one.
      await this.own.during({ kind: "delete", path: local }, () =>
        adapter.remove(local),
      );
      return refused("absent");
    }
    if (!stat) {
      return refused("absent");
    }
    if (!isSteady || stat.size !== source.size) {
      return refused("changed");
    }
    // A file that Obsidian does not list would pass for a deleted one.
    return this.app.vault.getFileByPath(local)
      ? { done: true, stat }
      : refused("failed", "Obsidian does not see the file.");
  }

  /**
   * Write a received file over another one, piece by piece.
   *
   * After a crash, the file is the beginning of the new content, and the
   * received file is still whole.
   *
   * @param name The name of the received file.
   * @param hash The SHA-256 of its content.
   * @param path The file to write.
   * @param expected The content expected there.
   * @param mtime The modification time to give, when known.
   * @param onStart What to do once everything was checked.
   * @returns The result.
   *
   * @throws {Error} When the disk refuses.
   */
  private async pour(
    name: string,
    hash: string,
    path: string,
    expected: string,
    mtime: number | undefined,
    onStart: () => Promise<void>,
  ): Promise<DiskResult> {
    const { vault } = this.app;
    const event = { kind: "write", path } as const;
    const source = await this.partials.open(name);
    if (!source) {
      return refused("failed", "The received file is gone.");
    }
    try {
      const held = await this.hold(path, expected);
      if ("done" in held) {
        return held;
      }
      const { file } = held;
      await onStart();
      let isAlone = true;
      await eachPiece(source, this.wholeLimit, async (bytes, at) => {
        // Adding to a file that is gone would create another one.
        const now = await this.stat(path);
        isAlone &&= at === 0 ? isSame(now, held.stat) : now?.size === at;
        if (!isAlone) {
          return;
        }
        const isLast = at + bytes.length === source.size;
        const options = datedAt(isLast ? mtime : undefined);
        const data = bufferOf(bytes);
        await this.own.during(event, () =>
          at === 0
            ? vault.modifyBinary(file, data, options)
            : vault.adapter.appendBinary(path, data, options),
        );
        if (at > 0) {
          isAlone = !(await this.dropFragment(path, bytes));
        }
      });
      return isAlone ? await this.readBack(path, hash) : refused("changed");
    } finally {
      await source.close();
    }
  }

  /**
   * Delete a file that only has the last piece that was added.
   *
   * The file to complete was renamed or deleted just before: the piece created
   * another one, which would pass for a new file of the user.
   *
   * @param path The file to look at.
   * @param piece The piece that was added.
   * @returns Whether there was such a file.
   */
  private async dropFragment(
    path: string,
    piece: Uint8Array,
  ): Promise<boolean> {
    if ((await this.stat(path))?.size !== piece.length) {
      return false;
    }
    const found = await this.digest(path);
    if (found?.hash !== (await contentHash(piece))) {
      return false;
    }
    await this.own.during({ kind: "delete", path }, () =>
      this.app.vault.adapter.remove(path),
    );
    return true;
  }

  /**
   * Get the size up to which the content of a file is held as a whole.
   *
   * @param path The path of the file.
   * @returns The size in bytes.
   */
  private limitOf(path: string): number {
    return isCompressible(path) || this.editorsOf(path).length > 0
      ? Math.max(TEXT_LIMIT, this.wholeLimit)
      : this.wholeLimit;
  }

  /**
   * Compute the hash of a file, without holding a large one as a whole.
   *
   * @param path The file to read.
   * @param limit The largest file to hold.
   * @returns The hash and the size, with the content of a small file, or `null`
   *   when there is no such file.
   *
   * @throws {Error} When the disk refuses to read it.
   */
  private async digest(
    path: string,
    limit = this.wholeLimit,
  ): Promise<(Fingerprint & { bytes: Uint8Array | null }) | null> {
    const stat = await this.stat(path);
    if (!stat || stat.size <= limit) {
      const bytes = await this.read(path);
      return (
        bytes && { bytes, size: bytes.length, hash: await contentHash(bytes) }
      );
    }
    const file = await this.open(path);
    if (!file) {
      return null;
    }
    try {
      const hash = new RunningHash();
      await eachPiece(file, this.wholeLimit, (piece) => {
        hash.add(piece);
      });
      return { hash: hash.end(), size: hash.size, bytes: null };
    } finally {
      await file.close();
    }
  }

  /**
   * Replace the content of a file.
   *
   * @param path The file to write.
   * @param bytes The new content.
   * @param expected The content expected there.
   * @param mtime The modification time to give, when known.
   * @returns The result.
   */
  private async replace(
    path: string,
    bytes: Uint8Array,
    expected: string,
    mtime: number | undefined,
  ): Promise<DiskResult> {
    const { vault } = this.app;
    const held = await this.hold(path, expected);
    if ("done" in held) {
      return held;
    }
    const { file } = held;
    // Obsidian sees no modification when neither the size nor the date changes,
    // and an open note would keep, then save, the old text.
    const unseen = file.stat.size === bytes.length && file.stat.mtime === mtime;
    const options = datedAt(unseen ? undefined : mtime);
    const before = held.bytes && textOf(held.bytes);
    const after = textOf(bytes);
    await this.own.during({ kind: "write", path }, async () => {
      if (before === null || after === null) {
        await vault.modifyBinary(file, bufferOf(bytes), options);
      } else {
        await vault.process(
          file,
          (current) => (current === before ? after : current),
          options,
        );
      }
    });
    return this.readBack(path, await contentHash(bytes));
  }

  /**
   * Get a file, provided that it has the expected content.
   *
   * @param path The file to look for.
   * @param expected The SHA-256 of the expected content.
   * @returns The file, or the reason not to touch it.
   */
  private async hold(path: string, expected: string): Promise<Held | Refusal> {
    await this.saveEditors(path);
    const stat = await this.stat(path);
    const found = await this.digest(path, this.limitOf(path));
    if (!stat || !found) {
      return refused("absent");
    }
    // Another program may change a large file while it is read, behind the
    // place that the reading reached.
    const isSteady =
      found.bytes !== null || isSame(await this.stat(path), stat);
    if (found.hash !== expected || !isSteady) {
      return refused("changed");
    }
    const file = this.app.vault.getFileByPath(path);
    return file
      ? { file, stat, bytes: found.bytes }
      : refused("failed", "Obsidian does not know this file yet.");
  }

  /**
   * Save what the open editors of a file did not write yet.
   *
   * These modifications belong to the user, so their events are not ours.
   *
   * @param path The file that may be open.
   */
  private async saveEditors(path: string): Promise<void> {
    for (const view of this.editorsOf(path)) {
      await view.save();
    }
  }

  /**
   * Find the open editors of a file.
   *
   * @param path The file that may be open.
   * @returns The views that show it as a text.
   */
  private editorsOf(path: string): TextFileView[] {
    const views: TextFileView[] = [];
    this.app.workspace.iterateAllLeaves(({ view }) => {
      if (view instanceof TextFileView && view.file?.path === path) {
        views.push(view);
      }
    });
    return views;
  }

  /**
   * Compare a file with the content that it should have.
   *
   * @param path The file that was written or moved.
   * @param hash The SHA-256 of the content that it should have.
   * @returns The result of the operation, without a size and date when the file
   *   changed during the reading.
   */
  private async readBack(path: string, hash: string): Promise<DiskResult> {
    const before = await this.stat(path);
    const found = await this.digest(path);
    const after = await this.stat(path);
    if (!found) {
      return refused("absent");
    }
    if (found.hash !== hash) {
      return refused("changed");
    }
    return this.app.vault.getFileByPath(path)
      ? { done: true, stat: isSame(before, after) ? before : null }
      : refused("failed", "Obsidian does not see the file.");
  }

  /**
   * Create a folder and its parents, unless they exist.
   *
   * @param path The folder, empty for the root.
   */
  private async makeFolder(path: string): Promise<void> {
    const { vault } = this.app;
    if (path === "" || vault.getFolderByPath(path)) {
      return;
    }
    try {
      await vault.createFolder(path);
    } catch {
      // The disk may have the folder before the index does. Otherwise, putting
      // the file there fails in its turn.
    }
  }

  /**
   * Rename a file, without a word to the listener of the vault.
   *
   * @param file The file to rename.
   * @param to The new path.
   */
  private async rename(file: TFile, to: string): Promise<void> {
    await this.own.during({ kind: "rename", from: file.path, to }, () =>
      this.app.vault.rename(file, to),
    );
  }

  /**
   * Change the case of a name, when a direct rename is refused.
   *
   * @param file The file to rename.
   * @param to The new path.
   *
   * @throws {Error} When the disk refuses, and the file has its old name.
   */
  private async renameInTwoSteps(file: TFile, to: string): Promise<void> {
    const from = file.path;
    await this.rename(file, `${to}${MOVE_SUFFIX}`);
    try {
      await this.rename(file, to);
    } catch (error) {
      await this.rename(file, from);
      throw error;
    }
  }

  /**
   * Remove a folder that an operation emptied, then its parents.
   *
   * In doubt, a folder stays. It goes to the trash like a file: the mobile app
   * has no way to remove a folder that would spare a file added meanwhile.
   *
   * @param path The folder that lost a file, empty for the root.
   */
  private async removeEmptied(path: string): Promise<void> {
    const { fileManager, vault } = this.app;
    const folder = path === "" ? null : vault.getFolderByPath(path);
    if (!folder || folder.children.length > 0) {
      return;
    }
    try {
      // The index leaves out the hidden files, and the disk lists them.
      const { files, folders } = await vault.adapter.list(path);
      if (files.length > 0 || folders.length > 0) {
        return;
      }
      await fileManager.trashFile(folder);
      if (await this.exists(path)) {
        return;
      }
    } catch {
      return;
    }
    await this.removeEmptied(parentOf(path));
  }

  /**
   * Ask the disk what is at a path.
   *
   * @param path The place to look at.
   * @returns What is there, or `null` when nothing is.
   *
   * @throws {Error} When the disk refuses to answer.
   */
  private async look(path: string): Promise<Stat | null> {
    if (isOutside(path)) {
      return null;
    }
    try {
      return await this.app.vault.adapter.stat(path);
    } catch (error) {
      if (ABSENCE_CODES.includes((error as { code?: unknown }).code)) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Find what the disk has at a path under a name of another case.
   *
   * Only the disk knows if it ignores case: it does when it answers for a name
   * that Obsidian does not have. The mobile adapter never tells, and a folder
   * may follow other rules than its parent.
   *
   * @param path A path that is not in the index of Obsidian.
   * @returns The file or folder with almost the same name, or `null`.
   */
  private async twinOf(path: string): Promise<TAbstractFile | null> {
    const { vault } = this.app;
    const folder = parentOf(path);
    const parent =
      folder === "" ? vault.getRoot() : vault.getFolderByPath(folder);
    const name = foldCase(path.slice(folder === "" ? 0 : folder.length + 1));
    const twin = parent?.children.find(
      (child) => foldCase(child.name) === name,
    );
    return twin && (await this.exists(path)) ? twin : null;
  }
}

/**
 * Determine if Obsidian would take a path for one outside of the vault.
 *
 * @param path The path to test.
 * @returns Whether the adapter reads it as an address of the whole disk.
 */
function isOutside(path: string): boolean {
  return path.startsWith("file:");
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
 * Build the path of a child.
 *
 * @param folder The parent folder, empty for the root.
 * @param name The last segment.
 */
function join(folder: string, name: string): string {
  return folder === "" ? name : `${folder}/${name}`;
}

/**
 * Remove the differences that a disk without case ignores in a name.
 */
function foldCase(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

/**
 * Read a content as text, when nothing is lost on the way.
 *
 * @param bytes The raw content.
 * @returns The text, or `null` when it does not give the same bytes back: the
 *   content is not UTF-8, or it starts with a byte order mark.
 */
function textOf(bytes: Uint8Array): string | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  // The decoder drops the byte order mark, and nothing else of valid UTF-8.
  return utf8(text).length === bytes.length ? text : null;
}

/**
 * Determine if a file kept its size and its date between two looks.
 */
function isSame(before: FileStat | null, after: FileStat | null): boolean {
  return before?.size === after?.size && before?.mtime === after?.mtime;
}

/**
 * Copy a content to a buffer that holds nothing else.
 */
function bufferOf(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

/**
 * Build the options that give a date to a written file.
 */
function datedAt(mtime: number | undefined): DataWriteOptions | undefined {
  return mtime === undefined ? undefined : { mtime };
}

/**
 * Build the result of an operation that did not happen.
 */
function refused(reason: Refusal["reason"], detail?: string): Refusal {
  return {
    done: false,
    reason,
    ...(detail === undefined ? {} : { detail }),
  };
}

/**
 * Get the message of anything that was thrown.
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
