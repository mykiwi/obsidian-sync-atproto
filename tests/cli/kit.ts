import { expect } from "vitest";
import { type CliCommand, createCommands } from "../../src/cli/commands.js";
import type { OpenConflict } from "../../src/core/contracts.js";
import type { FakeModel } from "../ui/fake-model.js";

/**
 * The date of `NOON`, as the answers write it.
 */
export const NOON_TEXT = "2026-12-20T12:00:00.000Z";

/**
 * The commands of a terminal, whose waits end when the test decides.
 */
export class Cli {
  /**
   * The commands, by name.
   */
  readonly commands: ReadonlyMap<string, CliCommand>;

  /**
   * The waits that run, with how to end each one.
   */
  waits: { ms: number; end: () => void }[] = [];

  /**
   * Create a new CLI instance.
   *
   * @param model What the plugin knows.
   */
  constructor(model: FakeModel) {
    const list = createCommands(model, (end, ms) => {
      const wait = { ms, end };
      this.waits.push(wait);
      return () => {
        this.waits = this.waits.filter((other) => other !== wait);
      };
    });
    this.commands = new Map(list.map((command) => [command.name, command]));
  }

  /**
   * Run a command, as a terminal does.
   *
   * @param name The name of the command.
   * @param parameters What follows it.
   * @returns What the terminal shows.
   */
  text(name: string, parameters: Record<string, string> = {}): Promise<string> {
    return this.commands.get(name)!.run(parameters);
  }

  /**
   * Run a command, and read its answer as a program does.
   *
   * @param name The name of the command.
   * @param parameters What follows it.
   * @returns The answer.
   */
  async run(
    name: string,
    parameters: Record<string, string> = {},
  ): Promise<Record<string, unknown>> {
    return JSON.parse(await this.text(name, parameters)) as Record<
      string,
      unknown
    >;
  }
}

/**
 * Create a conflict on `Note.md`.
 *
 * @param patch The fields that matter for the test.
 */
export function conflict(patch: Partial<OpenConflict> = {}): OpenConflict {
  return {
    copy: "f2",
    copyPath: "Note (conflict).md",
    original: "f1",
    originalPath: "Note.md",
    commit: "c2",
    answer: null,
    ...patch,
  };
}

/**
 * Write a refusal as the commands answer it.
 *
 * @param code The expected word.
 */
export function refusal(code: string): unknown {
  return {
    ok: false,
    error: { code, message: expect.stringMatching(/^[A-Z].*\.$/u) as unknown },
  };
}
