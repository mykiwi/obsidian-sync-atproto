import type { IndexEntry, Intent, LocalWrite } from "../contracts.js";
import { hex } from "../crypto/bytes.js";
import { MOVE_SUFFIX } from "../format/paths.js";
import { compare, lastOf, type VersionNode } from "../history/graph.js";
import type { SyncContext } from "./context.js";
import type { DiskWriter } from "./disk.js";
import { advanceTo } from "./plan.js";
import type { ProblemList } from "./problems.js";

/**
 * A file whose disk is not at the last version.
 */
export interface Target {
  /**
   * The file identifier.
   */
  file: string;

  /**
   * The version to go to.
   */
  node: VersionNode;

  /**
   * The index entry, unless the file is not on this disk.
   */
  entry?: IndexEntry;
}

/**
 * A target with the path that it gets on this disk.
 */
interface Placed extends Target {
  /**
   * The path on this disk, or `null` for a deletion.
   */
  to: string | null;
}

/**
 * Find the files whose disk is not at the last version.
 *
 * A file with several heads waits for its merge.
 *
 * @param context The context of the cycle.
 * @param skip The files to leave alone.
 * @returns The files, by identifier.
 */
export function findTargets(
  context: SyncContext,
  skip: (file: string) => boolean,
): Target[] {
  const { state } = context;
  const targets: Target[] = [];
  for (const file of state.journal.fileIds()) {
    const graph = state.journal.graph(file)!;
    const groups = graph.groups();
    const entry = state.index.get(file);
    if (groups.length !== 1 || skip(file)) {
      continue;
    }
    const group = groups[0]!;
    if (!entry) {
      if (group.state.hash !== null) {
        targets.push({ file, node: lastOf(group) });
      }
      continue;
    }
    if (entry.base === null) {
      // A copy that only has to move: the rest follows once it did.
      const first = graph.first();
      if (first.state.hash === entry.hash) {
        targets.push({ file, node: first, entry });
      }
      continue;
    }
    const base = graph.node(entry.base);
    if (!base || group.nodes.includes(base)) {
      continue;
    }
    const node = advanceTo(graph, group, base);
    if (node) {
      targets.push({ file, node, entry });
    }
  }
  return targets.sort((a, b) => compare(a.file, b.file));
}

/**
 * Give the last versions to the disk.
 *
 * Moves come first, in the order that frees a path before it is taken, then
 * the deletions, then the contents, pack by pack.
 */
export class Applier {
  /**
   * The file that has each path of the disk.
   */
  private readonly occupants = new Map<string, string>();

  /**
   * The targets that are not reached yet, by file.
   */
  private readonly waiting = new Map<string, Placed>();

  /**
   * Create a new applier instance.
   *
   * @param context The context of the cycle.
   * @param writer The operations on the disk.
   * @param problems The problems of the cycle.
   */
  constructor(
    private readonly context: SyncContext,
    private readonly writer: DiskWriter,
    private readonly problems: ProblemList,
  ) {}

  /**
   * Bring files to their last version.
   *
   * @param targets The files to change.
   */
  async apply(targets: Target[]): Promise<void> {
    const { state, vault } = this.context;
    for (const entry of state.index.values()) {
      this.occupants.set(entry.localPath, entry.file);
    }
    for (const target of targets) {
      const { node, entry } = target;
      const to =
        node.state.hash === null
          ? null
          : entry && entry.base !== null && entry.path === node.state.path
            ? entry.localPath
            : await vault.localPath(node.state.path);
      this.waiting.set(target.file, { ...target, to });
    }
    await this.reattach();
    await this.move();
    await this.remove();
    await this.write();
  }

  /**
   * Give files that are already on the disk to the version that wants them.
   *
   * Two files with the same content at the same path become one without a
   * single write.
   */
  private async reattach(): Promise<void> {
    const writes: LocalWrite[] = [];
    for (const target of [...this.waiting.values()]) {
      if (target.entry || target.to === null) {
        continue;
      }
      const holder = this.waiting.get(this.occupants.get(target.to) ?? "");
      const held = holder?.entry;
      if (
        !holder ||
        !held ||
        holder.to === target.to ||
        held.hash !== target.node.state.hash
      ) {
        continue;
      }
      writes.push(
        { table: "index", key: holder.file, value: undefined },
        {
          table: "index",
          key: target.file,
          value: {
            file: target.file,
            path: target.node.state.path,
            localPath: held.localPath,
            base: target.node.id,
            hash: held.hash,
            size: held.size,
            mtime: held.mtime,
          },
        },
      );
      this.occupants.set(target.to, target.file);
      this.waiting.delete(target.file);
      if (holder.to === null) {
        this.waiting.delete(holder.file);
      } else {
        const { entry: _, ...rest } = holder;
        this.waiting.set(holder.file, rest);
      }
    }
    await this.context.state.save(writes);
  }

  /**
   * Build the operation that reaches a target.
   *
   * @param target The file and its place.
   * @param replaced The deleted file whose path it takes.
   * @returns The operation.
   */
  private intentFor(target: Placed, replaced?: IndexEntry): Intent {
    const { file, node, entry, to } = target;
    const common = {
      file,
      to,
      target: node.id,
      hash: node.state.hash,
      tries: 0,
    };
    if (!entry) {
      return replaced
        ? {
            ...common,
            kind: "replace",
            from: replaced.localPath,
            expected: replaced.hash,
            replaces: replaced.file,
          }
        : { ...common, kind: "create", from: null, expected: null };
    }
    return {
      ...common,
      kind:
        to === null ? "delete" : to === entry.localPath ? "replace" : "move",
      from: entry.localPath,
      expected: entry.hash,
    };
  }

  /**
   * Run the operation that reaches a target.
   *
   * @param target The file and its place.
   * @param intent The operation, when it is not the usual one.
   * @returns Whether the disk has the target state.
   */
  private async reach(target: Placed, intent?: Intent): Promise<boolean> {
    this.waiting.delete(target.file);
    const { file, entry, to } = target;
    if (to !== null && to !== entry?.localPath) {
      const clash = await this.context.vault.caseClash(to);
      const obstacle =
        clash !== null && clash !== entry?.localPath
          ? "Another file has the same name, except for the case."
          : this.problems.has(to)
            ? "A file that is not synchronized has this path."
            : null;
      if (obstacle !== null) {
        this.writer.block(file, to, obstacle);
        return false;
      }
    }
    const done = await this.writer.run(intent ?? this.intentFor(target));
    if (done) {
      if (entry && this.occupants.get(entry.localPath) === file) {
        this.occupants.delete(entry.localPath);
      }
      if (to !== null) {
        this.occupants.set(to, file);
      }
    }
    return done;
  }

  /**
   * Give up a target whose path is taken by a tracked file that stays.
   *
   * @param target The file and its place.
   */
  private leave(target: Placed): void {
    this.waiting.delete(target.file);
    this.writer.block(
      target.file,
      target.to!,
      "Another file has this path on this device.",
    );
  }

  /**
   * Move the files that change place.
   */
  private async move(): Promise<void> {
    const pending = (): Placed[] =>
      [...this.waiting.values()].filter(
        ({ entry, to }) => entry && to !== null && to !== entry.localPath,
      );
    for (;;) {
      this.context.check();
      const moves = pending();
      const free = moves.filter(({ to }) => !this.occupants.has(to!));
      if (free.length > 0) {
        for (const target of free) {
          this.context.check();
          if (!this.occupants.has(target.to!)) {
            await this.reach(target);
          }
        }
        continue;
      }
      const blocked = moves
        .map(({ to }) => this.waiting.get(this.occupants.get(to!)!))
        .find((holder) => holder?.to === null);
      if (blocked) {
        await this.reach(blocked);
        continue;
      }
      if (!(await this.breakCycle(moves))) {
        for (const target of moves) {
          this.leave(target);
        }
        return;
      }
    }
  }

  /**
   * Move one file of a swap out of the way, then finish the swap.
   *
   * @param moves The moves whose new path is taken.
   * @returns Whether there was a swap.
   */
  private async breakCycle(moves: Placed[]): Promise<boolean> {
    for (const start of moves) {
      const cycle: Placed[] = [];
      let next: Placed | undefined = start;
      while (next && !cycle.includes(next)) {
        cycle.push(next);
        const holder: Placed | undefined = this.waiting.get(
          this.occupants.get(next.to!) ?? "",
        );
        next = holder?.entry && holder.to !== null ? holder : undefined;
      }
      if (next !== start) {
        continue;
      }
      const folder = start.to!.slice(0, start.to!.lastIndexOf("/") + 1);
      const temp = `${folder}${hex(this.context.random(8))}${MOVE_SUFFIX}`;
      const first: Intent = { ...this.intentFor(start), temp };
      await this.writer.announce([
        first,
        ...cycle.slice(1).map((target) => this.intentFor(target)),
      ]);
      const rest = await this.writer.setAside(first);
      this.occupants.delete(start.entry!.localPath);
      if (!rest) {
        this.waiting.delete(start.file);
        return true;
      }
      // From the end of the cycle, each move frees the path of the next one.
      for (const target of cycle.slice(1).reverse()) {
        await this.reach(target);
      }
      await this.reach(start, rest);
      return true;
    }
    return false;
  }

  /**
   * Delete the files whose path nobody wants.
   */
  private async remove(): Promise<void> {
    const wanted = new Set(
      [...this.waiting.values()]
        .filter(({ to }) => to !== null)
        .map(({ to }) => to),
    );
    for (const target of [...this.waiting.values()]) {
      this.context.check();
      if (target.to === null && !wanted.has(target.entry!.localPath)) {
        await this.reach(target);
      }
    }
  }

  /**
   * Write the contents, one pack after the other.
   */
  private async write(): Promise<void> {
    const targets = [...this.waiting.values()].filter(({ to }) => to !== null);
    const packOf = ({ node }: Placed): string =>
      node.versions[0]!.change.chunks?.[0]?.[0] ?? "";
    targets.sort((a, b) => compare(packOf(a), packOf(b)));
    // After a merge, the disk can already have the content.
    const sizeOf = ({ node, entry }: Placed): number =>
      entry?.hash === node.state.hash
        ? 0
        : (node.versions[0]!.change.size ?? 0);
    let total = targets.length;
    const bytes = {
      done: 0,
      total: targets.reduce((size, target) => size + sizeOf(target), 0),
    };
    let done = 0;
    const tell = (read = 0): void =>
      this.context.onProgress({
        phase: "receiving",
        done,
        total,
        bytes: { done: bytes.done + read, total: bytes.total },
      });
    if (total > 0) {
      // The first download can take minutes.
      tell();
    }
    for (const target of targets) {
      this.context.check();
      const size = sizeOf(target);
      this.writer.onRead = (read) => {
        // A whole content still has to be written, and counts afterwards.
        if (read < size) {
          tell(read);
        }
      };
      if (!target.entry) {
        // The files written before may have given another case to the folder.
        target.to = await this.context.vault.localPath(target.node.state.path);
      }
      const occupant = this.occupants.get(target.to!);
      let isReached = false;
      if (occupant === undefined || occupant === target.file) {
        isReached = await this.reach(target);
      } else {
        const holder = this.waiting.get(occupant);
        if (holder?.to === null) {
          this.waiting.delete(occupant);
          isReached = await this.reach(
            target,
            this.intentFor(target, holder.entry),
          );
        } else {
          this.leave(target);
        }
      }
      if (isReached) {
        done += 1;
        bytes.done += size;
      } else {
        // It is a problem to report, or a download to try again later.
        total -= 1;
        bytes.total -= size;
      }
      tell();
    }
  }
}
