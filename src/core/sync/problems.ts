import type { LocalWrite, Problem, ProblemCode } from "../contracts.js";
import type { SyncContext } from "./context.js";

/**
 * The first delay before a failed file is tried again.
 */
const FIRST_DELAY = 30_000;

/**
 * The longest delay before a failed file is tried again.
 */
const LAST_DELAY = 60 * 60 * 1000;

/**
 * The first delay before a large file is tried again.
 *
 * Each attempt may receive or write gigabytes, on a disk that is still full.
 */
const FIRST_LARGE_DELAY = 10 * 60 * 1000;

/**
 * The longest delay before a large file is tried again.
 */
const LAST_LARGE_DELAY = 6 * 60 * 60 * 1000;

/**
 * The problems that a new attempt may solve, and that is worth a delay.
 *
 * A file that cannot be read is not one of them: each scan reads it anyway.
 */
const RETRIED: ReadonlySet<ProblemCode> = new Set([
  "write-failed",
  "content-missing",
  "content-altered",
]);

/**
 * The problems of one cycle.
 */
export class ProblemList {
  /**
   * The problems found so far, by subject.
   */
  private readonly found = new Map<string, Problem>();

  /**
   * Create a new problem list instance.
   *
   * @param context The context of the cycle.
   */
  constructor(private readonly context: SyncContext) {}

  /**
   * Add a problem.
   *
   * @param subject The file identifier, commit key or path.
   * @param code The nature of the problem.
   * @param detail The technical detail, without any secret.
   * @param path The path to show.
   * @param isLarge Whether a new attempt handles a large file.
   */
  add(
    subject: string,
    code: ProblemCode,
    detail: string,
    path?: string,
    isLarge = false,
  ): void {
    const now = this.context.now();
    const known = this.context.state.problems.get(subject);
    const same = known?.code === code ? known : undefined;
    this.found.set(subject, {
      subject,
      code,
      detail,
      since: same?.since ?? now,
      lastTry: now,
      tries: (same?.tries ?? 0) + 1,
      ...(path === undefined ? {} : { path }),
      ...(isLarge ? { isLarge: true as const } : {}),
    });
  }

  /**
   * Keep the problem of a file whose next attempt is not due yet.
   *
   * @param subject The file identifier or path.
   * @returns Whether to leave the file alone during this cycle.
   */
  postpone(subject: string): boolean {
    const known = this.context.state.problems.get(subject);
    if (!known || !RETRIED.has(known.code)) {
      return false;
    }
    const [first, last] = known.isLarge
      ? [FIRST_LARGE_DELAY, LAST_LARGE_DELAY]
      : [FIRST_DELAY, LAST_DELAY];
    const delay = Math.min(first * 2 ** (known.tries - 1), last);
    const waited = this.context.now() - known.lastTry;
    // A date in the future comes from a clock that was wrong.
    if (waited < 0 || waited >= delay) {
      return false;
    }
    this.found.set(subject, known);
    return true;
  }

  /**
   * Determine if a file has a problem.
   *
   * @param subject The file identifier or path.
   * @returns Whether this cycle found one.
   */
  has(subject: string): boolean {
    return this.found.has(subject);
  }

  /**
   * Determine if a file has a kind of problem.
   *
   * @param code The nature of the problem.
   * @returns Whether this cycle found one.
   */
  includes(code: ProblemCode): boolean {
    return [...this.found.values()].some((problem) => problem.code === code);
  }

  /**
   * Replace the recorded problems by the ones of this cycle.
   */
  async save(): Promise<void> {
    const { state } = this.context;
    const writes: LocalWrite[] = [];
    for (const key of state.problems.keys()) {
      if (!this.found.has(key)) {
        writes.push({ table: "problems", key, value: undefined });
      }
    }
    for (const [key, value] of this.found) {
      if (state.problems.get(key) !== value) {
        writes.push({ table: "problems", key, value });
      }
    }
    await state.save(writes);
  }
}
