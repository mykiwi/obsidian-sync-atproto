import { describe, expect, test } from "vitest";
import { scenarioOf } from "./scenario.js";
import { explain, runScenario } from "./simulation.js";
import type { Violation } from "./verify.js";

/**
 * The number of seeds of an ordinary run, all files together.
 */
const SEEDS = 300;

/**
 * The number of test files that share the seeds, one process each.
 */
const PARTS = 4;

/**
 * The number of failures that one file explains, since it takes long.
 */
const MAX_EXPLAINED = 3;

/**
 * Read a number given to the test run from outside.
 *
 * @param name The name of the environment variable.
 * @param otherwise The value when it is absent.
 * @returns The number.
 */
function setting(name: string, otherwise: number): number {
  const { process } = globalThis as unknown as {
    process: { env: Record<string, string | undefined> };
  };
  return Number(process.env[name] ?? otherwise);
}

/**
 * Give the seeds of this run.
 *
 * @returns The first seed, and the number of seeds.
 */
export function seedRange(): { start: number; count: number } {
  return {
    start: setting("SIM_START", 1),
    count: setting("SIM_SEEDS", SEEDS),
  };
}

/**
 * Declare the simulations of one part of the seeds.
 *
 * @param part The number of the part, from 0.
 */
export function describeSimulation(part: number): void {
  const { start, count } = seedRange();
  const seeds: number[] = [];
  for (let seed = start + part; seed < start + count; seed += PARTS) {
    seeds.push(seed);
  }
  describe.runIf(seeds.length > 0)(`simulation, part ${part + 1}`, () => {
    test(
      "every seed converges, loses nothing, and comes to rest",
      { timeout: Math.max(120_000, seeds.length * 2_000) },
      async () => {
        const failures: [number, Violation][] = [];
        for (const seed of seeds) {
          const { violation } = await runScenario(scenarioOf(seed));
          if (violation) {
            failures.push([seed, violation]);
          }
        }
        const reports: string[] = [];
        for (const [seed, violation] of failures.slice(0, MAX_EXPLAINED)) {
          reports.push(await explain(seed, violation));
        }
        expect(
          failures.length,
          [
            `Failing seeds: ${failures.map(([seed, { rule }]) => `${seed} (${rule})`).join(", ")}`,
            ...reports,
          ].join("\n\n"),
        ).toBe(0);
      },
    );
  });
}
