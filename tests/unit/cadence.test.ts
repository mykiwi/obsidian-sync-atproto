import { beforeEach, describe, expect, test, vi } from "vitest";
import type { CycleReport } from "../../src/core/contracts.js";
import { Cadence } from "../../src/core/sync/cadence.js";

/**
 * A cycle that found nothing to do.
 */
const QUIET: CycleReport = {
  outcome: { kind: "done" },
  again: false,
  sent: 0,
  applied: 0,
  conflicts: [],
  keyringMoved: false,
};

/**
 * The start time of each cycle, in seconds since the start of the test.
 */
let starts: number[];

/**
 * What the next cycles return, then quiet cycles.
 */
let results: (CycleReport | Error | Promise<CycleReport>)[];

/**
 * Whether the plugin synchronizes by itself.
 */
let automatic: boolean;

/**
 * The cadence under test.
 */
let cadence: Cadence;

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  starts = [];
  results = [];
  automatic = true;
  cadence = new Cadence({
    run: async () => {
      starts.push(Date.now() / 1000);
      const result = results.shift() ?? QUIET;
      if (result instanceof Error) {
        throw result;
      }
      return result;
    },
    onEnd: () => undefined,
    delay: () => 10_000,
    automatic: () => automatic,
    now: () => Date.now(),
    later: (work, ms) => {
      const timer = setTimeout(work, ms);
      return () => {
        clearTimeout(timer);
      };
    },
  });
  return () => {
    vi.useRealTimers();
  };
});

/**
 * Let time pass.
 *
 * @param seconds The duration in seconds.
 */
async function pass(seconds: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(seconds * 1000);
}

describe("cadence", () => {
  test("a modification starts a cycle ten seconds after the last one", async () => {
    cadence.changed(false);
    await pass(6);
    cadence.changed(false);
    await pass(9);
    expect(starts).toEqual([]);
    await pass(1);
    expect(starts).toEqual([16]);
  });

  test("typing waits thirty seconds of silence, three minutes at most", async () => {
    for (let second = 0; second < 200; second += 5) {
      if (starts.length === 0) {
        cadence.changed(true);
      }
      await pass(5);
    }
    expect(starts[0]).toBe(180);
  });

  test("leaving the note sends what remains at once, and only then", async () => {
    cadence.flush();
    await pass(1);
    expect(starts).toEqual([]);
    cadence.changed(true);
    cadence.flush();
    await pass(0);
    expect(starts).toEqual([1]);
  });

  test("the server is looked at less and less often without activity", async () => {
    cadence.resume();
    await pass(4000);
    const gaps = starts
      .slice(1)
      .map((start, i) => Math.round(start - starts[i]!));
    expect(gaps[0]).toBe(30);
    expect(gaps[gaps.length - 1]).toBe(300);
    expect(gaps).toEqual([...gaps].sort((a, b) => a - b));
  });

  test("a modification does not postpone a cycle that is due now", async () => {
    results.push({ ...QUIET, again: true, sent: 1 });
    await cadence.syncNow();
    expect(starts).toEqual([0]);
    cadence.changed(true);
    await pass(0);
    expect(starts).toEqual([0, 0]);
    expect(cadence.isDirty).toBe(false);
  });

  test("demands during a cycle start exactly one more", async () => {
    let finish = (_: CycleReport): void => undefined;
    results.push(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    cadence.resume();
    await pass(1);
    void cadence.syncNow();
    void cadence.syncNow();
    cadence.resume();
    await pass(1);
    expect(starts).toEqual([0]);
    finish(QUIET);
    await pass(5);
    expect(starts).toEqual([0, 2]);
  });

  test("typing during a cycle does not start the next one right away", async () => {
    let finish = (_: CycleReport): void => undefined;
    results.push(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    cadence.resume();
    await pass(1);
    cadence.changed(true);
    finish(QUIET);
    await pass(29);
    expect(starts).toEqual([0]);
    await pass(1);
    expect(starts).toEqual([0, 31]);
  });

  test("failures wait from five seconds to five minutes, and the network resets it", async () => {
    results = Array.from({ length: 10 }, () => new Error("network"));
    cadence.resume();
    await pass(40);
    expect(starts).toEqual([0, 5, 15, 35]);
    expect(cadence.state).toBe("paused");
    await pass(2000);
    const late = starts.length;
    expect(starts[late - 1]! - starts[late - 2]!).toBeLessThanOrEqual(300);
    cadence.resume();
    await pass(0);
    expect(starts).toHaveLength(late + 1);
  });

  test("a pause of the server ends at the announced time, not before", async () => {
    results.push({
      ...QUIET,
      outcome: { kind: "waiting", until: 600_000, budget: "writes" },
    });
    cadence.resume();
    await pass(10);
    cadence.changed(false);
    cadence.resume();
    await pass(589);
    expect(starts).toEqual([0]);
    await pass(1);
    expect(starts).toEqual([0, 600]);
  });

  test("a decision that only the user can take stops everything until asked", async () => {
    results.push({ ...QUIET, outcome: { kind: "session", detail: "" } });
    cadence.resume();
    await pass(1);
    cadence.changed(false);
    cadence.resume();
    await pass(10_000);
    expect(starts).toEqual([0]);
    expect(cadence.state).toBe("stopped");
    await cadence.syncNow();
    expect(starts).toHaveLength(2);
  });

  test("without automatic synchronization only the command starts a cycle", async () => {
    automatic = false;
    cadence.changed(false);
    cadence.resume();
    await pass(1000);
    expect(starts).toEqual([]);
    await cadence.syncNow();
    await pass(1000);
    expect(starts).toEqual([1000]);
  });

  test("nothing starts once it is closed", async () => {
    cadence.changed(false);
    await cadence.close();
    cadence.resume();
    await pass(1000);
    expect(starts).toEqual([]);
  });
});
