import type { HeldDeletion } from "../contracts.js";
import { compare } from "../history/graph.js";
import type { SyncContext } from "./context.js";
import { setMeta } from "./state.js";

/**
 * The number of deletions below which nothing is ever asked.
 */
const FEW = 10;

/**
 * The number of deletions above which the user is always asked.
 */
const MANY = 100;

/**
 * The share of the tracked files above which the user is asked.
 */
const SHARE = 0.25;

/**
 * Determine if two deletions are the same one.
 *
 * @param a The first deletion.
 * @param b The second deletion.
 * @returns Whether they drop the same version of the same file.
 */
function same(a: HeldDeletion, b: HeldDeletion): boolean {
  return a.file === b.file && a.base === b.base && a.side === b.side;
}

/**
 * The safeguard against a deletion of many files at once.
 */
export class DeletionGuard {
  /**
   * The deletions held during this cycle.
   */
  private held: HeldDeletion[] = [];

  /**
   * Create a new deletion guard instance.
   *
   * @param context The context of the cycle.
   */
  constructor(private readonly context: SyncContext) {}

  /**
   * Hold back deletions when there are too many of them.
   *
   * @param deletions The deletions about to happen on one side.
   * @param empty Whether the whole vault looks empty.
   * @returns The files whose deletion waits for a decision.
   */
  hold(deletions: HeldDeletion[], empty: boolean): Set<string> {
    const { state, settings } = this.context;
    const approved = state.get("approved") ?? [];
    const asked = state.get("held") ?? [];
    if (!settings.confirmMassDeletions) {
      return new Set();
    }
    const pending = deletions.filter(
      (deletion) => !approved.some((other) => same(deletion, other)),
    );
    const total = state.index.size;
    const tooMany =
      (empty && pending.length > 0) ||
      (pending.length >= FEW &&
        (pending.length >= MANY || pending.length >= total * SHARE));
    // A question that was asked stays open until it is answered.
    const kept = tooMany
      ? pending
      : pending.filter((deletion) =>
          asked.some((other) => same(deletion, other)),
        );
    this.held = [
      ...this.held.filter(
        (other) => !kept.some((deletion) => same(deletion, other)),
      ),
      ...kept,
    ];
    return new Set(kept.map(({ file }) => file));
  }

  /**
   * Record the deletions that wait, and forget the approvals that served.
   */
  async save(): Promise<void> {
    const { state } = this.context;
    const held = [...this.held].sort((a, b) => compare(a.path, b.path));
    const approved = (state.get("approved") ?? []).filter(
      ({ file, base }) => state.index.get(file)?.base === base,
    );
    const writes = [];
    if (JSON.stringify(held) !== JSON.stringify(state.get("held") ?? [])) {
      writes.push(setMeta("held", held));
    }
    if (approved.length !== (state.get("approved") ?? []).length) {
      writes.push(setMeta("approved", approved));
    }
    await state.save(writes);
  }
}
