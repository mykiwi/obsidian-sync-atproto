import type { AppModel } from "../../core/app/model.js";
import type { OpenConflict } from "../../core/contracts.js";
import { CliError, type Command } from "../contract.js";
import { describeOutcome, within } from "../outcome.js";
import { isSamePath, required, TIMEOUT, waitOf } from "../parameters.js";
import { checkReadable } from "../state.js";
import { CHOICES } from "./conflicts.js";

/**
 * Find the conflict to settle.
 *
 * @param model What the plugin knows.
 * @param path Where the copy or the original is.
 * @returns The only one that matches.
 *
 * @throws {CliError} When none or several have this path.
 */
function conflictAt(model: AppModel, path: string): OpenConflict {
  const conflicts = model.conflicts();
  const copy = conflicts.find(({ copyPath }) => isSamePath(copyPath, path));
  if (copy) {
    return copy;
  }
  const [first, ...others] = conflicts.filter(({ originalPath }) =>
    isSamePath(originalPath, path),
  );
  if (!first) {
    throw new CliError("not-found", "No open conflict has this path.");
  }
  if (others.length > 0) {
    throw new CliError(
      "ambiguous",
      "This file has several conflicts. Give the path of the copy to settle.",
    );
  }
  return first;
}

/**
 * What answers a conflict.
 */
export const resolveCommand: Command = {
  name: "resolve",
  description: "Settle a conflict. What is not kept stays in the history",
  flags: {
    path: {
      value: "<path>",
      description: "Conflict copy, from the list of the conflicts",
      required: true,
    },
    keep: {
      value: "original|copy|both",
      description: "Version to keep",
      required: true,
    },
    timeout: TIMEOUT,
  },
  run: async ({ model, later }, parameters) => {
    const seconds = waitOf(parameters);
    const path = required(parameters, "path");
    const keep = required(parameters, "keep");
    const action = CHOICES.get(keep);
    if (!action) {
      throw new CliError(
        "invalid-parameter",
        "Give keep=original, keep=copy or keep=both.",
      );
    }
    checkReadable(model);
    const conflict = conflictAt(model, path);
    const outcome = await within(
      model.resolve([conflict.copy], action),
      seconds,
      later,
    );
    return {
      original: conflict.originalPath,
      copy: conflict.copyPath,
      keep,
      ...describeOutcome(model, outcome),
    };
  },
};
