import type { Fault as DiskFault } from "../helpers/fake-vault.js";
import { Random } from "../helpers/random.js";

/**
 * The nature of the content that a user gives to a new file.
 */
export type ContentKind = "note" | "dated" | "crlf" | "empty" | "large";

/**
 * Something that a user does on one device.
 *
 * A file is given by a number, taken modulo the files that are there: the same
 * action still means something once other steps are removed.
 */
export type Action =
  | { do: "create"; path: number; content: ContentKind }
  | { do: "insert"; file: number; at: number }
  | { do: "replace"; file: number; at: number }
  | { do: "clear"; file: number }
  | { do: "copy"; file: number; path: number }
  | { do: "rename"; file: number; path: number }
  | { do: "case"; file: number }
  | { do: "folder"; to: number }
  | { do: "swap"; file: number; other: number }
  | { do: "delete"; file: number }
  | { do: "clean" }
  | { do: "untrash"; file: number }
  | { do: "restore"; file: number; version: number }
  | {
      do: "resolve";
      file: number;
      choice: "keep-current" | "take-other" | "keep-both";
    };

/**
 * What happens in the middle of a cycle.
 *
 * - `user`: the user of the device acts.
 * - `offline`: the request fails, or its answer is lost.
 * - `limited`: the server asks to wait.
 * - `crash`: the app is killed, and may lose its local state.
 * - `other`: another device runs a whole cycle meanwhile.
 * - `slow`: more than a minute passes, which ends the turn of a large file.
 */
export type Event =
  | { do: "user"; action: Action }
  | { do: "offline" }
  | { do: "limited" }
  | { do: "crash"; forget: boolean }
  | { do: "other"; device: number }
  | { do: "slow" };

/**
 * An event with the point of the cycle where it happens.
 */
export interface Interrupt {
  /**
   * The only method to look at, or any when absent.
   */
  method?: string;

  /**
   * The only moment to look at, or any when absent.
   */
  when?: "before" | "during" | "after";

  /**
   * The number of matching points to let pass first.
   */
  skip: number;

  /**
   * What happens there.
   */
  event: Event;
}

/**
 * One step of a scenario.
 */
export type Step =
  | { do: "user"; device: number; action: Action }
  | { do: "closed"; device: number; actions: Action[] }
  | { do: "cycle"; device: number; interrupts: Interrupt[] }
  | { do: "sync" }
  | { do: "forget"; device: number }
  | { do: "network"; device: number; online: boolean }
  | { do: "exclude"; device: number; pattern: string | null }
  | { do: "limit"; device: number; size: number | null }
  | { do: "disk"; device: number; file: number; fault: DiskFault | null }
  | { do: "decide"; device: number; answer: "delete" | "restore" }
  | { do: "wait"; ms: number };

/**
 * The nature of a simulated device.
 */
export interface DeviceSpec {
  /**
   * What its clock adds to the real time.
   */
  skew: number;

  /**
   * Whether its disk ignores the case of the names.
   */
  ignoreCase: boolean;

  /**
   * The precision of the dates of its files, in milliseconds.
   */
  granularity: number;
}

/**
 * Everything that happens in one simulation.
 */
export interface Scenario {
  /**
   * The number that gave the scenario, and that gives the random bytes.
   */
  seed: number;

  /**
   * The devices that share the vault.
   */
  devices: DeviceSpec[];

  /**
   * The steps, in order.
   */
  steps: Step[];
}

/**
 * The folder that a user may exclude, or rename.
 */
export const FOLDERS = ["Dir", "dir", "Moved"];

/**
 * The paths that every user picks from, so that they often meet.
 */
export const PATHS = [
  "a.md",
  "b.md",
  "Dir/a.md",
  "Dir/d.md",
  "Dir/Sub/e.md",
  "été.md",
  "x.bin",
  "Dir/y.png",
];

/**
 * The patterns that a user may exclude.
 */
const PATTERNS = ["Dir", "*.bin", "b.md", "**/a.md"];

/**
 * The maximum sizes that a user may choose, around the size of the notes.
 */
const LIMITS = [60, 120, 180, 1_000];

/**
 * The methods on which an interruption matters most, with their moments.
 */
const TARGETS: { method: string; when: ("before" | "during" | "after")[] }[] = [
  { method: "applyWrites", when: ["before", "after"] },
  { method: "write", when: ["before", "during", "during", "after"] },
  { method: "move", when: ["before", "after"] },
  { method: "remove", when: ["before", "after"] },
  { method: "uploadBlob", when: ["before", "after"] },
  { method: "getCommit", when: ["before", "after"] },
  { method: "getPack", when: ["before", "after"] },
  { method: "list", when: ["before", "after"] },
  { method: "read", when: ["before", "after"] },
  { method: "readPiece", when: ["before", "after"] },
  { method: "partials.append", when: ["before", "during", "after"] },
  { method: "adopt", when: ["before", "during", "during", "after"] },
];

/**
 * Choose an item according to weights.
 *
 * @template T The items.
 *
 * @param random The source of the choice.
 * @param items The items, each one after its weight.
 * @returns The chosen item.
 */
function weighted<T>(random: Random, items: [number, () => T][]): T {
  let at = random.int(items.reduce((total, [weight]) => total + weight, 0));
  for (const [weight, make] of items) {
    at -= weight;
    if (at < 0) {
      return make();
    }
  }
  return items[0]![1]();
}

/**
 * Invent an action of a user.
 *
 * @param random The source of every choice.
 * @returns What the user does.
 */
function action(random: Random): Action {
  const file = random.int(1000);
  const path = random.int(1000);
  const at = random.int(1000);
  return weighted<Action>(random, [
    [
      12,
      () => ({
        do: "create",
        path,
        content: random.pick([
          "note",
          "note",
          "note",
          "dated",
          "crlf",
          "empty",
        ] as const),
      }),
    ],
    [18, () => ({ do: "insert", file, at })],
    [18, () => ({ do: "replace", file, at })],
    [2, () => ({ do: "clear", file })],
    [3, () => ({ do: "copy", file, path })],
    [10, () => ({ do: "rename", file, path })],
    [3, () => ({ do: "case", file })],
    [3, () => ({ do: "folder", to: random.int(FOLDERS.length) })],
    [4, () => ({ do: "swap", file, other: at })],
    [9, () => ({ do: "delete", file })],
    [1, () => ({ do: "clean" })],
    [4, () => ({ do: "untrash", file })],
    [4, () => ({ do: "restore", file, version: at })],
    [
      5,
      () => ({
        do: "resolve",
        file,
        choice: random.pick([
          "keep-current",
          "take-other",
          "keep-both",
        ] as const),
      }),
    ],
  ]);
}

/**
 * Invent an event in the middle of a cycle.
 *
 * @param random The source of every choice.
 * @param devices The number of devices.
 * @returns The event, with its place.
 */
function interrupt(random: Random, devices: number): Interrupt {
  const event = weighted<Event>(random, [
    [10, () => ({ do: "user", action: action(random) })],
    [5, () => ({ do: "offline" })],
    [2, () => ({ do: "limited" })],
    [6, () => ({ do: "crash", forget: random.chance(0.15) })],
    [3, () => ({ do: "other", device: random.int(devices) })],
    [4, () => ({ do: "slow" })],
  ]);
  if (random.chance(0.4)) {
    return { skip: random.int(50), event };
  }
  const target = random.pick(TARGETS);
  return {
    method: target.method,
    when: random.pick(target.when),
    skip: random.chance(0.7) ? 0 : random.int(4),
    event,
  };
}

/**
 * Invent one step.
 *
 * @param random The source of every choice.
 * @param devices The number of devices.
 * @returns What happens next.
 */
function step(random: Random, devices: number): Step {
  const device = random.int(devices);
  return weighted<Step>(random, [
    [38, () => ({ do: "user", device, action: action(random) })],
    [
      4,
      () => ({
        do: "closed",
        device,
        actions: Array.from({ length: 1 + random.int(3) }, () =>
          action(random),
        ),
      }),
    ],
    [
      38,
      () => ({
        do: "cycle",
        device,
        interrupts: random.chance(0.45)
          ? Array.from({ length: 1 + random.int(3) }, () =>
              interrupt(random, devices),
            )
          : [],
      }),
    ],
    [3, () => ({ do: "sync" })],
    [1, () => ({ do: "forget", device })],
    [4, () => ({ do: "network", device, online: random.chance(0.5) })],
    [
      4,
      () => ({
        do: "exclude",
        device,
        pattern: random.chance(0.5) ? random.pick(PATTERNS) : null,
      }),
    ],
    [
      3,
      () => ({
        do: "limit",
        device,
        size: random.chance(0.6) ? random.pick(LIMITS) : null,
      }),
    ],
    [
      3,
      () => ({
        do: "disk",
        device,
        file: random.int(1000),
        fault: random.pick(["read", "write", "partial", null, null] as const),
      }),
    ],
    [
      1,
      () => ({
        do: "decide",
        device,
        answer: random.pick(["delete", "restore"] as const),
      }),
    ],
    [
      4,
      () => ({
        do: "wait",
        ms: random.pick([500, 60_000, 3_600_000, 90_000_000]),
      }),
    ],
  ]);
}

/**
 * Invent a whole scenario.
 *
 * @param seed The number that decides everything.
 * @returns Everything that will happen.
 */
export function scenarioOf(seed: number): Scenario {
  const random = new Random(seed * 7919);
  const devices = Array.from({ length: 2 + random.int(3) }, (): DeviceSpec => ({
    skew: random.chance(0.6)
      ? 0
      : random.pick([-600_000, -3_000, 90_000, 172_800_000]),
    ignoreCase: random.chance(0.25),
    granularity: random.chance(0.2) ? 2_000 : 1,
  }));
  const steps: Step[] = [];
  const start = 2 + random.int(5);
  for (let i = 0; i < start; i++) {
    steps.push({
      do: "user",
      device: random.chance(0.8) ? 0 : random.int(devices.length),
      action: {
        do: "create",
        path: random.int(1000),
        content: random.chance(0.05) ? "large" : "note",
      },
    });
  }
  if (random.chance(0.05)) {
    // Enough files for the safeguard against mass deletions to speak.
    for (let i = 0; i < 12; i++) {
      steps.push({
        do: "user",
        device: 0,
        action: { do: "create", path: PATHS.length + i, content: "note" },
      });
    }
  }
  if (random.chance(0.75)) {
    steps.push({ do: "sync" });
  }
  const length = 10 + random.int(30);
  for (let i = 0; i < length; i++) {
    steps.push(step(random, devices.length));
  }
  return { seed, devices, steps };
}

/**
 * List the scenarios that are a little simpler than another one.
 *
 * @param scenario The scenario to simplify.
 * @param size The number of steps to remove at once.
 * @returns The candidates, one at a time.
 */
function* simpler(scenario: Scenario, size: number): Generator<Scenario> {
  const { steps, devices } = scenario;
  for (let at = steps.length - size; at > -size; at -= size) {
    const kept = steps.filter((_, i) => i < at || i >= at + size);
    if (kept.length < steps.length) {
      yield { ...scenario, steps: kept };
    }
  }
  if (size > 1) {
    return;
  }
  for (const [at, step] of steps.entries()) {
    const replace = (next: Step): Scenario => ({
      ...scenario,
      steps: steps.map((other, i) => (i === at ? next : other)),
    });
    if (step.do === "cycle") {
      for (const removed of step.interrupts) {
        yield replace({
          ...step,
          interrupts: step.interrupts.filter((other) => other !== removed),
        });
      }
    }
    if (step.do === "closed" && step.actions.length > 1) {
      for (const removed of step.actions) {
        yield replace({
          ...step,
          actions: step.actions.filter((other) => other !== removed),
        });
      }
    }
    if (step.do === "sync") {
      for (const device of devices.keys()) {
        yield replace({ do: "cycle", device, interrupts: [] });
      }
    }
  }
  const last = devices.length - 1;
  if (
    last > 1 &&
    !steps.some((step) => "device" in step && step.device === last)
  ) {
    yield { ...scenario, devices: devices.slice(0, last) };
  }
  for (const [at, device] of devices.entries()) {
    for (const plain of [
      { ...device, skew: 0 },
      { ...device, ignoreCase: false },
      { ...device, granularity: 1 },
    ]) {
      if (JSON.stringify(plain) !== JSON.stringify(device)) {
        yield {
          ...scenario,
          devices: devices.map((other, i) => (i === at ? plain : other)),
        };
      }
    }
  }
}

/**
 * Remove from a scenario what its failure does not need.
 *
 * @param scenario The failing scenario.
 * @param fails Whether a simpler scenario still fails the same way.
 * @param budget The number of scenarios to try.
 * @returns The simplest failing scenario that was found.
 */
export async function shrink(
  scenario: Scenario,
  fails: (candidate: Scenario) => Promise<boolean>,
  budget = 600,
): Promise<Scenario> {
  let best = scenario;
  let size = Math.max(1, best.steps.length >> 1);
  for (let left = budget; left > 0;) {
    let progress = false;
    for (const candidate of simpler(best, size)) {
      if (left-- <= 0) {
        break;
      }
      if (await fails(candidate)) {
        best = candidate;
        progress = true;
        break;
      }
    }
    if (!progress) {
      if (size === 1) {
        break;
      }
      size = Math.max(1, size >> 1);
    }
  }
  return best;
}
