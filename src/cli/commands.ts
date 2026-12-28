import { type AppModel, UserError } from "../core/app/model.js";
import type { Platform } from "../core/app/platform.js";
import { conflictsCommand } from "./commands/conflicts.js";
import { deletedCommand } from "./commands/deleted.js";
import { historyCommand } from "./commands/history.js";
import { resolveCommand } from "./commands/resolve.js";
import { restoreCommand } from "./commands/restore.js";
import { statusCommand } from "./commands/status.js";
import { syncCommand } from "./commands/sync.js";
import {
  type Answer,
  CliError,
  type Command,
  type Parameters,
} from "./contract.js";

/**
 * Every command, in the order of the help.
 */
const COMMANDS: readonly Command[] = [
  statusCommand,
  syncCommand,
  historyCommand,
  conflictsCommand,
  deletedCommand,
  restoreCommand,
  resolveCommand,
];

/**
 * A command that a program can run on a vault, without any screen.
 */
export interface CliCommand extends Pick<
  Command,
  "name" | "description" | "flags"
> {
  /**
   * Run the command. It never rejects: a failure is an answer too.
   *
   * @param parameters What was typed after the command.
   * @returns The answer, as JSON.
   */
  run(parameters: Parameters): Promise<string>;
}

/**
 * Turn a failure into an answer.
 *
 * @param error What was thrown.
 * @returns The code and the message, without any technical detail.
 */
function describeFailure(error: unknown): Answer {
  if (error instanceof CliError || error instanceof UserError) {
    return { code: error.code, message: error.message };
  }
  return {
    code: "unexpected",
    message:
      "Something unexpected happened. The user can copy the debug info from the settings of the plugin.",
  };
}

/**
 * Create the commands that a program can run, such as an AI.
 *
 * They read the state, and do what can be undone from the history. They never
 * give a key, disconnect the device nor confirm a large deletion: that takes
 * a person, in the screens.
 *
 * @param model What the plugin can show and do.
 * @param later The timer that ends a wait.
 * @returns The commands, the status first.
 */
export function createCommands(
  model: AppModel,
  later: Platform["later"],
): CliCommand[] {
  return COMMANDS.map((command) => ({
    name: command.name,
    description: command.description,
    flags: command.flags,
    run: async (parameters) => {
      let answer: Answer;
      try {
        answer = {
          ok: true,
          ...(await command.run({ model, later }, parameters)),
        };
      } catch (error) {
        answer = { ok: false, error: describeFailure(error) };
      }
      return JSON.stringify(answer, null, 2);
    },
  }));
}
