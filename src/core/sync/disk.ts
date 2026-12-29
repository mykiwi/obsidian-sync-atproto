import type {
  DiskResult,
  FileStat,
  IndexEntry,
  Intent,
  LocalWrite,
} from "../contracts.js";
import { contentHash } from "../format/commit.js";
import { MOVE_SUFFIX } from "../format/paths.js";
import { type ContentReader, PartialError, TurnEnd } from "./contents.js";
import type { SyncContext } from "./context.js";
import {
  eachPiece,
  type Fingerprint,
  fingerprint,
  RunningHash,
} from "./pieces.js";
import type { ProblemList } from "./problems.js";
import { applyEvents, safeDate } from "./scan.js";

/**
 * The number of times an operation may be cut before the file is frozen.
 */
const MAX_TRIES = 2;

/**
 * What stands for the hash of a file that exists and cannot be read.
 */
const UNREADABLE = "unreadable";

/**
 * Get the key of a refusal.
 *
 * @param file The file identifier.
 * @param hash The SHA-256 of the refused content, or `null` for a deletion.
 * @returns The key in the table of refusals.
 */
export function refusalKey(file: string, hash: string | null): string {
  return `${file}:${hash ?? "deleted"}`;
}

/**
 * A content to write.
 */
interface Loaded {
  /**
   * The SHA-256 of the content, also the name of its partial file.
   */
  hash: string;

  /**
   * The size in bytes.
   */
  size: number;

  /**
   * The content, or `null` for a large one, which is in a partial file.
   */
  bytes: Uint8Array | null;
}

/**
 * The operations on the disk, each one recorded before it starts.
 *
 * The index moves to a version only once the disk was seen in its state.
 */
export class DiskWriter {
  /**
   * The number of operations done.
   */
  applied = 0;

  /**
   * What to call while a content is read, with the size read so far.
   */
  onRead: (size: number) => void = () => {};

  /**
   * Indicates if a file was not as expected, so that a new scan is needed.
   */
  private surprised = false;

  /**
   * Indicates if a file could not get its path.
   */
  private blocked = false;

  /**
   * Create a new disk writer instance.
   *
   * @param context The context of the cycle.
   * @param reader The contents of the versions.
   * @param problems The problems of the cycle.
   */
  constructor(
    private readonly context: SyncContext,
    private readonly reader: ContentReader,
    private readonly problems: ProblemList,
  ) {}

  /**
   * Indicates if another cycle has work to do right away.
   *
   * A path that is taken stays so, unless this cycle changed the disk.
   */
  get again(): boolean {
    return this.surprised || (this.blocked && this.applied > 0);
  }

  /**
   * Report a file whose path is taken by something that stays there.
   *
   * @param file The file identifier.
   * @param path The path that the file should have.
   * @param detail What has the path.
   */
  block(file: string, path: string, detail: string): void {
    this.problems.add(file, "case-clash", detail, path);
    this.blocked = true;
  }

  /**
   * Record operations that start together.
   *
   * @param intents The operations to record.
   */
  async announce(intents: Intent[]): Promise<void> {
    await this.context.state.save(
      intents.map((value) => ({ table: "intents", key: value.file, value })),
    );
  }

  /**
   * Finish the operations that an earlier cycle left behind.
   *
   * @returns The files to leave alone during this cycle.
   */
  async resume(): Promise<Set<string>> {
    const busy = new Set<string>();
    if (this.context.state.intents.size === 0) {
      return busy;
    }
    // The user may have renamed a file that was left incomplete.
    await applyEvents(this.context, { remember: true });
    // A temporary file may go back to its old path: the operations that were
    // waiting for that path are looked at before.
    const intents = [...this.context.state.intents.values()].sort(
      (a, b) => Number(a.temp !== undefined) - Number(b.temp !== undefined),
    );
    for (const intent of intents) {
      if (await this.resumeOne(intent)) {
        busy.add(intent.file);
        if (intent.replaces !== undefined) {
          busy.add(intent.replaces);
        }
      }
    }
    return busy;
  }

  /**
   * Finish one operation.
   *
   * @param intent The recorded operation.
   * @returns Whether the file must be left alone.
   */
  private async resumeOne(intent: Intent): Promise<boolean> {
    const { state } = this.context;
    if (intent.lost) {
      // No rename explains it: the user deleted or replaced the file.
      await this.abandon(intent);
      return false;
    }
    if (intent.kind === "delete") {
      const now = await this.hashAt(intent.from!);
      if (now === null) {
        await this.finish(intent, null);
      } else if (now === intent.expected) {
        await this.run(intent);
      } else {
        await this.abandon(intent);
      }
      return false;
    }
    if (intent.kind === "move") {
      return this.resumeMove(intent);
    }
    if (this.isLarge(intent) && this.problems.postpone(intent.file)) {
      // On a full disk, each cycle would write gigabytes before the notes leave.
      return true;
    }
    let found: Fingerprint | null;
    try {
      found = await fingerprint(this.context, intent.to!);
    } catch {
      this.reportUnread(intent);
      return true;
    }
    const now = found && found.hash;
    if (now === intent.hash) {
      await this.finish(intent, null);
      return false;
    }
    // A deleted file that the user renamed is not deleted anymore, and gives
    // its place to nobody.
    const isKept = intent.replaces !== undefined && now === intent.expected;
    if (
      now === null
        ? intent.expected !== null || intent.renamed
        : intent.renamed && isKept
    ) {
      await this.abandon(intent);
      return false;
    }
    const refusal = refusalKey(intent.file, intent.hash);
    let cut = false;
    if (found && now !== intent.expected) {
      let target: Loaded | null;
      try {
        target = await this.load(intent);
      } catch (error) {
        if (!(error instanceof PartialError)) {
          this.reader.tolerate(error);
        }
        return true;
      }
      if (!target) {
        const heads = state.journal.graph(intent.file)!.heads();
        const typed = found.size > 0 && !state.refusals.has(refusal);
        if (!typed && heads.some(({ id }) => id === intent.target)) {
          // This is a cut file, and the content may come back.
          return true;
        }
        // Nothing tells what was typed from the half of a version, which must
        // not pass for a modification: it stays as another file.
        await this.forgetIncomplete(intent, refusal);
        return false;
      }
      try {
        cut = await this.isCut(found, target);
      } catch {
        this.reportUnread(intent);
        return true;
      }
      if (!cut) {
        if (state.refusals.has(refusal)) {
          await this.forgetIncomplete(intent, refusal);
        } else {
          await this.abandon(intent);
        }
        return false;
      }
    }
    if (intent.tries >= MAX_TRIES) {
      if (!state.refusals.has(refusal)) {
        await state.save([
          {
            table: "refusals",
            key: refusal,
            value: {
              code: "write-interrupted",
              detail: "Obsidian stopped twice while writing this file.",
            },
          },
        ]);
      }
      return true;
    }
    return !(await this.run(cut ? { ...intent, expected: now } : intent));
  }

  /**
   * Finish a move.
   *
   * @param recorded The operation, as it was before the stop.
   * @returns Whether the file must be left alone.
   */
  private async resumeMove(recorded: Intent): Promise<boolean> {
    let intent = recorded;
    // Some disks change the case of a name in two steps, without telling it.
    const between = `${intent.to}${MOVE_SUFFIX}`;
    if (
      intent.temp === undefined &&
      (await this.hashAt(intent.from!)) === null &&
      (await this.hashAt(between)) === intent.expected
    ) {
      intent = { ...intent, temp: between };
      await this.context.state.save([
        { table: "intents", key: intent.file, value: intent },
      ]);
    }
    const kept =
      intent.temp === undefined ? null : await this.hashAt(intent.temp);
    const arrived = await this.hashAt(intent.to!);
    if (kept === UNREADABLE || arrived === UNREADABLE) {
      // Giving up here would take the move for one of the user.
      this.reportUnread(intent);
      return true;
    }
    if (kept !== null) {
      return this.leaveTemporary(intent, kept, arrived === null);
    }
    // Before the first try, what has the path is another file of the swap,
    // even with the same content.
    if (intent.tries > 0 && arrived !== null) {
      if (arrived === intent.hash) {
        await this.finish(intent, null);
        return false;
      }
      if (arrived === intent.expected) {
        return !(await this.run({ ...intent, from: intent.to! }));
      }
    }
    // The usual order of the operations handles the rest better than a retry
    // here: the path may be taken by the other file of a swap.
    await this.abandon(intent);
    return false;
  }

  /**
   * Give a real name to a file that was left under a temporary one.
   *
   * @param intent The recorded move.
   * @param kept The content that the temporary file has.
   * @param free Whether nothing is at the new path.
   * @returns Whether the file must be left alone.
   */
  private async leaveTemporary(
    intent: Intent,
    kept: string,
    free: boolean,
  ): Promise<boolean> {
    const { vault, state } = this.context;
    // A rename or a deletion that the scan did not see yet would count for
    // this file, if it took the path before.
    const others = [...state.index.values()]
      .filter(({ file }) => file !== intent.file)
      .map(({ localPath }) => localPath);
    if (free && kept === intent.expected && !others.includes(intent.to!)) {
      if (await this.run({ ...intent, from: intent.temp! })) {
        return false;
      }
      if ((await this.hashAt(intent.temp!)) === null) {
        return true;
      }
    }
    const entry = state.index.get(intent.file);
    const old = entry ? [await vault.localPath(entry.path)] : [];
    let failure: string | null = null;
    for (const path of [...old, intent.to!]) {
      if (others.includes(path)) {
        continue;
      }
      const result = await vault.move(intent.temp!, path, kept);
      if (result.done) {
        await state.save([
          { table: "intents", key: intent.file, value: undefined },
          {
            table: "index",
            key: intent.file,
            value: entry && { ...entry, localPath: path, mtime: -1 },
          },
        ]);
        return false;
      }
      if (result.reason === "failed") {
        failure = result.detail ?? "";
      }
    }
    await this.leavePath(intent);
    if (failure === null) {
      this.block(
        intent.file,
        intent.to!,
        `Another file has this path. This one waits at ${intent.temp}.`,
      );
    } else {
      this.report(intent, failure);
    }
    return true;
  }

  /**
   * Turn a file that may be incomplete into an ordinary file.
   *
   * Its content never was a version of the file it stands for: that file is
   * written again, and this one is kept next to it.
   *
   * @param intent The recorded operation.
   * @param refusal The key of the refusal that froze the file.
   */
  private async forgetIncomplete(
    intent: Intent,
    refusal: string,
  ): Promise<void> {
    await this.context.state.save([
      { table: "intents", key: intent.file, value: undefined },
      { table: "refusals", key: refusal, value: undefined },
      { table: "index", key: intent.file, value: undefined },
    ]);
  }

  /**
   * Determine if the user gave a path of an operation to something else, or
   * took it away, since the last scan.
   *
   * The content does not tell it: two files may have the same one.
   *
   * @param intent The operation.
   * @returns Whether the index has to follow the names first.
   */
  private isOutdated({ from, to }: Intent): boolean {
    return [...this.context.state.events.values()].some((event) =>
      (event.kind === "delete" ? [event.path] : [event.from, event.to]).some(
        (path) => path === from || path === to,
      ),
    );
  }

  /**
   * Run an operation: record it, do it, then move the index.
   *
   * @param intent The operation.
   * @returns Whether the disk has the target state.
   *
   * @throws {RemoteError} When the server cannot be reached.
   */
  async run(intent: Intent): Promise<boolean> {
    const { state, vault } = this.context;
    let content: Loaded | null = null;
    if (intent.kind !== "delete" && intent.hash !== intent.expected) {
      try {
        content = await this.load(intent);
      } catch (error) {
        if (!(error instanceof PartialError)) {
          throw error;
        }
        // As after a download that failed, the next cycle tries again.
        return false;
      }
      if (!content) {
        if (state.intents.has(intent.file) && intent.from !== intent.temp) {
          // A file that is already at its new path only misses its content: the
          // device must not take the move for one of its user.
          const isThere = intent.kind === "move" && intent.from === intent.to;
          await this.abandon(isThere ? await this.arrive(intent) : intent);
          this.surprised = true;
        }
        return false;
      }
    }
    if (this.isOutdated(intent)) {
      // What is recorded stays so: the next cycle follows the names.
      this.surprised = true;
      return false;
    }
    const started = { ...intent, tries: intent.tries + 1 };
    // A large content is checked for a while before the disk changes. Closing
    // Obsidian meanwhile leaves nothing half written, and is not a failed try.
    const checked = content && !content.bytes ? intent : started;
    await this.announce([started.kind === "move" ? started : checked]);
    if (started.kind === "delete") {
      return this.check(
        started,
        await vault.remove(started.from!, started.expected!),
      );
    }
    let result: DiskResult = { done: true, stat: null };
    if (started.kind === "move" && started.from !== started.to) {
      result = await vault.move(started.from!, started.to!, started.expected!);
    } else if (!content && (await this.hashAt(started.to!)) !== started.hash) {
      // Nothing to do, provided that the disk still is what the index says.
      result = { done: false, reason: "changed" };
    }
    if (!result.done || !content) {
      return this.check(started, result);
    }
    let writing =
      started.kind === "move" ? await this.arrive(checked) : checked;
    const date = this.dateOf(writing);
    result = content.bytes
      ? await vault.write(writing.to!, content.bytes, writing.expected, date)
      : await vault.adopt(
          content.hash,
          content.hash,
          writing.to!,
          writing.expected,
          date,
          async () => {
            writing = { ...writing, tries: started.tries };
            await this.announce([writing]);
          },
        );
    if (
      !result.done &&
      result.reason === "failed" &&
      (await this.hasLeft(writing, content))
    ) {
      // The operation stays recorded: what is on the disk is not a version of
      // the user, and the next cycle finishes it.
      await this.announce([{ ...writing, tries: intent.tries }]);
      this.report(writing, result.detail);
      return false;
    }
    return this.check(writing, result, true);
  }

  /**
   * Record that a file is at its new path, where its content comes next.
   *
   * @param intent The move, just done.
   * @returns The operation that remains.
   */
  private async arrive(intent: Intent): Promise<Intent> {
    const { state } = this.context;
    const { temp: _, ...rest } = intent;
    const next: Intent = { ...rest, kind: "replace", from: intent.to };
    const entry = state.index.get(intent.file);
    const { path } = state.journal
      .graph(intent.file)!
      .node(intent.target)!.state;
    await state.save([
      { table: "intents", key: next.file, value: next },
      {
        table: "index",
        key: next.file,
        value: entry && { ...entry, path, localPath: intent.to!, mtime: -1 },
      },
    ]);
    return next;
  }

  /**
   * Determine if a failed write left its content behind, whole or not.
   *
   * @param intent The operation.
   * @param target The content that it was writing.
   * @returns Whether the disk has the content or its beginning, and not the
   *   version of before.
   */
  private async hasLeft(intent: Intent, target: Loaded): Promise<boolean> {
    const { state } = this.context;
    // The expected content may itself be what an earlier attempt left.
    const entry = state.index.get(intent.replaces ?? intent.file);
    try {
      const found = await fingerprint(this.context, intent.to!);
      return (
        found !== null &&
        found.hash !== entry?.hash &&
        (found.hash === intent.hash || (await this.isCut(found, target)))
      );
    } catch {
      return true;
    }
  }

  /**
   * Determine if a file is the beginning of the content that it should have.
   *
   * @param found What the disk has.
   * @param target The whole content.
   * @returns Whether the end is missing, and nothing else differs.
   *
   * @throws {Error} When the partial file cannot be read.
   */
  private async isCut(found: Fingerprint, target: Loaded): Promise<boolean> {
    const { size } = found;
    if (size >= target.size) {
      return false;
    }
    if (target.bytes) {
      return (await contentHash(target.bytes.subarray(0, size))) === found.hash;
    }
    const { vault, wholeLimit } = this.context;
    const file = await vault.partials.open(target.hash);
    try {
      const start = new RunningHash();
      if (file && file.size >= size) {
        await eachPiece(
          file,
          wholeLimit,
          (bytes) => {
            start.add(bytes);
          },
          size,
        );
      }
      return start.size === size && start.end() === found.hash;
    } finally {
      await file?.close();
    }
  }

  /**
   * Determine if an operation writes a content that is not held as a whole.
   *
   * @param intent The operation.
   * @returns Whether its target is a large file with another content.
   */
  private isLarge({ file, target, hash, expected }: Intent): boolean {
    const { state, wholeLimit } = this.context;
    const node = state.journal.graph(file)?.node(target);
    const size = node?.versions[0]!.change.size ?? 0;
    return hash !== null && hash !== expected && size > wholeLimit;
  }

  /**
   * Report a file whose content decides what remains to do, and that the disk
   * does not give.
   *
   * @param intent The operation.
   */
  private reportUnread(intent: Intent): void {
    this.problems.add(
      intent.file,
      "read-failed",
      "The file cannot be read.",
      intent.to!,
    );
  }

  /**
   * Report an operation that the disk refused.
   *
   * @param intent The operation.
   * @param detail The reason given by the vault.
   */
  private report(intent: Intent, detail = ""): void {
    this.problems.add(
      intent.file,
      "write-failed",
      detail,
      intent.to ?? intent.from ?? undefined,
      this.isLarge(intent),
    );
  }

  /**
   * Move the file of a swap to its temporary path.
   *
   * @param intent The recorded move, with its temporary path.
   * @returns The move that remains, or `null` when the file did not move.
   */
  async setAside(intent: Intent): Promise<Intent | null> {
    const result: DiskResult = this.isOutdated(intent)
      ? { done: false, reason: "changed" }
      : await this.context.vault.move(
          intent.from!,
          intent.temp!,
          intent.expected!,
        );
    if (!result.done) {
      await this.check(intent, result);
      return null;
    }
    await this.leavePath(intent);
    return { ...intent, from: intent.temp! };
  }

  /**
   * Record that a file is at its temporary path.
   *
   * Its old path belongs to another file of the swap from now on: what happens
   * there must not count for this one.
   *
   * @param intent The recorded move, with its temporary path.
   */
  private async leavePath(intent: Intent): Promise<void> {
    const { state } = this.context;
    const entry = state.index.get(intent.file);
    if (entry && entry.localPath !== intent.temp) {
      const value = { ...entry, localPath: intent.temp!, mtime: -1 };
      await state.save([{ table: "index", key: intent.file, value }]);
    }
  }

  /**
   * Record the result of an operation.
   *
   * @param intent The operation.
   * @param result What the vault answered.
   * @param isWritten Whether a content was on its way to the disk.
   * @returns Whether the disk has the target state.
   */
  private async check(
    intent: Intent,
    result: DiskResult,
    isWritten = false,
  ): Promise<boolean> {
    if (result.done) {
      this.applied += 1;
      await this.finish(intent, result.stat);
      return true;
    }
    if (
      result.reason === "changed" &&
      intent.kind === "create" &&
      (await this.hashAt(intent.to!)) === intent.hash
    ) {
      await this.finish(intent, null);
      return true;
    }
    if (result.reason === "failed") {
      this.report(intent, result.detail);
    } else if (
      intent.to !== null &&
      intent.to !== intent.from &&
      (await this.isFolder(intent.to))
    ) {
      this.block(intent.file, intent.to, "A folder has this path.");
    } else {
      this.surprised = true;
      if (isWritten) {
        // The user may have renamed the file in the middle of the writing. Its
        // content is then the beginning of a version, under another name.
        const tries = Math.max(0, intent.tries - 1);
        await this.announce([{ ...intent, tries, lost: true }]);
        return false;
      }
    }
    if (intent.temp === undefined || intent.from !== intent.temp) {
      await this.abandon(intent);
    }
    // Otherwise the file is still under its temporary name: the operation
    // stays recorded, and the next cycle gives it a real one.
    return false;
  }

  /**
   * Forget an operation, and look at the file again.
   *
   * @param intent The operation.
   */
  private async abandon(intent: Intent): Promise<void> {
    const { state } = this.context;
    const writes: LocalWrite[] = [
      { table: "intents", key: intent.file, value: undefined },
    ];
    for (const file of [intent.file, intent.replaces]) {
      const entry = file === undefined ? undefined : state.index.get(file);
      if (entry) {
        writes.push({
          table: "index",
          key: entry.file,
          value: { ...entry, mtime: -1 },
        });
      }
    }
    await state.save(writes);
  }

  /**
   * Record that the disk reflects the target version.
   *
   * @param intent The operation.
   * @param stat The size and date that the target content has for sure, or
   *   `null` to read the file again.
   */
  private async finish(intent: Intent, stat: FileStat | null): Promise<void> {
    const { state } = this.context;
    let entry: IndexEntry | undefined;
    if (intent.hash !== null) {
      const node = state.journal.graph(intent.file)!.node(intent.target)!;
      entry = {
        file: intent.file,
        path: node.state.path,
        localPath: intent.to!,
        base: intent.target,
        hash: intent.hash,
        size: stat?.size ?? node.versions[0]!.change.size ?? 0,
        mtime: stat ? safeDate(this.context, stat) : -1,
        ...(intent.renamed && node.state.path !== intent.to!.normalize("NFC")
          ? { renamed: true }
          : {}),
      };
    }
    const writes: LocalWrite[] = [
      { table: "intents", key: intent.file, value: undefined },
      { table: "index", key: intent.file, value: entry },
    ];
    if (intent.replaces !== undefined) {
      writes.push({ table: "index", key: intent.replaces, value: undefined });
    }
    await state.save(writes);
  }

  /**
   * Load the content that an operation writes.
   *
   * @param intent The operation.
   * @returns The content, or `null` when nobody has it anymore.
   *
   * @throws {RemoteError} When the server cannot be reached.
   * @throws {PartialError} When the disk refuses a large content, which is
   *   reported.
   */
  private async load(intent: Intent): Promise<Loaded | null> {
    const { state, wholeLimit } = this.context;
    const hash = intent.hash!;
    const node = state.journal.graph(intent.file)!.node(intent.target)!;
    const isLarge = (node.versions[0]!.change.size ?? 0) > wholeLimit;
    let content: Loaded | null;
    try {
      const size = isLarge ? await this.reader.save(hash, this.onRead) : null;
      const bytes = isLarge ? null : await this.reader.find(hash, this.onRead);
      content = isLarge
        ? size === null
          ? null
          : { hash, size, bytes }
        : bytes && { hash, size: bytes.length, bytes };
    } catch (error) {
      if (error instanceof PartialError && !(error instanceof TurnEnd)) {
        this.report(intent, error.message);
      }
      throw error;
    }
    if (!content) {
      const code = this.reader.problemOf(hash);
      this.problems.add(
        intent.file,
        code,
        code === "content-missing"
          ? "No pack of the server gives this content."
          : "The server gives another content than the announced one.",
        intent.to ?? undefined,
      );
    }
    return content;
  }

  /**
   * Get the modification time of the target version.
   *
   * @param intent The operation.
   * @returns The time, when the version has one.
   */
  private dateOf(intent: Intent): number | undefined {
    const graph = this.context.state.journal.graph(intent.file);
    return graph?.node(intent.target)?.versions[0]!.change.mtime;
  }

  /**
   * Determine if a path is taken by something that is not a file.
   *
   * @param path The path on this disk.
   * @returns Whether a folder is there, or something that the disk does not
   *   describe.
   */
  private async isFolder(path: string): Promise<boolean> {
    const { vault } = this.context;
    try {
      return (await vault.exists(path)) && (await vault.stat(path)) === null;
    } catch {
      return true;
    }
  }

  /**
   * Get the hash of what is at a path.
   *
   * @param path The path on this disk.
   * @returns The SHA-256, `null` when there is no file, or a text that is the
   *   hash of nothing when the file cannot be read.
   */
  private async hashAt(path: string): Promise<string | null> {
    try {
      return (await fingerprint(this.context, path))?.hash ?? null;
    } catch {
      return UNREADABLE;
    }
  }
}
