import type {
  FileStat,
  IndexEntry,
  LocalWrite,
  VaultFile,
} from "../contracts.js";
import { contentHash } from "../format/commit.js";
import { isExcluded, isHidden, MOVE_SUFFIX } from "../format/paths.js";
import type { SyncContext } from "./context.js";
import { setMeta } from "./state.js";

/**
 * The precision that a file date may have, in milliseconds.
 *
 * A file modified twice within that time may keep the same date.
 */
const DATE_PRECISION = 2_000;

/**
 * How often every content is hashed again, whatever its date.
 */
const REHASH_EVERY = 24 * 60 * 60 * 1000;

/**
 * A file as the disk has it.
 */
export interface DiskFile {
  /**
   * The path on this disk.
   */
  localPath: string;

  /**
   * The SHA-256 of its content.
   */
  hash: string;

  /**
   * The size noted before the content was read.
   */
  size: number;

  /**
   * The date noted before the content was read, or `-1` to read it again.
   */
  mtime: number;
}

/**
 * What the disk says of a tracked file.
 *
 * - `present`: the file is there, as described.
 * - `deleted`: the user deleted it.
 * - `excluded`: it moved to a path that is not synchronized.
 * - `placeholder`: a cloud service did not download it.
 * - `unreadable`: it could not be read.
 * - `unsure`: it is missing for the first time, wait for the next scan.
 */
export type DiskState =
  | { kind: "present"; file: DiskFile; renamed: boolean }
  | { kind: "deleted" }
  | { kind: "excluded" }
  | { kind: "placeholder" }
  | { kind: "unreadable" }
  | { kind: "unsure" };

/**
 * The result of a scan.
 */
export interface Scan {
  /**
   * The state of each tracked file, by file identifier.
   */
  tracked: Map<string, DiskState>;

  /**
   * The files that are not tracked, by path.
   */
  untracked: Map<string, DiskFile>;

  /**
   * The untracked files that could not be read, by path.
   */
  unreadable: string[];

  /**
   * The files that an interrupted move left under a temporary name, and that no
   * record explains, by path.
   */
  leftovers: string[];

  /**
   * Indicates if the vault looks empty.
   */
  empty: boolean;
}

/**
 * Determine if a path is never synchronized from this device.
 *
 * @param context The context of the cycle.
 * @param path The path to look at.
 * @returns The reason, or `null` for an ordinary path.
 */
export function ignoredPath(
  context: SyncContext,
  path: string,
): "hidden" | "excluded" | null {
  if (isHidden(path, context.configDir)) {
    return "hidden";
  }
  return isExcluded(path, context.settings.exclusions) ? "excluded" : null;
}

/**
 * Get the date to remember for a content.
 *
 * @param context The context of the cycle.
 * @param stat The size and date of the content.
 * @returns The date, or `-1` when a later change could have the same one.
 */
export function safeDate(context: SyncContext, stat: FileStat): number {
  return Math.abs(context.now() - stat.mtime) >= DATE_PRECISION
    ? stat.mtime
    : -1;
}

/**
 * Read a file, and note its date in a way that never hides a later change.
 *
 * @param context The context of the cycle.
 * @param localPath The path on this disk.
 * @returns The bytes with what to remember, or `null` when it cannot be read.
 */
export async function readDisk(
  context: SyncContext,
  localPath: string,
): Promise<{ file: DiskFile; bytes: Uint8Array } | null> {
  const { vault } = context;
  let before: FileStat | null;
  let bytes: Uint8Array | null;
  let after: FileStat | null;
  try {
    before = await vault.stat(localPath);
    bytes = before && (await vault.read(localPath));
    after = await vault.stat(localPath);
  } catch {
    return null;
  }
  if (!before || !bytes) {
    return null;
  }
  const steady =
    after?.mtime === before.mtime &&
    after.size === before.size &&
    before.size === bytes.length;
  return {
    bytes,
    file: {
      localPath,
      hash: await contentHash(bytes),
      size: bytes.length,
      mtime: steady ? safeDate(context, before) : -1,
    },
  };
}

/**
 * Apply the renames and deletions seen in Obsidian to the index.
 *
 * @param context The context of the cycle.
 * @returns The files that an event deleted.
 */
async function applyEvents(context: SyncContext): Promise<Set<string>> {
  const { state } = context;
  const deleted = new Set<string>();
  const byPath = new Map<string, IndexEntry>();
  for (const entry of state.index.values()) {
    byPath.set(entry.localPath, entry);
  }
  const moved = new Map<string, IndexEntry>();
  const writes: LocalWrite[] = [];
  for (const [key, event] of state.events) {
    writes.push({ table: "events", key, value: undefined });
    if (event.kind === "delete") {
      const entry = byPath.get(event.path);
      if (entry && !entry.frozen) {
        deleted.add(entry.file);
      }
      continue;
    }
    const entry = byPath.get(event.from);
    if (entry) {
      // The event is forgotten below: a later scan has to know of it too.
      const next = { ...entry, localPath: event.to, renamed: true as const };
      byPath.delete(event.from);
      byPath.set(event.to, next);
      moved.set(entry.file, next);
      deleted.delete(entry.file);
    }
  }
  for (const [key, value] of moved) {
    writes.push({ table: "index", key, value });
  }
  await state.save(writes);
  return deleted;
}

/**
 * Compare the disk with the index.
 *
 * @param context The context of the cycle.
 * @returns What each file became.
 */
export async function scan(context: SyncContext): Promise<Scan> {
  const { state, vault } = context;
  const deleted = await applyEvents(context);
  const elapsed = context.now() - (state.get("lastRehash") ?? 0);
  // A date in the future comes from a clock that was wrong.
  const rehash = elapsed < 0 || elapsed >= REHASH_EVERY;
  const temporary = new Set<string>();
  for (const intent of state.intents.values()) {
    if (intent.temp !== undefined) {
      temporary.add(intent.temp);
    }
    if (intent.kind === "create") {
      // What is there is the beginning of a file, not a file of the user.
      temporary.add(intent.to!);
    }
  }

  const tracked = new Set(
    [...state.index.values()].map(({ localPath }) => localPath),
  );
  const listed = new Map<string, VaultFile>();
  const ignored: VaultFile[] = [];
  const leftovers: string[] = [];
  const present = new Set<string>();
  for (const file of await vault.list()) {
    present.add(file.path);
    if (temporary.has(file.path)) {
      continue;
    }
    if (ignoredPath(context, file.path) !== null) {
      ignored.push(file);
    } else if (file.path.endsWith(MOVE_SUFFIX) && !tracked.has(file.path)) {
      leftovers.push(file.path);
    } else {
      listed.set(file.path, file);
    }
  }
  const result: Scan = {
    tracked: new Map(),
    untracked: new Map(),
    unreadable: [],
    leftovers,
    empty: listed.size === 0 && ignored.length === 0,
  };
  const writes: LocalWrite[] = [];
  const total = listed.size;
  let done = 0;
  const step = (): void => {
    done += 1;
    if (done % 100 === 0) {
      context.onProgress({ phase: "checking-files", done, total });
    }
  };

  const missing: IndexEntry[] = [];
  // A file may have the path of another one that was deleted just before.
  const owners = new Map<string, string>();
  for (const { file, localPath, absent } of state.index.values()) {
    if (!(absent || deleted.has(file)) || !owners.has(localPath)) {
      owners.set(localPath, file);
    }
  }
  for (const entry of state.index.values()) {
    context.check();
    if (ignoredPath(context, entry.localPath) !== null) {
      result.tracked.set(entry.file, { kind: "excluded" });
      continue;
    }
    if (state.intents.get(entry.file)?.temp === entry.localPath) {
      // It waits under a temporary name, and is neither gone nor renamed.
      result.tracked.set(entry.file, { kind: "unsure" });
      continue;
    }
    const file = listed.get(entry.localPath);
    if (!file || owners.get(entry.localPath) !== entry.file) {
      missing.push(entry);
      continue;
    }
    listed.delete(entry.localPath);
    step();
    const wasRenamed = isRename(entry, entry.localPath);
    if (!rehash && file.mtime === entry.mtime && file.size === entry.size) {
      result.tracked.set(entry.file, {
        kind: "present",
        renamed: wasRenamed,
        file: {
          localPath: entry.localPath,
          hash: entry.hash,
          size: entry.size,
          mtime: entry.mtime,
        },
      });
      if (entry.absent) {
        const { absent: _, ...rest } = entry;
        writes.push({ table: "index", key: entry.file, value: rest });
      }
      continue;
    }
    const read = await readDisk(context, entry.localPath);
    if (!read) {
      result.tracked.set(entry.file, { kind: "unreadable" });
      continue;
    }
    result.tracked.set(entry.file, {
      kind: "present",
      renamed: wasRenamed,
      file: read.file,
    });
    if (
      read.file.hash === entry.hash &&
      (read.file.mtime !== entry.mtime || entry.absent)
    ) {
      const { absent: _, ...rest } = entry;
      writes.push({
        table: "index",
        key: entry.file,
        value: { ...rest, size: read.file.size, mtime: read.file.mtime },
      });
    }
  }

  for (const [path, file] of listed) {
    context.check();
    const known = state.hashes.get(path);
    if (
      known &&
      known.mtime === file.mtime &&
      known.size === file.size &&
      !rehash
    ) {
      result.untracked.set(path, { localPath: path, ...known });
      step();
      continue;
    }
    const read = await readDisk(context, path);
    step();
    if (!read) {
      result.unreadable.push(path);
      continue;
    }
    result.untracked.set(path, read.file);
    const { size, mtime, hash } = read.file;
    if (mtime !== -1) {
      writes.push({ table: "hashes", key: path, value: { size, mtime, hash } });
    }
    if (writes.length >= 200) {
      // A long first scan that is interrupted does not start again.
      await state.save(writes.splice(0));
    }
  }
  for (const path of state.hashes.keys()) {
    if (!listed.has(path)) {
      writes.push({ table: "hashes", key: path, value: undefined });
    }
  }

  await settleMissing(
    context,
    result,
    missing,
    ignored,
    present,
    deleted,
    writes,
  );
  if (rehash) {
    writes.push({ table: "meta", key: "lastRehash", value: context.now() });
  }
  const before = new Set(state.get("ignored"));
  if (
    state.get("ignored") === undefined ||
    ignored.length !== before.size ||
    ignored.some(({ path }) => !before.has(path))
  ) {
    writes.push(
      setMeta(
        "ignored",
        ignored.map(({ path }) => path),
      ),
    );
  }
  await state.save(writes);
  return result;
}

/**
 * Decide what became of the tracked files that are not at their path.
 *
 * @param context The context of the cycle.
 * @param result The scan to complete.
 * @param missing The index entries of the missing files.
 * @param ignored The files at paths that are not synchronized.
 * @param present The paths where the vault has a file.
 * @param deleted The files that the user deleted in Obsidian.
 * @param writes The writes to complete.
 */
async function settleMissing(
  context: SyncContext,
  result: Scan,
  missing: IndexEntry[],
  ignored: VaultFile[],
  present: ReadonlySet<string>,
  deleted: Set<string>,
  writes: LocalWrite[],
): Promise<void> {
  const { vault } = context;
  const lost: IndexEntry[] = [];
  for (const entry of missing) {
    context.check();
    if (await vault.isPlaceholder(entry.localPath)) {
      result.tracked.set(entry.file, { kind: "placeholder" });
    } else if (!(await findOtherCase(context, result, entry, writes))) {
      lost.push(entry);
    }
  }
  if (lost.length === 0) {
    return;
  }
  const appeared = new Map<string, string[]>();
  for (const [path, file] of result.untracked) {
    if (file.size > 0) {
      appeared.set(file.hash, [...(appeared.get(file.hash) ?? []), path]);
    }
  }
  const wanted = new Map<string, number>();
  for (const entry of lost) {
    wanted.set(entry.hash, (wanted.get(entry.hash) ?? 0) + 1);
  }
  const away = await findMovedAway(context, lost, ignored);
  for (const entry of lost) {
    context.check();
    const twins = appeared.get(entry.hash) ?? [];
    if (twins.length === 1 && wanted.get(entry.hash) === 1) {
      const path = twins[0]!;
      const file = result.untracked.get(path)!;
      result.untracked.delete(path);
      const renamed = isRename(entry, path);
      result.tracked.set(entry.file, { kind: "present", renamed, file });
      writes.push(foundAt(entry, path));
      continue;
    }
    if (away.has(entry.file)) {
      result.tracked.set(entry.file, { kind: "excluded" });
      if (!entry.frozen) {
        // The next scan finds the excluded file where it already was: without
        // this mark, it would take the absence for a deletion.
        writes.push({
          table: "index",
          key: entry.file,
          value: { ...entry, frozen: true },
        });
      }
      continue;
    }
    // A disk without case answers for a file that has another name.
    const other = await vault.caseClash(entry.localPath);
    if (
      !present.has(entry.localPath) &&
      !(other !== null && present.has(other)) &&
      (await isFile(context, entry.localPath, !deleted.has(entry.file)))
    ) {
      // Obsidian does not know it yet, or no longer: it is not deleted.
      result.tracked.set(entry.file, { kind: "unreadable" });
      continue;
    }
    if (deleted.has(entry.file) || entry.absent) {
      result.tracked.set(entry.file, { kind: "deleted" });
      if (entry.absent) {
        continue;
      }
    } else {
      result.tracked.set(entry.file, { kind: "unsure" });
    }
    writes.push({
      table: "index",
      key: entry.file,
      value: { ...entry, absent: true },
    });
  }
}

/**
 * Find a missing file whose path only changed by case.
 *
 * A disk without case still answers for the old path, so this is the same
 * file, whatever its content.
 *
 * @param context The context of the cycle.
 * @param result The scan to complete.
 * @param entry The index entry of the missing file.
 * @param writes The writes to complete.
 * @returns Whether the file was found.
 */
async function findOtherCase(
  context: SyncContext,
  result: Scan,
  entry: IndexEntry,
  writes: LocalWrite[],
): Promise<boolean> {
  const path = await context.vault.caseClash(entry.localPath);
  if (path === null) {
    return false;
  }
  const file = result.untracked.get(path);
  const unreadable = result.unreadable.indexOf(path);
  if (file) {
    result.untracked.delete(path);
    const renamed = isRename(entry, path);
    result.tracked.set(entry.file, { kind: "present", renamed, file });
  } else if (unreadable >= 0) {
    result.unreadable.splice(unreadable, 1);
    result.tracked.set(entry.file, { kind: "unreadable" });
  } else {
    return false;
  }
  writes.push(foundAt(entry, path));
  return true;
}

/**
 * Determine if a file has another path than its version.
 *
 * @param entry The index entry of the file.
 * @param localPath The path that the file has on this disk.
 * @returns Whether more than the case of its folder changed, or this case by
 *   the hand of the user. A copy that still has to move to its path is not a
 *   rename.
 */
function isRename(
  { base, path, renamed }: IndexEntry,
  localPath: string,
): boolean {
  const local = localPath.normalize("NFC");
  const name = (value: string): string =>
    value.slice(value.lastIndexOf("/") + 1);
  return (
    base !== null &&
    path !== local &&
    (renamed === true ||
      path.toLowerCase() !== local.toLowerCase() ||
      name(path) !== name(local))
  );
}

/**
 * Record where a missing file was found.
 *
 * @param entry The index entry of the file.
 * @param localPath The path that the file has now.
 * @returns The write to do.
 */
function foundAt(entry: IndexEntry, localPath: string): LocalWrite {
  const { absent: _, ...rest } = entry;
  return { table: "index", key: entry.file, value: { ...rest, localPath } };
}

/**
 * Determine if the disk has a file at a path, whatever Obsidian says.
 *
 * @param context The context of the cycle.
 * @param path The path on this disk.
 * @param otherwise What to answer when the disk refuses to say.
 * @returns Whether there is one.
 */
export async function isFile(
  context: SyncContext,
  path: string,
  otherwise: boolean,
): Promise<boolean> {
  try {
    return (await context.vault.stat(path)) !== null;
  } catch {
    return otherwise;
  }
}

/**
 * Find the missing files that are now at a path that is not synchronized.
 *
 * A file that was already there at the last scan is not where another one
 * went: a note made from an excluded template can be deleted.
 *
 * @param context The context of the cycle.
 * @param lost The index entries of the missing files.
 * @param ignored The files at paths that are not synchronized.
 * @returns The identifiers of the files that moved there.
 */
async function findMovedAway(
  context: SyncContext,
  lost: IndexEntry[],
  ignored: VaultFile[],
): Promise<Set<string>> {
  const { state } = context;
  const listed = state.get("ignored");
  const known = new Set(listed);
  for (const { localPath } of state.index.values()) {
    known.add(localPath);
  }
  const sizes = new Set<number>();
  const rivals = new Map<string, number>();
  let hasFrozen = false;
  for (const { hash, size, frozen } of lost) {
    sizes.add(size);
    if (frozen) {
      hasFrozen = true;
    } else {
      rivals.set(hash, (rivals.get(hash) ?? 0) + 1);
    }
  }
  const old = new Set<string>();
  const arrived = new Map<string, number>();
  for (const { path, size } of ignored) {
    const isOld = listed !== undefined && known.has(path);
    if (size === 0 || !sizes.has(size) || (isOld && !hasFrozen)) {
      continue;
    }
    context.check();
    const read = await readDisk(context, path);
    if (read && isOld) {
      old.add(read.file.hash);
    } else if (read) {
      const { hash } = read.file;
      arrived.set(hash, (arrived.get(hash) ?? 0) + 1);
    }
  }
  const away = new Set<string>();
  for (const { file, hash, frozen } of lost) {
    const count = arrived.get(hash) ?? 0;
    // Without any deletion at stake, or without knowing when the excluded file
    // came, the file is left alone.
    const isLenient = frozen === true || listed === undefined;
    const isAway = isLenient
      ? count > 0 || old.has(hash)
      : count > 0 && count >= rivals.get(hash)!;
    if (isAway) {
      away.add(file);
    }
  }
  return away;
}
