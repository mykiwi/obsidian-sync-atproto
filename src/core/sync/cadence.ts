import type { CycleReport } from "../contracts.js";

/**
 * The delay after a modification of the note being written, in milliseconds.
 */
const ACTIVE_DELAY = 30_000;

/**
 * The longest time that typing may delay a synchronization.
 */
const ACTIVE_LIMIT = 180_000;

/**
 * The time between two looks at the server, right after some activity.
 */
const FIRST_POLL = 30_000;

/**
 * The longest time between two looks at the server.
 */
const LAST_POLL = 300_000;

/**
 * The first delay after a failure.
 */
const FIRST_RETRY = 5_000;

/**
 * The longest delay after a failure.
 */
const LAST_RETRY = 300_000;

/**
 * What the cadence is doing.
 */
export type CadenceState =
  | "idle"
  | "scheduled"
  | "running"
  | "paused"
  | "stopped";

/**
 * What a cadence works with.
 */
export interface CadenceOptions {
  /**
   * Run one cycle.
   */
  run: () => Promise<CycleReport>;

  /**
   * Handle the end of a cycle, or its failure. The end of a cycle that was
   * running when the cadence stopped tells nothing.
   */
  onEnd: (result: CycleReport | Error) => void;

  /**
   * Get the delay after a modification, in milliseconds.
   */
  delay: () => number;

  /**
   * Determine if the plugin synchronizes by itself.
   */
  automatic: () => boolean;

  /**
   * The clock, in milliseconds.
   */
  now: () => number;

  /**
   * Call a function later, and return how to cancel it.
   */
  later: (work: () => void, ms: number) => () => void;
}

/**
 * The moments at which cycles start.
 *
 * One cycle runs at a time. A demand that comes during a cycle starts another
 * one at its end.
 */
export class Cadence {
  /**
   * The current state.
   */
  private current: CadenceState = "idle";

  /**
   * The function that cancels the next cycle.
   */
  private cancel: (() => void) | undefined;

  /**
   * The time of the next cycle.
   */
  private due = Infinity;

  /**
   * The time of the first modification that no cycle has sent.
   */
  private dirtySince: number | undefined;

  /**
   * The time at which the last modification should leave.
   */
  private sendAt = 0;

  /**
   * Indicates if a cycle was asked for during the running one.
   */
  private wanted = false;

  /**
   * Indicates if the user asked for the running cycle or the next one. The
   * work then goes on to its end without automatic synchronization.
   */
  private asked = false;

  /**
   * Indicates if the running cycle is the last one until `syncNow`.
   */
  private halted = false;

  /**
   * The number of failures in a row.
   */
  private failures = 0;

  /**
   * The time before which the server refuses requests.
   */
  private blockedUntil = 0;

  /**
   * The delay before the next look at the server.
   */
  private poll = FIRST_POLL;

  /**
   * Indicates if the cadence was closed.
   */
  private closed = false;

  /**
   * The running cycle.
   */
  private running: Promise<void> = Promise.resolve();

  /**
   * Create a new cadence instance.
   *
   * @param options What it works with.
   */
  constructor(private readonly options: CadenceOptions) {}

  /**
   * Get the current state.
   *
   * @returns What the cadence is doing.
   */
  get state(): CadenceState {
    return this.current;
  }

  /**
   * Indicates if a modification was not sent yet.
   */
  get isDirty(): boolean {
    return this.dirtySince !== undefined;
  }

  /**
   * Handle a modification in the vault.
   *
   * @param active Whether it is the note being written.
   */
  changed(active: boolean): void {
    const now = this.options.now();
    this.dirtySince ??= now;
    this.poll = FIRST_POLL;
    const delay = this.options.delay();
    this.sendAt = active
      ? Math.min(
          now + Math.max(ACTIVE_DELAY, delay),
          this.dirtySince + Math.max(ACTIVE_LIMIT, delay),
        )
      : now + delay;
    // During a cycle, its end plans the next one.
    if (this.options.automatic()) {
      // A cycle that is due now sends this modification too.
      this.schedule(this.sendAt, this.due > now);
    }
  }

  /**
   * Send what remains now: the user leaves the note or the application.
   */
  flush(): void {
    if (this.dirtySince !== undefined) {
      this.resume();
    }
  }

  /**
   * Run a cycle now: start, return to the application, or network back.
   */
  resume(): void {
    if (this.options.automatic()) {
      this.failures = 0;
      this.start(this.options.now() < this.blockedUntil);
    }
  }

  /**
   * Run a cycle now because the user asked for it.
   *
   * @returns The end of a cycle that saw everything there was at this moment,
   *   or of the running one when it failed.
   */
  async syncNow(): Promise<void> {
    this.failures = 0;
    this.blockedUntil = 0;
    this.asked = true;
    this.halted = false;
    if (this.current === "stopped") {
      this.current = "idle";
    }
    const isLate = this.current === "running";
    this.start(false);
    await this.running;
    if (isLate) {
      // The running cycle may have looked before the demand came.
      await this.running;
    }
  }

  /**
   * Cancel the next cycles: the plugin does not synchronize by itself anymore.
   */
  rest(): void {
    this.clear();
    this.wanted = false;
    this.asked = false;
    if (this.current === "scheduled" || this.current === "paused") {
      this.current = "idle";
    }
  }

  /**
   * Stop starting cycles until `syncNow` is called.
   */
  halt(): void {
    this.clear();
    this.wanted = false;
    if (this.current === "running") {
      this.halted = true;
    } else {
      this.current = "stopped";
    }
  }

  /**
   * Cancel everything for good.
   *
   * @returns The end of the cycle that runs, if any.
   */
  async close(): Promise<void> {
    this.closed = true;
    this.clear();
    await this.running;
  }

  /**
   * Cancel the planned cycle.
   */
  private clear(): void {
    this.cancel?.();
    this.cancel = undefined;
    this.due = Infinity;
  }

  /**
   * Plan the next cycle.
   *
   * @param at The time to start it.
   * @param replace Whether it replaces a cycle planned earlier.
   */
  private schedule(at: number, replace: boolean): void {
    if (
      this.closed ||
      this.current === "running" ||
      this.current === "stopped"
    ) {
      return;
    }
    const time = Math.max(at, this.blockedUntil);
    if (!replace && this.due <= time) {
      return;
    }
    this.clear();
    this.due = time;
    if (this.current !== "paused") {
      this.current = "scheduled";
    }
    this.cancel = this.options.later(
      () => {
        this.start(false);
      },
      Math.max(0, time - this.options.now()),
    );
  }

  /**
   * Start a cycle, or ask for one at the end of the running one.
   *
   * @param blocked Whether the server still refuses requests.
   */
  private start(blocked: boolean): void {
    if (this.closed || this.current === "stopped") {
      return;
    }
    if (this.current === "running") {
      this.wanted = true;
      return;
    }
    if (blocked) {
      this.schedule(this.blockedUntil, true);
      return;
    }
    this.clear();
    this.current = "running";
    this.wanted = false;
    this.running = this.cycle();
  }

  /**
   * Run a cycle, then plan the next one.
   */
  private async cycle(): Promise<void> {
    const dirty = this.dirtySince;
    this.dirtySince = undefined;
    let result: CycleReport | Error;
    try {
      result = await this.options.run();
    } catch (error) {
      result = error instanceof Error ? error : new Error(String(error));
    }
    if (this.closed) {
      return;
    }
    const now = this.options.now();
    if (this.halted) {
      this.halted = false;
      this.current = "stopped";
      this.dirtySince ??= dirty;
      return;
    }
    const isWanted = this.wanted;
    this.wanted = false;
    this.current = "idle";
    if (result instanceof Error || result.outcome.kind !== "done") {
      this.dirtySince ??= dirty;
      this.asked = false;
    }
    if (result instanceof Error || result.outcome.kind === "offline") {
      this.current = "paused";
      const delay = Math.min(FIRST_RETRY * 2 ** this.failures, LAST_RETRY);
      this.failures += 1;
      this.plan(now + delay);
    } else if (result.outcome.kind === "waiting") {
      this.failures = 0;
      this.current = "paused";
      // A pause of the blobs alone lets the notes go on.
      this.blockedUntil =
        result.outcome.budget === "blobs" ? 0 : result.outcome.until;
      this.plan(
        result.outcome.budget === "blobs"
          ? Math.min(result.outcome.until, now + FIRST_POLL)
          : result.outcome.until,
      );
    } else if (result.outcome.kind === "done") {
      this.failures = 0;
      this.blockedUntil = 0;
      const busy = result.sent > 0 || result.applied > 0;
      if (busy) {
        this.poll = FIRST_POLL;
      }
      const next =
        this.dirtySince === undefined ? now + this.poll : this.sendAt;
      this.asked &&= result.again || isWanted;
      if (!isWanted) {
        this.plan(result.again ? now : next);
      }
      this.poll = Math.min(this.poll * 1.5, LAST_POLL);
    } else {
      this.current = "stopped";
    }
    this.options.onEnd(result);
    if (isWanted && this.current === "idle") {
      // Whoever asked waits for this cycle, so no timer comes before it.
      this.start(false);
    }
  }

  /**
   * Plan the cycle that follows another one.
   *
   * @param at The time to start it.
   */
  private plan(at: number): void {
    if (this.options.automatic() || (this.asked && at <= this.options.now())) {
      this.schedule(at, true);
    }
  }
}
