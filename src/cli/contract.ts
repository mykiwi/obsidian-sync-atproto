import type { AppModel } from "../core/app/model.js";
import type { Platform } from "../core/app/platform.js";

/**
 * The parameters of a call, as the user or a program typed them.
 */
export type Parameters = Readonly<Record<string, string | undefined>>;

/**
 * A parameter that a command accepts.
 */
export interface Flag {
  /**
   * What the help shows in the place of the value.
   */
  value: string;

  /**
   * The explanation that the help shows.
   */
  description: string;

  /**
   * Whether the command refuses to run without it.
   */
  required?: boolean;
}

/**
 * What a command answers, before it becomes text.
 */
export type Answer = Record<string, unknown>;

/**
 * What the commands work with.
 */
export interface Context {
  /**
   * What the plugin can show and do.
   */
  model: AppModel;

  /**
   * The timer that ends a wait.
   */
  later: Platform["later"];
}

/**
 * A command, before it is given a vault.
 */
export interface Command {
  /**
   * The word that follows the identifier of the plugin.
   */
  name: string;

  /**
   * The explanation that the help shows.
   */
  description: string;

  /**
   * The parameters, by name.
   */
  flags: Record<string, Flag>;

  /**
   * Do the work, and throw what prevents it.
   *
   * @param context What the command works with.
   * @param parameters What was typed after the command.
   * @returns The answer.
   */
  run(context: Context, parameters: Parameters): Answer | Promise<Answer>;
}

/**
 * A refusal that the caller can understand, and often correct.
 */
export class CliError extends Error {
  /**
   * Create a new CLI error instance.
   *
   * @param code The word that a program can compare.
   * @param message The explanation.
   */
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CliError";
  }
}
