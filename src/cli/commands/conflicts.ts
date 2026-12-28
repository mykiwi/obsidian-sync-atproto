import type { ConflictAction, OpenConflict } from "../../core/contracts.js";
import type { Answer, Command } from "../contract.js";
import { LIMIT, limitOf } from "../parameters.js";
import { checkReadable, listOf } from "../state.js";

/**
 * What the caller types to settle a conflict, and what it means.
 */
export const CHOICES: ReadonlyMap<string, ConflictAction> = new Map([
  ["original", "keep-current"],
  ["copy", "take-other"],
  ["both", "keep-both"],
]);

/**
 * Describe a conflict, with the words of the command that settles it.
 *
 * @param conflict The conflict given by the model.
 * @returns The two files, and the answer that waits for a sync.
 */
function describeConflict(conflict: OpenConflict): Answer {
  const { copyPath, originalPath, answer } = conflict;
  const choice = [...CHOICES].find(([, action]) => action === answer);
  return {
    original: originalPath,
    copy: copyPath,
    answer: choice ? choice[0] : null,
  };
}

/**
 * What shows the choices that wait for an answer.
 */
export const conflictsCommand: Command = {
  name: "conflicts",
  description: "List the files with two versions to choose from",
  flags: { limit: LIMIT },
  run: ({ model }, parameters) => {
    const limit = limitOf(parameters);
    checkReadable(model);
    const conflicts = model.conflicts();
    return listOf(
      model,
      conflicts.length,
      conflicts.slice(0, limit).map(describeConflict),
    );
  },
};
