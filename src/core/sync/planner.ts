import type { IndexEntry, LocalWrite, UserRequest } from "../contracts.js";
import { hiddenId } from "../crypto/envelope.js";
import { hex, utf8 } from "../crypto/bytes.js";
import { commitKey, commitTime, nextCommitTime } from "../format/commit.js";
import { conflictPath, pathProblem, restoredPath } from "../format/paths.js";
import { takeOther } from "../history/answer.js";
import {
  compare,
  FileGraph,
  type FileState,
  lastOf,
  sameState,
  type VersionNode,
} from "../history/graph.js";
import { NeedsContent } from "../history/merge.js";
import { MAX_TEXT } from "../merge/text.js";
import { RemoteError } from "../remote/errors.js";
import type { ContentReader } from "./contents.js";
import type { SyncContext } from "./context.js";
import { refusalKey } from "./disk.js";
import type { DeletionGuard } from "./guard.js";
import {
  contentOf,
  type CopyNaming,
  type Draft,
  type LiveFile,
  parentsOf,
  planCollision,
  planMerge,
  planTracked,
  type ReservedKeys,
  toChange,
  type Unit,
} from "./plan.js";
import type { ProblemList } from "./problems.js";
import {
  type DiskFile,
  ignoredPath,
  isTooLarge,
  readDisk,
  type Scan,
} from "./scan.js";
import { setMeta } from "./state.js";

/**
 * The number of times a plan starts again with later commit keys.
 */
const KEY_TRIES = 4;

/**
 * The path of a deletion, for a file that never had a valid one.
 */
const UNKNOWN_PATH = "deleted";

/**
 * Determine if a failed request may pass later, as it is.
 *
 * @param error What the request threw.
 * @returns Whether the file can wait for the next cycle.
 */
function isPassing(error: unknown): error is RemoteError {
  return (
    error instanceof RemoteError &&
    (error.kind === "offline" || error.kind === "waiting")
  );
}

/**
 * What to do with a local file that the index does not know.
 *
 * - `adopt`: it is a version of a known file.
 * - `restore`: it is a deleted file that came back from the trash.
 * - `keep-both`: another file has its path, and both contents stay.
 * - `new`: it is a new file.
 */
export type Match =
  | { kind: "adopt"; file: string; node: VersionNode; head: boolean }
  | { kind: "restore"; file: string }
  | { kind: "keep-both"; other: string }
  | { kind: "new" };

/**
 * Get the path that a version of a local file would have.
 *
 * The case of a parent folder belongs to the disk: it is not a rename, unless
 * the user renamed the folder.
 *
 * @param entry The index entry.
 * @param localPath The path on this disk.
 * @param renamed Whether the user renamed the file.
 * @returns The normalized path, with the known case of its folder.
 */
export function versionPath(
  entry: IndexEntry,
  localPath: string,
  renamed: boolean,
): string {
  const path = localPath.normalize("NFC");
  const cut = path.lastIndexOf("/") + 1;
  const known = entry.path.lastIndexOf("/") + 1;
  const sameButFolder =
    path.slice(cut) === entry.path.slice(known) &&
    path.slice(0, cut).toLowerCase() ===
      entry.path.slice(0, known).toLowerCase();
  return sameButFolder && !renamed ? entry.path : path;
}

/**
 * Find the path that the journal gives to each untracked file, when a folder
 * of this disk has another case.
 *
 * A disk without case has one folder for both, and the index remembers it. A
 * device that lost its index would send every file of this folder again.
 *
 * @param context The context of the cycle.
 * @param files The untracked files, by path.
 * @returns The paths of the journal, by path on this disk, without the files
 *   that have the same one.
 */
async function findPlaces(
  { state: { index, journal }, vault }: SyncContext,
  files: ReadonlyMap<string, DiskFile>,
): Promise<Map<string, string>> {
  const nameOf = (path: string): string =>
    path.slice(path.lastIndexOf("/") + 1);
  // A path without a live file only counts when no other one has any.
  const rank = (path: string): number => {
    const free = journal.filesAt(path).filter((file) => !index.has(file));
    const isLive = free.some((file) =>
      journal
        .graph(file)!
        .groups()
        .some(({ state }) => state.path === path && state.hash !== null),
    );
    return isLive ? 2 : free.length > 0 ? 1 : 0;
  };
  const places = new Map<string, string>();
  for (const localPath of files.keys()) {
    const path = localPath.normalize("NFC");
    let best = rank(path);
    for (const other of journal.pathsLike(path)) {
      if (
        other !== path &&
        nameOf(other) === nameOf(path) &&
        rank(other) > best &&
        (await vault.localPath(other)).normalize("NFC") === path
      ) {
        best = rank(other);
        places.set(localPath, other);
      }
    }
  }
  return places;
}

/**
 * Find what each untracked file is, on a disk that may ignore case.
 *
 * @param context The context of the cycle.
 * @param files The untracked files, by path.
 * @returns What to do with each one, by path.
 */
export async function matchLocal(
  context: SyncContext,
  files: ReadonlyMap<string, DiskFile>,
): Promise<Map<string, Match>> {
  return matchUntracked(context, files, await findPlaces(context, files));
}

/**
 * Find what each untracked file is.
 *
 * During a rebuild, an old version only says that the device is late when the
 * file was there from the start. One that comes later is the work of the user,
 * who may have taken it out of the trash.
 *
 * @param context The context of the cycle.
 * @param files The untracked files, by path.
 * @param places The paths that the journal gives to them, when they differ.
 * @returns What to do with each one, by path.
 */
export function matchUntracked(
  context: SyncContext,
  files: ReadonlyMap<string, DiskFile>,
  places: ReadonlyMap<string, string> = new Map(),
): Map<string, Match> {
  const pathOf = (localPath: string): string =>
    places.get(localPath) ?? localPath.normalize("NFC");
  const { state } = context;
  const { journal } = state;
  const rebuilding = state.get("firstDone") !== true;
  const listed = state.get("initial");
  const initial = new Set(listed);
  const matches = new Map<string, Match>();
  const claimed = new Set<string>(state.index.keys());
  const paths = [...files.keys()].sort(compare);

  // The files that are at their last version choose first.
  for (const localPath of paths) {
    const path = pathOf(localPath);
    const { hash } = files.get(localPath)!;
    for (const { file } of journal.versionsWith(hash)) {
      if (claimed.has(file)) {
        continue;
      }
      const group = journal
        .graph(file)!
        .groups()
        .find((heads) => sameState(heads.state, { path, hash }));
      if (group) {
        claimed.add(file);
        matches.set(localPath, {
          kind: "adopt",
          file,
          node: lastOf(group),
          head: true,
        });
        break;
      }
    }
  }
  for (const localPath of paths) {
    if (matches.has(localPath)) {
      continue;
    }
    const path = pathOf(localPath);
    const { hash } = files.get(localPath)!;
    if (rebuilding && (!listed || initial.has(localPath))) {
      const old = journal
        .versionsWith(hash)
        .find(({ file, change }) => change.path === path && !claimed.has(file));
      if (old) {
        claimed.add(old.file);
        matches.set(localPath, {
          kind: "adopt",
          file: old.file,
          node: journal.graph(old.file)!.node(old.commit)!,
          head: false,
        });
        continue;
      }
    }
    const others = journal
      .filesAt(path)
      .filter((file) => !claimed.has(file))
      .map((file) => ({ file, groups: journal.graph(file)!.groups() }));
    const live = others.find(({ groups }) =>
      groups.some(
        ({ state: head }) => head.path === path && head.hash !== null,
      ),
    );
    if (live && rebuilding) {
      claimed.add(live.file);
      matches.set(localPath, { kind: "keep-both", other: live.file });
      continue;
    }
    const last = others
      .filter(
        ({ groups }) => groups.length === 1 && groups[0]!.state.hash === null,
      )
      .sort((a, b) => compare(lastOf(b.groups[0]!).id, lastOf(a.groups[0]!).id))
      .find(({ groups }) => groups[0]!.state.path === path);
    if (!live && last) {
      const graph = journal.graph(last.file)!;
      const before = lastOf(last.groups[0]!).parents.map((id) =>
        graph.nodes.get(id),
      );
      if (before.some((node) => node?.state.hash === hash)) {
        claimed.add(last.file);
        matches.set(localPath, { kind: "restore", file: last.file });
        continue;
      }
    }
    matches.set(localPath, { kind: "new" });
  }
  return matches;
}

/**
 * The plan of everything there is to send.
 */
export interface SendPlan {
  /**
   * The versions to send.
   */
  units: Unit[];

  /**
   * The commit keys to use.
   */
  keys: ReservedKeys;
}

/**
 * The planner of a cycle.
 */
export class Planner {
  /**
   * The files to leave alone, with whether the index remembers it.
   */
  private readonly skipped = new Map<string, "frozen" | "waiting">();

  /**
   * The files whose merge failed, and waits for the next cycle.
   */
  private readonly postponed = new Set<string>();

  /**
   * The failure that put off merges to the next cycle, if any.
   */
  failure: RemoteError | null = null;

  /**
   * Create a new planner instance.
   *
   * @param context The context of the cycle.
   * @param reader The contents of the versions.
   * @param problems The problems of the cycle.
   * @param guard The safeguard against mass deletions.
   * @param scan What the disk has.
   * @param busy The files with an unfinished operation.
   */
  constructor(
    private readonly context: SyncContext,
    private readonly reader: ContentReader,
    private readonly problems: ProblemList,
    private readonly guard: DeletionGuard,
    private readonly scan: Scan,
    private readonly busy: ReadonlySet<string>,
  ) {}

  /**
   * Determine if a file is left alone during this cycle.
   *
   * @param file The file identifier.
   * @returns Whether nothing may touch it.
   */
  readonly isSkipped = (file: string): boolean => this.skipped.has(file);

  /**
   * Determine if the disk has something that did not leave.
   *
   * No version may replace it: the merge that comes with the sending decides
   * what becomes of it.
   *
   * @param file The file identifier.
   * @returns Whether the user modified, renamed or deleted the file.
   */
  readonly isUnsent = (file: string): boolean => {
    const entry = this.context.state.index.get(file);
    const disk = this.scan.tracked.get(file);
    if (!entry || entry.base === null) {
      return false;
    }
    if (disk?.kind !== "present") {
      return disk?.kind === "deleted";
    }
    const { localPath, hash } = disk.file;
    const path = versionPath(entry, localPath, disk.renamed);
    return hash !== entry.hash || path !== entry.path;
  };

  /**
   * Decide which files are left alone, and adopt the untracked ones.
   */
  async prepare(): Promise<void> {
    const { state } = this.context;
    this.skipped.clear();
    await this.adoptUntracked();
    const writes: LocalWrite[] = [];
    for (const file of state.journal.fileIds()) {
      const entry = state.index.get(file);
      const frozen = this.freeze(file, entry);
      if (frozen !== null) {
        this.skipped.set(file, frozen);
      }
      if (!entry) {
        continue;
      }
      const disk = this.scan.tracked.get(file);
      const missing = disk?.kind === "deleted" || disk?.kind === "unsure";
      if (frozen === "frozen" && !entry.frozen) {
        writes.push({
          table: "index",
          key: file,
          value: { ...entry, frozen: true },
        });
      } else if (frozen !== "frozen" && entry.frozen && missing) {
        // What happened to the file while it was frozen does not count: it
        // comes back.
        this.skipped.delete(file);
        writes.push({ table: "index", key: file, value: undefined });
      } else if (frozen === null && entry.frozen) {
        const { frozen: _, ...rest } = entry;
        writes.push({ table: "index", key: file, value: rest });
      }
    }
    await state.save(writes);
    await this.recoverContents();
    this.holdDeletions();
  }

  /**
   * Ask the server again for the lost contents that this disk still waits for.
   *
   * @throws {RemoteError} When the synchronization cannot go on.
   */
  private async recoverContents(): Promise<void> {
    const { index, isUsable, journal, packs } = this.context.state;
    if ([...packs.values()].every((pack) => pack.available)) {
      return;
    }
    for (const file of journal.fileIds()) {
      const groups = this.skipped.has(file)
        ? []
        : journal.graph(file)!.groups();
      for (const { hash } of groups.map((group) => group.state)) {
        if (
          hash === null ||
          hash === index.get(file)?.hash ||
          journal.chunksOf(hash, isUsable) !== null
        ) {
          continue;
        }
        try {
          await this.reader.recover(hash);
        } catch (error) {
          if (!isPassing(error)) {
            throw error;
          }
          return;
        }
      }
    }
  }

  /**
   * Determine if a file is left alone, and report the reason.
   *
   * @param file The file identifier.
   * @param entry The index entry, if any.
   * @returns Whether it is frozen, waits for the next cycle, or neither.
   */
  private freeze(
    file: string,
    entry: IndexEntry | undefined,
  ): "frozen" | "waiting" | null {
    const { state, settings, vault } = this.context;
    const graph = state.journal.graph(file)!;
    const head = lastOf(graph.groups()[graph.groups().length - 1]!);
    if (
      !entry &&
      // The half of a new file may still be on the disk.
      !this.busy.has(file) &&
      graph.groups().every((group) => group.state.hash === null)
    ) {
      return null;
    }
    const found = this.scan.tracked.get(file);
    const disk = found?.kind === "present" ? found.file : undefined;
    const shown = entry?.localPath ?? head.state.path;
    const report = (
      code: Parameters<ProblemList["add"]>[1],
      detail: string,
    ): "frozen" => {
      this.problems.add(file, code, detail, shown);
      return "frozen";
    };

    if (this.busy.has(file)) {
      // The version that could not be written may not be the last one anymore.
      const writing = state.intents.get(file)?.hash ?? head.state.hash;
      const refusal =
        state.refusals.get(refusalKey(file, writing)) ??
        state.refusals.get(refusalKey(file, head.state.hash));
      return refusal ? report(refusal.code, refusal.detail) : "waiting";
    }
    if (found?.kind === "excluded") {
      return "frozen";
    }
    const refused = graph
      .heads()
      .find((node) => node.versions[0]!.change.refused !== undefined);
    if (refused) {
      return report("change-invalid", refused.versions[0]!.change.refused!);
    }
    const placed = entry?.path === head.state.path;
    if (!placed && head.state.hash !== null) {
      const ignored = ignoredPath(this.context, head.state.path);
      if (ignored !== null) {
        // The file stays here under its old path: what is typed in it waits.
        return disk
          ? report(ignored, "Another device moved this file there.")
          : "frozen";
      }
      const reason = vault.nameProblem(head.state.path);
      if (reason !== null) {
        return report("name-impossible", reason);
      }
    }
    if (graph.gaps().length > 0 && !this.continues(file)) {
      return report("history-incomplete", `${graph.gaps().length} missing.`);
    }
    if (found?.kind === "placeholder") {
      return report("not-downloaded", "The cloud service keeps this file.");
    }
    if (found?.kind === "unreadable") {
      return report("read-failed", "The file cannot be read.");
    }
    const size = Math.max(
      disk?.size ?? 0,
      head.state.hash === null ? 0 : (head.versions[0]!.change.size ?? 0),
    );
    // Deleting a file that did not change moves no content.
    const isLeaving = head.state.hash === null && disk?.hash === entry?.hash;
    if (isTooLarge(size, settings.maxSize) && !isLeaving) {
      return report("too-large", String(size));
    }
    const local = disk && entry && versionPath(entry, disk.localPath, false);
    const invalid = local === undefined ? null : pathProblem(local);
    if (invalid !== null) {
      return report("path-invalid", invalid);
    }
    const hashes = graph.heads().map((node) => node.state.hash);
    for (const hash of [disk?.hash, ...hashes]) {
      const refusal = hash && state.refusals.get(refusalKey(file, hash));
      if (refusal) {
        return report(refusal.code, refusal.detail);
      }
    }
    if (found?.kind === "unsure") {
      return "waiting";
    }
    return this.problems.postpone(file) ? "waiting" : null;
  }

  /**
   * Determine if the user asked to go on without the missing history.
   *
   * @param file The file identifier.
   * @returns Whether there is such a request.
   */
  private continues(file: string): boolean {
    return [...this.context.state.requests.values()].some(
      (request) => request.kind === "continue" && request.file === file,
    );
  }

  /**
   * Hold back the local deletions when there are too many of them.
   */
  private holdDeletions(): void {
    const { state } = this.context;
    const deletions = [...state.index.values()]
      .filter(
        ({ file, base }) =>
          base !== null &&
          !this.skipped.has(file) &&
          this.scan.tracked.get(file)?.kind === "deleted" &&
          // A file that is deleted everywhere is not lost by this deletion.
          state.journal
            .graph(file)!
            .groups()
            .some((group) => group.state.hash !== null),
      )
      .map(({ file, base, localPath }) => ({
        file,
        base: base!,
        path: localPath,
        side: "local" as const,
      }));
    for (const file of this.guard.hold(deletions, this.scan.empty)) {
      this.skipped.set(file, "waiting");
    }
  }

  /**
   * Put in the index the local files that the journal already knows.
   */
  private async adoptUntracked(): Promise<void> {
    const { state } = this.context;
    const writes: LocalWrite[] = [];
    for (const [localPath, match] of await matchLocal(
      this.context,
      this.scan.untracked,
    )) {
      const disk = this.scan.untracked.get(localPath)!;
      let entry: IndexEntry | undefined;
      if (match.kind === "adopt") {
        entry = {
          file: match.file,
          path: match.node.state.path,
          base: match.node.id,
          ...disk,
        };
      } else if (match.kind === "keep-both") {
        const file = this.copyId(`${match.other}:${disk.hash}`);
        const graph = state.journal.graph(file);
        if (graph && !state.index.has(file) && !state.get("keepLocal")) {
          // Another device, or this one before, already kept this content.
          entry = { file, path: graph.first().state.path, base: null, ...disk };
        }
      }
      if (entry) {
        this.track(entry, disk);
        writes.push(
          { table: "index", key: entry.file, value: entry },
          { table: "hashes", key: localPath, value: undefined },
        );
      }
    }
    if (state.get("firstDone") !== true) {
      writes.push(...this.noteInitial());
    }
    await state.save(writes);
  }

  /**
   * Note which files of the start of a rebuild are still not tracked.
   *
   * @returns The write to do, if anything changed.
   */
  private noteInitial(): LocalWrite[] {
    const { untracked, unreadable } = this.scan;
    const listed = this.context.state.get("initial");
    const initial = new Set(listed);
    const left = [...untracked.keys(), ...unreadable].filter(
      (path) => !listed || initial.has(path),
    );
    return listed?.length === left.length ? [] : [setMeta("initial", left)];
  }

  /**
   * Note that a file of the scan cannot be read after all.
   *
   * Call `prepare` afterwards, to leave the file alone.
   *
   * @param file The file identifier.
   * @param localPath The path on this disk.
   */
  markUnreadable(file: string, localPath: string): void {
    const { tracked, unreadable, untracked } = this.scan;
    if (!untracked.delete(localPath)) {
      tracked.set(file, { kind: "unreadable" });
      return;
    }
    unreadable.push(localPath);
    this.problems.add(
      localPath,
      "read-failed",
      "The file cannot be read.",
      localPath,
    );
  }

  /**
   * Remember that a file is tracked from now on.
   *
   * @param entry The new index entry, or `null` when the file is forgotten.
   * @param disk The file on the disk.
   * @param file The file identifier.
   */
  track(
    entry: IndexEntry | null,
    disk: DiskFile | null,
    file = entry!.file,
  ): void {
    if (disk) {
      this.scan.untracked.delete(disk.localPath);
    }
    if (entry && disk) {
      this.scan.tracked.set(file, {
        kind: "present",
        renamed: false,
        file: disk,
      });
    } else {
      this.scan.tracked.delete(file);
    }
  }

  /**
   * Compute the hidden identifier of a copy.
   *
   * @param value The value that every device computes the same way.
   * @returns The file identifier.
   */
  private copyId(value: string): string {
    return hiddenId(this.context.keys.identBits, "copy", value);
  }

  /**
   * Plan everything there is to send.
   *
   * @returns The versions and the commit keys that they were planned for.
   */
  async plan(): Promise<SendPlan> {
    const parents: string[] = [];
    for (let attempt = 0; ; attempt++) {
      const keys = this.reserve(parents);
      const units = await this.planUnits(keys);
      const late = units.flatMap((unit) => [
        ...unit.local
          .flatMap((draft) => draft.parents)
          .filter((key) => key >= keys.local),
        ...unit.computed
          .flatMap((draft) => draft.parents)
          .filter((key) => key !== keys.local && key >= keys.computed),
      ]);
      if (late.length === 0) {
        return { units, keys };
      }
      if (attempt >= KEY_TRIES) {
        return {
          keys,
          units: units.filter((unit) =>
            [...unit.local, ...unit.computed].every((draft) =>
              draft.parents.every((key) => !late.includes(key)),
            ),
          ),
        };
      }
      // Another device has a clock that is ahead: a version always comes
      // after the ones it replaces.
      parents.push(...late);
    }
  }

  /**
   * Reserve the commit keys of the next batch.
   *
   * @param parents The commits that must come before.
   * @returns The keys.
   */
  private reserve(parents: string[]): ReservedKeys {
    const { state, now, random } = this.context;
    const at = nextCommitTime(now(), parents, state.get("lastTime") ?? 0);
    return {
      local: commitKey(at, random(8)),
      computed: commitKey(at + 1, random(8)),
    };
  }

  /**
   * Get the names of the copies made by the next batch.
   *
   * @param keys The commit keys of the batch.
   * @returns The naming rules.
   */
  private naming(keys: ReservedKeys): CopyNaming {
    const { state, device } = this.context;
    return {
      copyId: (value) => this.copyId(value),
      exists: (file) => state.journal.graph(file) !== undefined,
      author: (commit) => ({
        at: commitTime(commit),
        device:
          commit === keys.local || commit === keys.computed
            ? device.name
            : (state.journal.commits.get(commit)?.body.device.name ??
              device.name),
      }),
    };
  }

  /**
   * Plan the versions of each file, then the ones that several files need.
   *
   * @param keys The commit keys of the batch.
   * @returns The versions to send.
   */
  private async planUnits(keys: ReservedKeys): Promise<Unit[]> {
    const { state } = this.context;
    const naming = this.naming(keys);
    const units = new Map<string, Unit>();
    const graphs = new Map<string, FileGraph>();
    const adopted: LocalWrite[] = [];
    const lost = [...state.packs.values()].some((pack) => !pack.available);

    for (const entry of [...state.index.values()]) {
      const { file } = entry;
      const found = this.scan.tracked.get(file);
      if (
        this.skipped.has(file) ||
        (found?.kind !== "present" && found?.kind !== "deleted")
      ) {
        continue;
      }
      const disk = found.kind === "present" ? found.file : null;
      const graph = state.journal.graph(file);
      if (entry.base === null || !graph?.node(entry.base)) {
        if (disk?.hash !== entry.hash || !graph) {
          // It changed before it could move: it is an ordinary file again.
          adopted.push({ table: "index", key: file, value: undefined });
          this.track(null, null, file);
        }
        continue;
      }
      const plan = planTracked({
        entry,
        disk,
        path: disk
          ? versionPath(
              entry,
              disk.localPath,
              found.kind === "present" && found.renamed,
            )
          : entry.path,
        graph,
        contentLost:
          lost &&
          disk !== null &&
          disk.size > 0 &&
          state.journal.chunksOf(entry.hash, state.isUsable) === null,
        keys,
        contents: new Map(),
      });
      if (plan.adopt !== undefined) {
        adopted.push({
          table: "index",
          key: file,
          value: plan.adopt ?? undefined,
        });
        this.track(plan.adopt, disk, file);
        continue;
      }
      if (plan.local) {
        units.set(file, { local: [plan.local], computed: [], requests: [] });
        graphs.set(file, plan.graph);
      }
    }
    await state.save(adopted);
    await this.planUntracked(keys, units, graphs, naming);
    await this.planRequests(keys, units, graphs);
    await this.planMerges(units, graphs, naming);
    this.planCollisions(units, graphs, naming);
    return [...new Set(units.values())].filter(
      ({ local, computed }) => local.length + computed.length > 0,
    );
  }

  /**
   * Plan the local files that the journal does not know.
   *
   * @param keys The commit keys of the batch.
   * @param units The versions planned so far, to complete.
   * @param graphs The histories with the planned versions, to complete.
   * @param naming The names of the copies.
   */
  private async planUntracked(
    keys: ReservedKeys,
    units: Map<string, Unit>,
    graphs: Map<string, FileGraph>,
    naming: CopyNaming,
  ): Promise<void> {
    const { state, settings, device, now } = this.context;
    const { journal } = state;
    for (const [localPath, match] of await matchLocal(
      this.context,
      this.scan.untracked,
    )) {
      const disk = this.scan.untracked.get(localPath)!;
      const path = localPath.normalize("NFC");
      const invalid = pathProblem(path);
      if (invalid !== null) {
        this.problems.add(localPath, "path-invalid", invalid, localPath);
        continue;
      }
      if (isTooLarge(disk.size, settings.maxSize)) {
        this.problems.add(localPath, "too-large", String(disk.size), localPath);
        continue;
      }
      const refusal = state.refusals.get(refusalKey(localPath, disk.hash));
      if (refusal) {
        this.problems.add(localPath, refusal.code, refusal.detail, localPath);
        continue;
      }
      const draft: Draft = {
        file: hex(this.context.random(16)),
        parents: [],
        path,
        content: {
          hash: disk.hash,
          size: disk.size,
          ...(disk.mtime < 0 ? {} : { mtime: disk.mtime }),
          source: { kind: "disk", localPath },
        },
        origin: "edit",
      };
      let base: string | null = keys.local;
      const computed: Draft[] = [];
      if (match.kind === "adopt") {
        // The history changed since the start of the cycle.
        continue;
      } else if (match.kind === "restore") {
        if (this.skipped.has(match.file)) {
          continue;
        }
        const heads = journal.graph(match.file)!.heads();
        draft.file = match.file;
        draft.parents = parentsOf(heads);
        // The folder may have another case on this disk.
        draft.path = heads[heads.length - 1]!.state.path;
        draft.origin = "restore";
      } else if (match.kind === "keep-both") {
        if (this.skipped.has(match.other)) {
          continue;
        }
        const graph = journal.graph(match.other)!;
        if (state.get("keepLocal")) {
          const head = lastOf(graph.groups()[graph.groups().length - 1]!);
          const { at, device: author } = naming.author(head.id);
          if (this.isReachable(head.state.hash!, undefined)) {
            computed.push({
              file: match.other,
              parents: parentsOf(graph.heads()),
              path: conflictPath(path, at, author, match.other),
              content: contentOf(head),
              origin: "collision",
              counterpart: draft.file,
            });
          } else {
            this.reportLost(match.other, path);
          }
        } else {
          draft.file = this.copyId(`${match.other}:${disk.hash}`);
          if (journal.graph(draft.file)) {
            continue;
          }
          draft.path = conflictPath(
            path,
            disk.mtime < 0 ? now() : disk.mtime,
            device.name,
            draft.file,
          );
          draft.origin = "conflict-copy";
          draft.counterpart = match.other;
          base = null;
        }
      }
      draft.entry = { file: draft.file, path: draft.path, base, ...disk };
      const unit: Unit = { local: [draft], computed, requests: [] };
      units.set(draft.file, unit);
      for (const { file } of computed) {
        units.set(file, unit);
      }
      graphs.set(
        draft.file,
        (journal.graph(draft.file) ?? new FileGraph([])).with({
          commit: keys.local,
          change: toChange(draft),
        }),
      );
    }
  }

  /**
   * Plan the merges of the files with several heads.
   *
   * @param units The versions planned so far, to complete.
   * @param graphs The histories with the planned versions.
   * @param naming The names of the copies.
   *
   * @throws {RemoteError} When the synchronization cannot go on.
   */
  private async planMerges(
    units: Map<string, Unit>,
    graphs: Map<string, FileGraph>,
    naming: CopyNaming,
  ): Promise<void> {
    const { journal } = this.context.state;
    for (const file of journal.fileIds()) {
      if (
        this.failure &&
        (this.failure.kind === "waiting" || this.reader.isDown)
      ) {
        return;
      }
      this.context.check();
      const graph = graphs.get(file) ?? journal.graph(file)!;
      const unit = units.get(file);
      if (
        this.skipped.has(file) ||
        this.postponed.has(file) ||
        graph.groups().length < 2 ||
        unit?.computed.some((draft) => draft.file === file)
      ) {
        continue;
      }
      let drafts: Draft[] | null;
      try {
        drafts = await this.merge(file, graph, unit, naming);
      } catch (error) {
        if (!isPassing(error)) {
          throw error;
        }
        // What the disk has does not need the merge to be sent first.
        this.failure = error;
        this.postponed.add(file);
        continue;
      }
      if (drafts) {
        const target = unit ?? { local: [], computed: [], requests: [] };
        target.computed.push(...drafts);
        units.set(file, target);
      }
    }
  }

  /**
   * Plan one merge, loading the contents that it needs.
   *
   * @param file The file identifier.
   * @param graph The history with the version of the disk.
   * @param unit The version of the disk, if any.
   * @param naming The names of the copies.
   * @returns The versions, or `null` when a content is missing for now.
   *
   * @throws {RemoteError} When the server cannot be reached.
   */
  private async merge(
    file: string,
    graph: FileGraph,
    unit: Unit | undefined,
    naming: CopyNaming,
  ): Promise<Draft[] | null> {
    const contents = new Map<string, Uint8Array | null>();
    for (;;) {
      try {
        const drafts = planMerge(file, graph, contents, naming);
        if (this.lostAmong(drafts, unit).length > 0) {
          this.reportLost(file, graph.groups()[0]!.state.path);
          return null;
        }
        return drafts;
      } catch (error) {
        if (!(await this.load(error, contents, unit?.local ?? []))) {
          return null;
        }
      }
    }
  }

  /**
   * Load the contents that a merge asks for.
   *
   * @param error What the merge threw.
   * @param contents The loaded contents, to complete.
   * @param local The versions of the disk, which nothing else holds yet.
   * @returns Whether the merge can go on. When the user is typing, it waits
   *   for the next cycle.
   *
   * @throws {RemoteError} When the server cannot be reached.
   * @throws {Error} When the merge failed for another reason.
   */
  private async load(
    error: unknown,
    contents: Map<string, Uint8Array | null>,
    local: Draft[],
  ): Promise<boolean> {
    if (!(error instanceof NeedsContent)) {
      throw error;
    }
    const { journal } = this.context.state;
    for (const hash of error.hashes) {
      const content = local.find(
        (draft) =>
          draft.content?.hash === hash && draft.content.source.kind === "disk",
      )?.content;
      const source = content?.source;
      const size =
        content?.size ?? journal.versionsWith(hash)[0]?.change.size ?? 0;
      if (size > MAX_TEXT) {
        // It would not be merged line by line: nobody has to read it.
        contents.set(hash, null);
      } else if (source?.kind === "disk") {
        const read = await readDisk(this.context, source.localPath);
        if (read?.file.hash !== hash) {
          return false;
        }
        contents.set(hash, read.bytes);
      } else {
        contents.set(hash, await this.reader.find(hash));
      }
    }
    return true;
  }

  /**
   * Determine if a content can be cited by a new version.
   *
   * @param hash The SHA-256 of the content.
   * @param unit The versions sent with it.
   * @returns Whether the journal or the disk still has it.
   */
  private isReachable(hash: string, unit: Unit | undefined): boolean {
    const { journal, isUsable } = this.context.state;
    return (
      journal.chunksOf(hash, isUsable) !== null ||
      unit?.local.some(({ content }) => content?.hash === hash) === true
    );
  }

  /**
   * Find the versions whose content cannot be cited.
   *
   * @param drafts The versions to send.
   * @param unit What is sent with them.
   * @returns The versions that must not leave.
   */
  private lostAmong(drafts: Draft[], unit: Unit | undefined): Draft[] {
    return drafts.filter(
      ({ content }) =>
        content?.source.kind === "known" &&
        content.size > 0 &&
        !this.isReachable(content.hash, unit),
    );
  }

  /**
   * Report a file whose content nobody gives anymore.
   *
   * @param file The file identifier.
   * @param path The path to show.
   */
  private reportLost(file: string, path: string): void {
    this.problems.add(
      file,
      "content-missing",
      "The server lost a version that is needed.",
      path,
    );
  }

  /**
   * Plan what the user asked for.
   *
   * @param keys The commit keys of the batch.
   * @param units The versions planned so far, to complete.
   * @param graphs The histories with the planned versions.
   *
   * @throws {RemoteError} When the synchronization cannot go on.
   */
  private async planRequests(
    keys: ReservedKeys,
    units: Map<string, Unit>,
    graphs: Map<string, FileGraph>,
  ): Promise<void> {
    const { state } = this.context;
    const useless: LocalWrite[] = [];
    for (const request of state.requests.values()) {
      let drafts: Draft[] | "useless";
      try {
        drafts = await this.carryOut(request, units, graphs, keys);
      } catch (error) {
        if (!isPassing(error)) {
          throw error;
        }
        // The contents to merge cannot be read now: the request waits.
        continue;
      }
      if (drafts === "useless") {
        useless.push({ table: "requests", key: request.id, value: undefined });
        continue;
      }
      const files = [...new Set(drafts.map(({ file }) => file))];
      if (
        files.length === 0 ||
        files.some(
          (file) =>
            // Whatever keeps a file from being synchronized, it can go away.
            (this.skipped.has(file) && request.kind !== "remove") ||
            (units.get(file)?.computed.length ?? 0) > 0,
        )
      ) {
        // The file is busy: the request waits for the next plan.
        continue;
      }
      const unit: Unit = {
        local: files.flatMap((file) => units.get(file)?.local ?? []),
        computed: drafts,
        requests: [request.id],
      };
      try {
        for (const { content } of this.lostAmong(drafts, unit)) {
          await this.reader.recover(content!.hash);
        }
      } catch (error) {
        if (!isPassing(error)) {
          throw error;
        }
        // Nothing says that the content is lost: the request waits.
        continue;
      }
      const [lost] = this.lostAmong(drafts, unit);
      if (lost) {
        this.reportLost(lost.file, lost.path);
        useless.push({ table: "requests", key: request.id, value: undefined });
        continue;
      }
      for (const file of files) {
        units.set(file, unit);
      }
    }
    await state.save(useless);
  }

  /**
   * Build the versions that carry out a request.
   *
   * @param request The request of the user.
   * @param units The versions planned so far.
   * @param graphs The histories with the planned versions.
   * @param keys The commit keys of the batch.
   * @returns The versions, none when the request has to wait, or `useless`
   *   when there is nothing left to do.
   *
   * @throws {RemoteError} When the server cannot be reached.
   */
  private async carryOut(
    request: UserRequest,
    units: Map<string, Unit>,
    graphs: Map<string, FileGraph>,
    keys: ReservedKeys,
  ): Promise<Draft[] | "useless"> {
    const { journal } = this.context.state;
    const graphOf = (file: string): FileGraph | undefined =>
      graphs.get(file) ?? journal.graph(file);
    if (request.kind === "restore") {
      const graph = graphOf(request.file);
      const node = graph?.node(request.commit);
      if (!graph || !node || node.state.hash === null) {
        return "useless";
      }
      const groups = graph.groups();
      const now = groups[groups.length - 1]!.state;
      if (groups.length === 1 && now.hash === node.state.hash) {
        return "useless";
      }
      let { path } = now;
      if (now.hash === null) {
        path = node.state.path;
        if (this.isTaken(path, request.file, graphs)) {
          path = restoredPath(path, commitTime(keys.computed));
        }
      }
      return [
        {
          file: request.file,
          parents: parentsOf(graph.heads()),
          path,
          content: contentOf(node),
          origin: "restore",
        },
      ];
    }
    if (request.kind === "continue") {
      const graph = graphOf(request.file);
      if (!graph || graph.gaps().length === 0) {
        return "useless";
      }
      const groups = graph.groups();
      const last = lastOf(groups[groups.length - 1]!);
      return [
        {
          file: request.file,
          parents: [...parentsOf(graph.heads()), ...graph.gaps()].sort(compare),
          path: last.state.path,
          content: last.state.hash === null ? null : contentOf(last),
          origin: "edit",
        },
      ];
    }
    if (request.kind === "remove") {
      const graph = graphOf(request.file);
      return graph ? this.remove(request.file, graph) : "useless";
    }
    return this.resolve(request, units, graphOf);
  }

  /**
   * Build the version that deletes a file, whatever its state.
   *
   * @param file The file identifier.
   * @param graph The history with the planned version.
   * @returns The deletion, or `useless` when the file is deleted already.
   */
  private remove(file: string, graph: FileGraph): Draft[] | "useless" {
    const heads = graph.heads();
    const isDeleted = heads.every(
      ({ state, versions }) =>
        state.hash === null && versions[0]!.change.refused === undefined,
    );
    if (isDeleted && graph.gaps().length === 0) {
      return "useless";
    }
    const paths = [...graph.nodes.values()]
      .map(({ state }) => state.path)
      .filter((path) => pathProblem(path) === null);
    return [
      {
        file,
        parents: [...parentsOf(heads), ...graph.gaps()].sort(compare),
        path: paths.pop() ?? UNKNOWN_PATH,
        content: null,
        origin: "edit",
      },
    ];
  }

  /**
   * Build the versions that resolve a conflict.
   *
   * The answer is about the version of the copy that the user saw. When its
   * content or its name changed since, the copy stays: someone works in it.
   *
   * @param request The choice of the user.
   * @param units The versions planned so far.
   * @param graphOf The histories with the planned versions.
   * @returns The versions, none when the user is typing in one of the files,
   *   or `useless` when the conflict is closed.
   *
   * @throws {RemoteError} When the server cannot be reached.
   */
  private async resolve(
    request: Extract<UserRequest, { kind: "resolve" }>,
    units: Map<string, Unit>,
    graphOf: (file: string) => FileGraph | undefined,
  ): Promise<Draft[] | "useless"> {
    const received = this.context.state.journal.graph(request.copy);
    const copy = graphOf(request.copy);
    const seen = received?.node(request.seen);
    if (
      !received ||
      !copy ||
      !seen ||
      received.groups().some(({ nodes }) => !nodes.includes(seen))
    ) {
      return "useless";
    }
    const heads = copy.groups();
    const last = lastOf(heads[heads.length - 1]!);
    if (
      last.state.hash === null ||
      (request.action === "keep-current" && !sameState(last.state, seen.state))
    ) {
      return "useless";
    }
    const parents = parentsOf(copy.heads());
    if (request.action === "keep-both") {
      return [
        {
          file: request.copy,
          parents,
          path: last.state.path,
          content: contentOf(last),
          origin: "edit",
        },
      ];
    }
    const drafts: Draft[] = [
      {
        file: request.copy,
        parents,
        path: last.state.path,
        content: null,
        origin: "edit",
      },
    ];
    if (request.action === "take-other") {
      const file = [...copy.nodes.values()]
        .map((node) => node.versions[0]!.change.counterpart)
        .find((other) => other !== undefined);
      const original = file === undefined ? undefined : graphOf(file);
      if (file === undefined || !original) {
        return "useless";
      }
      const groups = original.groups();
      const now = groups[groups.length - 1]!.state;
      const content = await this.taken(
        original,
        request.copy,
        now,
        last,
        [file, request.copy].flatMap((one) => units.get(one)?.local ?? []),
      );
      if (content === "typing") {
        return [];
      }
      if (content) {
        drafts.unshift({
          file,
          parents: parentsOf(original.heads()),
          path: now.path,
          content,
          origin: "edit",
        });
      }
    }
    return drafts;
  }

  /**
   * Get the content that a file takes from its conflict copy.
   *
   * @param original The history of the file.
   * @param copy The file identifier of the copy.
   * @param now The state of the file.
   * @param other The last version of the copy.
   * @param local The versions of the disk for both.
   * @returns The content, `null` when the file has it already, or `typing`
   *   when one of them changes at this moment.
   *
   * @throws {RemoteError} When the server cannot be reached.
   */
  private async taken(
    original: FileGraph,
    copy: string,
    now: FileState,
    other: VersionNode,
    local: Draft[],
  ): Promise<Draft["content"] | "typing"> {
    if (now.hash === null) {
      return contentOf(other);
    }
    const contents = new Map<string, Uint8Array | null>();
    for (;;) {
      try {
        const { hash, text } = takeOther(
          original,
          copy,
          now.path,
          now.hash,
          other.state.hash!,
          contents,
        );
        if (text !== undefined) {
          return {
            hash,
            size: utf8(text).length,
            source: { kind: "text", text },
          };
        }
        return hash === now.hash ? null : contentOf(other);
      } catch (error) {
        if (!(await this.load(error, contents, local))) {
          return "typing";
        }
      }
    }
  }

  /**
   * Determine if another live file has a path.
   *
   * @param path The path to look for.
   * @param file The file that wants it.
   * @param graphs The histories with the planned versions.
   * @returns Whether the path is taken.
   */
  private isTaken(
    path: string,
    file: string,
    graphs: Map<string, FileGraph>,
  ): boolean {
    const { journal } = this.context.state;
    const has = (graph: FileGraph): boolean =>
      graph
        .groups()
        .some(({ state }) => state.hash !== null && state.path === path);
    return (
      journal
        .filesAt(path)
        .some(
          (other) =>
            other !== file && has(graphs.get(other) ?? journal.graph(other)!),
        ) || [...graphs].some(([other, graph]) => other !== file && has(graph))
    );
  }

  /**
   * Plan the files that would share a path.
   *
   * @param units The versions planned so far, to complete.
   * @param graphs The histories with the planned versions.
   * @param naming The names of the copies.
   */
  private planCollisions(
    units: Map<string, Unit>,
    graphs: Map<string, FileGraph>,
    naming: CopyNaming,
  ): void {
    const { journal } = this.context.state;
    const planned = new Map<string, Draft>();
    for (const unit of new Set(units.values())) {
      for (const draft of unit.computed) {
        planned.set(draft.file, draft);
      }
    }
    const byPath = new Map<string, LiveFile[]>();
    const add = (live: LiveFile): void => {
      const same = byPath.get(live.state.path);
      if (same) {
        same.push(live);
      } else {
        byPath.set(live.state.path, [live]);
      }
    };
    for (const file of new Set([...journal.fileIds(), ...graphs.keys()])) {
      const graph = graphs.get(file) ?? journal.graph(file)!;
      const groups = graph.groups();
      if (planned.has(file) || groups.length !== 1) {
        continue;
      }
      const head = lastOf(groups[0]!);
      if (head.state.hash !== null) {
        add({
          file,
          state: head.state,
          first: graph.first().id,
          heads: parentsOf(graph.heads()),
          content: contentOf(head),
        });
      }
    }
    const moving = new Set(
      [...planned.values()]
        .filter((draft) => draft.content)
        .map(({ path }) => path),
    );
    for (const [path, live] of byPath) {
      if (
        live.length < 2 ||
        // The versions planned at this path arrive first.
        moving.has(path) ||
        live.some(({ file }) => this.skipped.has(file))
      ) {
        continue;
      }
      // A lost content cannot get another name, and does not keep its path.
      const files = live.filter(({ file, content }) => {
        const isWhole = this.isReachable(content.hash, units.get(file));
        if (!isWhole) {
          this.reportLost(file, path);
        }
        return isWhole;
      });
      for (const draft of planCollision(files, naming)) {
        const unit = units.get(draft.file) ?? {
          local: [],
          computed: [],
          requests: [],
        };
        unit.computed.push(draft);
        units.set(draft.file, unit);
      }
    }
  }
}
