import { describe, expect, test } from "vitest";
import {
  type Action,
  type Scenario,
  scenarioOf,
  type Step,
} from "./scenario.js";
import { runScenario } from "./simulation.js";

/**
 * List everything that a scenario asks for, by kind.
 *
 * @param scenario The scenario to look at.
 * @returns The kinds, without duplicates.
 */
function kindsOf(scenario: Scenario): Set<string> {
  const kinds = new Set<string>();
  const addAction = (action: Action, where: string): void => {
    kinds.add(`${where} ${action.do}`);
    if (action.do === "create") {
      kinds.add(`content ${action.content}`);
    }
    if (action.do === "resolve") {
      kinds.add(`choice ${action.choice}`);
    }
  };
  const addStep = (step: Step): void => {
    kinds.add(`step ${step.do}`);
    if (step.do === "user") {
      addAction(step.action, "user");
    }
    if (step.do === "closed") {
      step.actions.forEach((action) => addAction(action, "closed"));
    }
    if (step.do === "disk") {
      kinds.add(`disk ${step.fault ?? "works"}`);
    }
    if (step.do === "exclude") {
      kinds.add(step.pattern === null ? "excludes nothing" : "excludes");
    }
    if (step.do === "limit") {
      kinds.add(step.size === null ? "takes any size" : "takes small files");
    }
    for (const { event, method, when } of step.do === "cycle"
      ? step.interrupts
      : []) {
      kinds.add(`during a cycle ${event.do}`);
      kinds.add(method === undefined ? "anywhere" : `${when} ${method}`);
      if (event.do === "user") {
        addAction(event.action, "interrupting");
      }
      if (event.do === "crash") {
        kinds.add(event.forget ? "crash and forget" : "crash");
      }
    }
  };
  scenario.steps.forEach(addStep);
  kinds.add(`${scenario.devices.length} devices`);
  for (const { skew, ignoreCase, granularity } of scenario.devices) {
    kinds.add(skew === 0 ? "right clock" : skew < 0 ? "late" : "early");
    kinds.add(ignoreCase ? "ignores case" : "sees case");
    kinds.add(`dates of ${granularity} ms`);
  }
  return kinds;
}

/**
 * Everything that a user can do.
 */
const ACTIONS: Action["do"][] = [
  "create",
  "insert",
  "replace",
  "clear",
  "copy",
  "rename",
  "case",
  "folder",
  "swap",
  "delete",
  "clean",
  "untrash",
  "restore",
  "resolve",
];

describe("the simulation itself", () => {
  test("two seeds give different operations", () => {
    const all = Array.from({ length: 300 }, (_, at) =>
      JSON.stringify(scenarioOf(at + 1).steps),
    );
    expect(new Set(all).size).toBe(300);
  });

  test("the same seed gives the same story, to the last line", async () => {
    for (const seed of [3, 14, 159]) {
      const first = await runScenario(scenarioOf(seed));
      const second = await runScenario(scenarioOf(seed));
      expect(first.log.length).toBeGreaterThan(20);
      expect(second.log).toEqual(first.log);
    }
  });

  test("the 300 seeds ask for every kind of operation and fault", () => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= 300; seed++) {
      kindsOf(scenarioOf(seed)).forEach((kind) => seen.add(kind));
    }
    const wanted = [
      ...ACTIONS.flatMap((action) => [
        `user ${action}`,
        `interrupting ${action}`,
      ]),
      // The screens of the plugin need Obsidian.
      ...ACTIONS.filter((a) => a !== "restore" && a !== "resolve").map(
        (action) => `closed ${action}`,
      ),
      ...["note", "dated", "crlf", "empty", "large"].map((c) => `content ${c}`),
      ...["keep-current", "take-other", "keep-both"].map((c) => `choice ${c}`),
      ...["sync", "forget", "network", "wait", "decide"].map(
        (step) => `step ${step}`,
      ),
      ...["user", "offline", "limited", "crash", "other", "slow"].map(
        (event) => `during a cycle ${event}`,
      ),
      ...["read", "write", "partial", "works"].map((fault) => `disk ${fault}`),
      ...["2 devices", "3 devices", "4 devices"],
      ...["right clock", "late", "early", "ignores case", "sees case"],
      ...["dates of 1 ms", "dates of 2000 ms", "crash", "crash and forget"],
      ...["excludes", "excludes nothing", "anywhere"],
      ...["takes small files", "takes any size"],
      ...["before readPiece", "during partials.append", "during adopt"],
    ];
    expect(wanted.filter((kind) => !seen.has(kind))).toEqual([]);
  });
});
