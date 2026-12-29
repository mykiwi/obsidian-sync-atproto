import type {
  CycleOutcome,
  CycleReport,
  DiskEvent,
  DiskResult,
  HeldDeletion,
  Intent,
  LocalWrite,
  Preview,
  ProblemCode,
  ProgressBytes,
  UserRequest,
} from "../contracts.js";
import { hex } from "../crypto/bytes.js";
import { isCompressible } from "../format/paths.js";
import { lastOf } from "../history/graph.js";
import { RemoteError } from "../remote/errors.js";
import { Applier, findTargets, type Target } from "./apply.js";
import { buildBatch, sizeLeft } from "./batch.js";
import { ContentReader, PartialError } from "./contents.js";
import type { SyncContext } from "./context.js";
import { DiskWriter, refusalKey } from "./disk.js";
import { DeletionGuard } from "./guard.js";
import type { Unit } from "./plan.js";
import { matchLocal, Planner } from "./planner.js";
import { ProblemList } from "./problems.js";
import { receive } from "./receive.js";
import { ignoredPath, isTooLarge, scan } from "./scan.js";
import { type Delivery, send, settlePending } from "./send.js";
import { setMeta, type SyncState } from "./state.js";
import { CycleEnd, outcomeOf } from "./stop.js";
import { Uploads } from "./uploads.js";

/**
 * How far a sending is, over all its cycles.
 */
interface Sending {
  /**
   * The names of the files sent since it began.
   */
  sent: Set<string>;

  /**
   * The number of files sent, and of the ones that are left.
   */
  total: number;

  /**
   * The size of the contents.
   */
  bytes: ProgressBytes;

  /**
   * The versions of the batch whose arrival is not known yet, and the size of
   * their contents that no upload counted.
   */
  leaving: { units: Unit[]; size: number } | null;

  /**
   * Indicates if it is what the user waits for, rather than the check of the
   * files.
   */
  isShown: boolean;
}

/**
 * The smallest pack that the engine tries when a server refuses larger ones.
 */
const MIN_PACK = 64 * 1024;

/**
 * The number of versions that one cycle may send for a file.
 *
 * A file never needs more than a few. Above, two rules undo each other, and
 * the cycle would write to the server for ever.
 */
const MAX_VERSIONS = 12;

/**
 * The number of batches that the server may refuse during one cycle.
 *
 * Isolating a refused file takes about ten of them. The next cycle goes on
 * with what is left.
 */
const MAX_REFUSALS = 40;

/**
 * The number of failed uploads in a row after which no other one is tried.
 */
const MAX_FAILURES = 3;

/**
 * What an engine is built from.
 */
export type EngineOptions = Omit<SyncContext, "check" | "uploads">;

/**
 * A user request that is not recorded yet.
 *
 * An answer to a conflict is about the last version of the copy, unless it
 * names another one.
 */
export type NewRequest =
  | {
      [K in UserRequest["kind"]]: Omit<Extract<UserRequest, { kind: K }>, "id">;
    }[UserRequest["kind"]]
  | Omit<Extract<UserRequest, { kind: "resolve" }>, "id" | "seen">;

/**
 * The options of a cycle.
 */
export interface CycleOptions {
  /**
   * The check to pass before anything is sent or written. It runs once the
   * reception is over, and is told if the keyring changed on the server. The
   * cycle ends there when it answers `false`.
   */
  onReceived?: (keyringMoved: boolean) => Promise<boolean>;
}

/**
 * The operations on the disk, where a failed download concerns one file.
 */
class PatientWriter extends DiskWriter {
  /**
   * Create a new patient writer instance.
   *
   * @param context The context of the cycle.
   * @param contents The contents of the versions.
   * @param problems The problems of the cycle.
   */
  constructor(
    context: SyncContext,
    private readonly contents: ContentReader,
    problems: ProblemList,
  ) {
    super(context, contents, problems);
  }

  /**
   * Run an operation, unless the server does not give its content for now.
   *
   * The download comes before anything is recorded or done: after a failure,
   * the file is as it was, and the next cycle tries again.
   *
   * @param intent The operation.
   * @returns Whether the disk has the target state.
   *
   * @throws {RemoteError} When the server answers nothing anymore.
   */
  override async run(intent: Intent): Promise<boolean> {
    try {
      return await super.run(intent);
    } catch (error) {
      this.contents.tolerate(error);
      return false;
    }
  }
}

/**
 * The synchronization of one vault with its journal.
 *
 * The local contents are sent first, and the disk changes afterwards: whatever
 * the engine replaces is already in the journal.
 */
export class SyncEngine {
  /**
   * What the steps of a cycle work with.
   */
  private readonly context: SyncContext;

  /**
   * The contents of the remote packs.
   */
  private readonly reader: ContentReader;

  /**
   * Indicates if a cycle is running.
   */
  private running = false;

  /**
   * Indicates if the running cycle has to end at its next step.
   */
  private interrupted = false;

  /**
   * The large files whose upload failed, by path, until a cycle has nothing
   * else to send.
   */
  private readonly putOff = new Map<string, RemoteError>();

  /**
   * Indicates if the last cycle gave up a batch, to plan it again.
   */
  private hasGivenUp = false;

  /**
   * How far the sending is, or `null` when nothing is being sent.
   *
   * It goes on from one cycle to the next, because each batch of large files
   * ends its cycle.
   */
  private sending: Sending | null = null;

  /**
   * Indicates if the sending of a large file goes on during the next cycle.
   */
  private hasPaused = false;

  /**
   * The contents of the copies that the user asked for, until they are written.
   */
  private readonly copying = new Set<string>();

  /**
   * Indicates if the partial files of an earlier session were looked at.
   */
  private hasSwept = false;

  /**
   * Create a new sync engine instance.
   *
   * @param options What the steps of a cycle work with.
   */
  constructor(options: EngineOptions) {
    const check = (): void => {
      if (this.interrupted) {
        throw new CycleEnd({ kind: "done" });
      }
    };
    this.context = {
      ...options,
      check,
      uploads: new Uploads(options.now),
      onProgress: (progress) => {
        // Progress is told between two files.
        check();
        if (this.sending?.isShown) {
          if (progress.phase === "checking-files") {
            // Between two batches, the files are checked again. What the user
            // waits for is still the sending.
            return;
          }
          if (progress.phase === "reading-history") {
            // Another device wrote a lot since the last batch.
            this.sending.isShown = false;
          }
        }
        options.onProgress(progress);
      },
    };
    this.reader = new ContentReader(this.context);
  }

  /**
   * End the running cycle at its next step, if there is one.
   *
   * Nothing stays half done. The report says `done` with nothing more to do,
   * but the first synchronization does not count as finished.
   */
  interrupt(): void {
    this.interrupted = this.running;
  }

  /**
   * Get the local state, for the screens.
   *
   * @returns The state, to be read only.
   */
  get state(): SyncState {
    return this.context.state;
  }

  /**
   * Record a rename or a deletion that the user made in Obsidian.
   *
   * @param event What happened.
   */
  async note(event: DiskEvent): Promise<void> {
    await this.context.state.note(event);
  }

  /**
   * Record something that the next cycle has to do.
   *
   * It replaces what was asked before about the same thing: only the last
   * answer of the user counts.
   *
   * @param request The request, without its identifier.
   */
  async request(request: NewRequest): Promise<void> {
    await this.context.state.save(this.record(request));
  }

  /**
   * Build the writes that record a request.
   *
   * @param request The request, without its identifier.
   * @returns The writes, which also delete the request that it replaces.
   */
  private record(request: NewRequest): LocalWrite[] {
    const { state, random } = this.context;
    const id = hex(random(8));
    let value: UserRequest;
    if (request.kind === "resolve") {
      const groups = state.journal.graph(request.copy)?.groups() ?? [];
      const last = groups[groups.length - 1];
      const head = last ? lastOf(last).id : "";
      value = { seen: head, ...request, id };
    } else {
      value = { ...request, id };
    }
    const writes = [...state.requests]
      .filter(([, other]) => topicOf(other) === topicOf(value))
      .map(([key]): LocalWrite => ({
        table: "requests",
        key,
        value: undefined,
      }));
    return [...writes, { table: "requests", key: id, value }];
  }

  /**
   * Try again what was refused or failed.
   *
   * @param subject The file identifier or path of the problem, or nothing for
   *   every problem.
   */
  async retry(subject?: string): Promise<void> {
    const { state } = this.context;
    const writes: LocalWrite[] = [];
    for (const key of state.refusals.keys()) {
      if (subject === undefined || key.startsWith(`${subject}:`)) {
        writes.push({ table: "refusals", key, value: undefined });
      }
    }
    for (const [key, intent] of state.intents) {
      if (subject === undefined || key === subject) {
        writes.push({ table: "intents", key, value: { ...intent, tries: 0 } });
      }
    }
    for (const key of state.problems.keys()) {
      if (subject === undefined || key === subject) {
        writes.push({ table: "problems", key, value: undefined });
      }
    }
    await state.save(writes);
  }

  /**
   * Answer the question about the deletions that wait.
   *
   * @param answer Whether to delete the files, or to bring them back.
   */
  async decide(answer: "delete" | "restore"): Promise<void> {
    const { state } = this.context;
    const held = state.get("held") ?? [];
    const writes: LocalWrite[] = [setMeta("held", undefined)];
    if (answer === "delete") {
      writes.push(
        setMeta("approved", [...(state.get("approved") ?? []), ...held]),
      );
    }
    for (const { file, base, side } of answer === "restore" ? held : []) {
      if (side === "local") {
        // Without its entry, the file is received again.
        writes.push({ table: "index", key: file, value: undefined });
      } else {
        writes.push(...this.record({ kind: "restore", file, commit: base }));
      }
    }
    await state.save(writes);
  }

  /**
   * Forget the decrypted contents.
   */
  forget(): void {
    this.reader.clear();
  }

  /**
   * Get a content that the journal holds.
   *
   * @param hash The SHA-256 of the content.
   * @returns The bytes, or `null` when the server lost them.
   */
  async content(hash: string): Promise<Uint8Array | null> {
    if (!this.running) {
      this.reader.reset();
    }
    return this.reader.find(hash);
  }

  /**
   * Write a content that the journal holds in a new file, without holding a
   * large one in memory. It cannot run at the same time as a cycle.
   *
   * @param hash The SHA-256 of the content.
   * @param path The free path to write.
   * @param mtime The modification time to give.
   * @returns The result, or `null` when the server lost the content.
   *
   * @throws {RemoteError} When the server cannot be reached.
   */
  async saveAs(
    hash: string,
    path: string,
    mtime: number,
  ): Promise<DiskResult | null> {
    this.running = true;
    this.reader.reset(false);
    // After a failure, what was received waits for the next attempt.
    this.copying.add(hash);
    try {
      const size = await this.reader.save(hash);
      const result =
        size === null
          ? null
          : await this.context.vault.adopt(hash, hash, path, null, mtime);
      this.copying.delete(hash);
      return result;
    } catch (error) {
      if (error instanceof CycleEnd || error instanceof PartialError) {
        return { done: false, reason: "failed", detail: error.message };
      }
      throw error;
    } finally {
      this.running = false;
      this.interrupted = false;
    }
  }

  /**
   * Compute what a first synchronization would do, without doing it.
   *
   * @param exists Whether the vault is on the server already.
   * @returns The number of files on each side.
   *
   * @throws {CycleEnd} When the vault cannot be read.
   */
  async preview(exists = true): Promise<Preview> {
    const { context } = this;
    const { settings, vault } = context;
    if (exists) {
      await receive(context);
    }
    const found = await scan(context);
    const { journal, index } = context.state;
    const preview: Preview = {
      send: 0,
      sendBytes: 0,
      receive: 0,
      receiveBytes: 0,
      same: 0,
      update: 0,
      both: 0,
      tooLarge: 0,
    };
    const known = new Set(index.keys());
    for (const [path, match] of await matchLocal(context, found.untracked)) {
      if (match.kind === "adopt") {
        known.add(match.file);
        preview[match.head ? "same" : "update"] += 1;
        continue;
      }
      const { size } = found.untracked.get(path)!;
      if (isTooLarge(size, settings.maxSize)) {
        preview.tooLarge += 1;
        continue;
      }
      preview.send += 1;
      preview.sendBytes += size;
      if (match.kind === "keep-both") {
        preview.both += 1;
      }
    }
    preview.same += index.size;
    for (const file of journal.fileIds()) {
      const groups = journal.graph(file)!.groups();
      const last = lastOf(groups[groups.length - 1]!);
      const { path, hash } = last.state;
      const size = last.versions[0]!.change.size ?? 0;
      if (
        !known.has(file) &&
        hash !== null &&
        ignoredPath(context, path) === null &&
        vault.nameProblem(path) === null
      ) {
        if (isTooLarge(size, settings.maxSize)) {
          preview.tooLarge += 1;
          continue;
        }
        preview.receive += 1;
        preview.receiveBytes += size;
      }
    }
    return preview;
  }

  /**
   * Count the files of this disk whose last state may not be in the journal.
   *
   * A file that cannot be read or compared counts: nothing says that its last
   * state left. The next cycle still has everything to see, renames included.
   *
   * @returns The number of files, deletions included.
   */
  async unsent(): Promise<number> {
    const context = { ...this.context, state: this.context.state.fork() };
    const { tracked, untracked, unreadable } = await scan(context);
    let count = unreadable.length;
    for (const [file, disk] of tracked) {
      const entry = context.state.index.get(file)!;
      const isSent =
        disk.kind === "excluded" ||
        (disk.kind === "present" &&
          !disk.renamed &&
          disk.file.hash === entry.hash);
      if (!isSent) {
        count += 1;
      }
    }
    const matches = await matchLocal(context, untracked);
    for (const match of matches.values()) {
      if (match.kind !== "adopt") {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Run one cycle: receive, send, then change the disk.
   *
   * @param options What the caller checks on the way.
   * @returns How it ended.
   *
   * @throws {Error} When a cycle is already running, or on a failure that the
   *   engine does not know. The next cycle starts from what was recorded.
   */
  async cycle(options: CycleOptions = {}): Promise<CycleReport> {
    if (this.running) {
      throw new Error("A cycle is already running.");
    }
    this.running = true;
    this.reader.reset();
    this.context.uploads.reset();
    const report: CycleReport = {
      outcome: { kind: "done" },
      again: false,
      sent: 0,
      applied: 0,
      conflicts: [],
      keyringMoved: false,
    };
    const problems = new ProblemList(this.context);
    try {
      if (this.sending?.isShown) {
        this.tellSending();
      }
      report.outcome = await this.run(report, problems, options);
      await problems.save();
    } catch (error) {
      const outcome =
        error instanceof CycleEnd
          ? error.outcome
          : error instanceof RemoteError
            ? outcomeOf(error, this.context.now())
            : null;
      report.again = false;
      if (!outcome) {
        throw error;
      }
      report.outcome = outcome;
    } finally {
      if (this.sending && !(report.outcome.kind === "done" && report.again)) {
        // The next cycle can start much later, with a long history to read.
        this.sending.isShown = false;
      }
      this.running = false;
      this.interrupted = false;
    }
    if (!report.again) {
      this.putOff.clear();
    }
    // After a pause, the count goes on where it was.
    if (
      (report.outcome.kind === "done" && !report.again) ||
      this.sending?.sent.size === this.sending?.total
    ) {
      this.sending = null;
    }
    return report;
  }

  /**
   * Count the batch that was leaving, if the server has it.
   *
   * @param delivery What became of the batch, or `null` without any.
   */
  private countDelivery(delivery: Delivery | null): void {
    const { sending } = this;
    if (!sending?.leaving) {
      return;
    }
    const { units, size } = sending.leaving;
    sending.leaving = null;
    if (delivery === "arrived") {
      for (const unit of units) {
        sending.sent.add(nameOf(unit));
      }
      // What travelled in blobs was counted at each upload.
      sending.bytes.done += size - sizeLeft(this.context, units);
      this.tellSending();
    }
  }

  /**
   * Tell how far the sending is, if something is being sent.
   */
  private tellSending(): void {
    if (this.sending !== null) {
      const { sent, total, bytes } = this.sending;
      this.sending.isShown = sent.size < total;
      this.context.onProgress({
        phase: "sending",
        done: sent.size,
        total,
        // A file that grew since it was measured can go beyond the total.
        bytes: { done: bytes.done, total: Math.max(bytes.done, bytes.total) },
      });
    }
  }

  /**
   * Run the steps of a cycle.
   *
   * @param report The report to complete.
   * @param problems The problems of the cycle.
   * @param options What the caller checks on the way.
   * @returns How the cycle ended.
   *
   * @throws {RemoteError} When a request failed and nothing else can be done.
   * @throws {CycleEnd} When the caller ends the cycle.
   */
  private async run(
    report: CycleReport,
    problems: ProblemList,
    options: CycleOptions,
  ): Promise<CycleOutcome> {
    const { context } = this;
    const { state } = context;
    const writer = new PatientWriter(context, this.reader, problems);
    const guard = new DeletionGuard(context);
    const hadGivenUp = this.hasGivenUp;
    this.hasGivenUp = false;
    this.hasPaused = false;
    const known = state.journal.commits.size;
    const asked = [...state.requests.keys()];
    report.keyringMoved = (await receive(context)).keyringMoved;
    if (
      options.onReceived &&
      !(await options.onReceived(report.keyringMoved))
    ) {
      throw new CycleEnd({ kind: "done" });
    }
    context.check();
    const busy = await writer.resume();
    if (this.sending?.leaving) {
      this.tellSending();
    }
    this.countDelivery(await settlePending(context));
    let found = await scan(context);
    // Names that moved during the reading would give a note the text of another
    // one. Someone who never stops renaming is heard at the next cycle.
    for (let i = 0; i < 3 && state.events.size > 0; i++) {
      found = await scan(context);
    }
    const planner = new Planner(
      context,
      this.reader,
      problems,
      guard,
      found,
      busy,
    );
    for (const { key, reason } of state.aside.values()) {
      problems.add(key, "commit-unreadable", reason);
    }
    for (const path of found.unreadable) {
      problems.add(path, "read-failed", "The file cannot be read.", path);
    }
    for (const path of found.leftovers) {
      problems.add(path, "move-interrupted", "No record tells its name.", path);
    }
    await planner.prepare();

    let outcome: CycleOutcome = { kind: "done" };
    try {
      report.again = await this.sendAll(planner, report, problems);
    } catch (error) {
      const pause =
        error instanceof RemoteError ? outcomeOf(error, context.now()) : null;
      if (pause?.kind !== "waiting" && pause?.kind !== "offline") {
        throw error;
      }
      // What was received can still be written on the disk.
      outcome = pause;
    }

    const restored = new Set(
      [...state.requests.values()].map((request) =>
        request.kind === "resolve" ? request.copy : request.file,
      ),
    );
    const targets = findTargets(
      context,
      (file) =>
        planner.isSkipped(file) || planner.isUnsent(file) || restored.has(file),
    );
    const held = guard.hold(removals(targets), false);
    await new Applier(context, writer, problems).apply(
      targets.filter(({ file }) => !held.has(file)),
    );
    await guard.save();
    await this.forgetPartials();
    report.applied = writer.applied;
    report.again ||= writer.again || this.reader.hasPaused;
    if (
      outcome.kind === "done" &&
      !report.again &&
      this.reader.failure === null
    ) {
      // A file of the vault that could not be read was not compared yet.
      await this.close(
        found.unreadable.every(
          (path) => state.journal.filesAt(path.normalize("NFC")).length === 0,
        ),
        !problems.includes("read-failed"),
      );
    }
    // A cycle that changed nothing would do the same thing again at once. A
    // batch that was given up is worth one more try.
    report.again &&=
      (this.hasGivenUp && !hadGivenUp) ||
      this.hasPaused ||
      this.reader.hasPaused ||
      report.sent > 0 ||
      report.applied > 0 ||
      state.journal.commits.size > known ||
      asked.some((id) => !state.requests.has(id));
    return outcome.kind === "done" && !report.again && this.reader.failure
      ? outcomeOf(this.reader.failure, context.now())!
      : outcome;
  }

  /**
   * Delete the partial files that this device does not need anymore.
   */
  private async forgetPartials(): Promise<void> {
    const { context } = this;
    const { state, vault, settings } = context;
    // A new state does not know what an earlier one left on the disk, and
    // nothing tells that a crash left the copy of a file that was being read.
    if (
      this.hasSwept &&
      state.get("receiving") !== true &&
      state.get("firstDone") === true
    ) {
      return;
    }
    const targets = findTargets(context, () => false).filter(
      ({ node }) =>
        !isTooLarge(node.versions[0]!.change.size ?? 0, settings.maxSize) &&
        ignoredPath(context, node.state.path) === null &&
        vault.nameProblem(node.state.path) === null,
    );
    const wanted = new Set([
      ...this.copying,
      ...targets.map(({ node }) => node.state.hash),
      ...[...state.intents.values()].map((intent) => intent.hash),
    ]);
    let isOver = true;
    try {
      for (const name of await vault.partials.list()) {
        if (wanted.has(name)) {
          isOver = false;
        } else {
          await vault.partials.remove(name);
        }
      }
    } catch {
      // They only take room on the disk: the next cycle tries again.
      return;
    }
    this.hasSwept = true;
    if (isOver && state.get("receiving") === true) {
      await state.save([setMeta("receiving", undefined)]);
    }
  }

  /**
   * Record that the vault and its journal agree.
   *
   * @param compared Whether every file of the vault could be compared.
   * @param isAllSent Whether nothing is left to send. A file that cannot be
   *   read for now may still need the parts that already left.
   */
  private async close(compared: boolean, isAllSent: boolean): Promise<void> {
    const { state } = this.context;
    const writes: LocalWrite[] = [];
    if (isAllSent) {
      this.context.uploads.clear();
      // These blobs hold contents that changed since.
      for (const key of state.ready.keys()) {
        writes.push({ table: "ready", key, value: undefined });
      }
    }
    if (compared && state.get("firstDone") !== true) {
      writes.push(
        setMeta("firstDone", true),
        setMeta("initial", undefined),
        setMeta("keepLocal", undefined),
      );
    }
    await state.save(writes);
  }

  /**
   * Send everything there is to send, batch by batch.
   *
   * @param planner The planner of the cycle.
   * @param report The report to complete.
   * @param problems The problems of the cycle.
   * @returns Whether another cycle has something to send.
   *
   * @throws {RemoteError} When a request failed.
   * @throws {Error} When a file never settles.
   */
  private async sendAll(
    planner: Planner,
    report: CycleReport,
    problems: ProblemList,
  ): Promise<boolean> {
    const { context } = this;
    const { state } = context;
    let maxUnits = Infinity;
    let grouped = state.get("firstDone") !== true;
    let paused: RemoteError | null = null;
    let refusals = 0;
    let failures = 0;
    let thawed = false;
    const versions = new Map<string, number>();
    const gone = new Set<string>();
    for (;;) {
      context.check();
      const plan = await planner.plan();
      const { keys } = plan;
      const units = plan.units.filter((unit) => {
        const name = nameOf(unit);
        return !this.putOff.has(name) && !gone.has(name);
      });
      if (units.length === 0) {
        paused ??= [...this.putOff.values()].pop() ?? planner.failure;
        if (paused) {
          throw paused;
        }
        // The next cycle sees the files that changed under our eyes.
        return thawed || gone.size > 0;
      }
      if (refusals >= MAX_REFUSALS) {
        return true;
      }
      const { sent, bytes } = this.sending ?? {
        sent: new Set<string>(),
        bytes: { done: 0, total: 0 },
      };
      const left = new Set(plan.units.map(nameOf));
      for (const name of left) {
        // It changed since, and leaves again.
        sent.delete(name);
      }
      bytes.total = bytes.done + sizeLeft(context, plan.units);
      const sending: Sending = {
        sent,
        total: sent.size + left.size,
        bytes,
        leaving: null,
        isShown: true,
      };
      this.sending = sending;
      this.tellSending();
      units.sort((a, b) => rank(a) - rank(b));
      let batch;
      try {
        batch = await buildBatch(context, units, {
          keys,
          maxUnits,
          grouped,
          onUploaded: (size) => {
            bytes.done += size;
            this.tellSending();
          },
        });
      } catch (error) {
        if (state.get("pending") !== undefined) {
          // Nobody knows if a part of a large file arrived: this is settled
          // before anything else leaves.
          throw error;
        }
        const isPause =
          error instanceof RemoteError &&
          error.kind === "waiting" &&
          error.budget === "blobs";
        const isFailure =
          error instanceof RemoteError &&
          error.kind === "offline" &&
          ++failures < MAX_FAILURES;
        if (grouped && (isPause || isFailure)) {
          // Without blobs, the notes can still leave in records.
          paused = error;
          grouped = false;
          continue;
        }
        if (isFailure) {
          // One file may be the cause: the others go without it.
          if (maxUnits === 1 || units.length === 1) {
            this.putOff.set(nameOf(units[0]!), error);
          }
          maxUnits = 1;
          continue;
        }
        const size = state.get("packTarget") ?? 0;
        if (
          error instanceof RemoteError &&
          error.kind === "too-large" &&
          size / 2 >= MIN_PACK
        ) {
          await state.save([setMeta("packTarget", Math.floor(size / 2))]);
          continue;
        }
        throw error;
      }
      if (batch.oversized.length > 0) {
        for (const unit of batch.oversized) {
          refusals += 1;
          await this.refuse(unit, "too-large-for-server", problems);
        }
        await planner.prepare();
        continue;
      }
      for (const unit of batch.gone) {
        gone.add(nameOf(unit));
      }
      for (const { file, localPath } of batch.unreadable) {
        planner.markUnreadable(file, localPath);
      }
      if (batch.unreadable.length > 0) {
        await planner.prepare();
      }
      const { halted } = batch;
      this.hasPaused ||= halted?.why === "paused";
      if (halted?.why === "refused") {
        refusals += 1;
        await this.refuse(halted.unit, "server-refused", problems);
        await planner.prepare();
        continue;
      }
      if (halted?.why === "dropped") {
        this.hasGivenUp = true;
        return true;
      }
      if (batch.units.length === 0) {
        if (
          halted?.why === "replan" ||
          // The other files do not wait for these ones.
          (!halted && batch.gone.length + batch.unreadable.length > 0)
        ) {
          continue;
        }
        return true;
      }
      const { writes, items, requests } = batch;
      sending.leaving = {
        units: batch.units,
        size: sizeLeft(context, batch.units),
      };
      const delivery = await send(context, { writes, items, requests });
      if (delivery !== "arrived") {
        this.countDelivery(delivery);
      }
      if (delivery === "refused") {
        refusals += 1;
        if (batch.units.length > 1) {
          maxUnits = Math.floor(batch.units.length / 2);
          continue;
        }
        await this.refuse(batch.units[0]!, "server-refused", problems);
        await planner.prepare();
        maxUnits = Infinity;
        continue;
      }
      if (delivery === "dropped") {
        this.hasGivenUp = true;
        return true;
      }
      report.sent += items.length;
      report.conflicts.push(...batch.conflicts);
      for (const { file, entry } of items) {
        // A file that nothing may touch until now is looked at again.
        thawed ||= planner.isSkipped(file);
        const count = (versions.get(file) ?? 0) + 1;
        versions.set(file, count);
        if (count > MAX_VERSIONS) {
          throw new Error("A file never settles.");
        }
        if (entry !== undefined) {
          planner.track(entry, entry, file);
        }
      }
      this.countDelivery(delivery);
      if (batch.hasBlobs) {
        // The disk and the server are looked at again between large files.
        return true;
      }
    }
  }

  /**
   * Give up the versions that cannot be sent, even alone.
   *
   * The file is frozen until its content changes. When the user asked for
   * these versions, only the request is dropped: the file may be fine.
   *
   * @param unit The versions of the file.
   * @param code The reason.
   * @param problems The problems of the cycle.
   */
  private async refuse(
    unit: Unit,
    code: Extract<ProblemCode, "server-refused" | "too-large-for-server">,
    problems: ProblemList,
  ): Promise<void> {
    const { state } = this.context;
    const drafts = [...unit.local, ...unit.computed];
    const detail =
      code === "too-large-for-server"
        ? String(Math.max(...drafts.map(({ content }) => content?.size ?? 0)))
        : "The server refuses this file.";
    if (unit.requests.length > 0) {
      const { file, path } = unit.computed[0]!;
      problems.add(file, code, detail, path);
      await state.save(
        unit.requests.map((key) => ({
          table: "requests",
          key,
          value: undefined,
        })),
      );
      return;
    }
    const keys: string[] = [];
    for (const { file, content, entry } of drafts) {
      const hashes = [content?.hash ?? null];
      if (!content) {
        hashes.push(state.index.get(file)?.hash ?? null);
      }
      if (!unit.local.some((draft) => draft.file === file)) {
        // Nothing on this disk has the new content: what makes the version
        // computed again and again is the state of the heads.
        const heads = state.journal.graph(file)?.heads() ?? [];
        hashes.push(...heads.map((head) => head.state.hash));
      }
      keys.push(...hashes.map((hash) => refusalKey(file, hash)));
      if (entry) {
        keys.push(refusalKey(entry.localPath, content!.hash));
      }
    }
    await state.save(
      keys.map((key) => ({ table: "refusals", key, value: { code, detail } })),
    );
  }
}

/**
 * Get the place of a unit in the queue: notes first, then the other files.
 *
 * @param unit The versions to send.
 * @returns A number, smaller for what leaves first.
 */
function rank(unit: Unit): number {
  if (unit.requests.length > 0) {
    return 0;
  }
  const drafts = [...unit.local, ...unit.computed];
  return drafts.every(({ path }) => isCompressible(path)) ? 1 : 2;
}

/**
 * Get the name that a unit keeps from one plan to the next.
 *
 * @param unit The versions to send.
 * @returns The path of the local file, or the identifier of the file.
 */
function nameOf(unit: Unit): string {
  const [first] = [...unit.local, ...unit.computed];
  return first!.entry?.localPath ?? first!.file;
}

/**
 * Get what a request is about. Two requests on one topic contradict each
 * other.
 *
 * @param request The request of the user.
 * @returns The topic, as a text to compare.
 */
function topicOf(request: UserRequest): string {
  switch (request.kind) {
    case "resolve":
      return `conflict:${request.copy}`;
    case "continue":
      return `history:${request.file}`;
    default:
      return `state:${request.file}`;
  }
}

/**
 * Get the targets that take a content away from the disk.
 *
 * @param targets The files about to change.
 * @returns The deletions, without the files that another one replaces with
 *   the same content.
 */
function removals(targets: Target[]): HeldDeletion[] {
  const arriving = new Set(
    targets
      .filter(({ entry }) => !entry)
      .map(({ node }) => JSON.stringify([node.state.path, node.state.hash])),
  );
  return targets.flatMap(({ file, node, entry }) =>
    node.state.hash === null &&
    entry?.base &&
    !arriving.has(JSON.stringify([entry.path, entry.hash]))
      ? [
          {
            file,
            base: entry.base,
            path: entry.localPath,
            side: "remote" as const,
          },
        ]
      : [],
  );
}
