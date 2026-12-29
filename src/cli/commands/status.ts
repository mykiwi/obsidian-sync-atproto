import { PROBLEM_MESSAGES } from "../../core/app/errors.js";
import type { AppModel } from "../../core/app/model.js";
import type { Progress } from "../../core/contracts.js";
import type { Answer, Command } from "../contract.js";
import { LIMIT, limitOf } from "../parameters.js";
import { explain, moment } from "../state.js";

/**
 * Get what an answer tells of a running cycle.
 *
 * @param progress The phase and its counters, or `null` when none is known.
 * @returns The phase and the number of files, without the estimated sizes.
 */
function countersOf(progress: Progress | null): Omit<Progress, "bytes"> | null {
  return (
    progress && {
      phase: progress.phase,
      done: progress.done,
      total: progress.total,
    }
  );
}

/**
 * Describe the whole state.
 *
 * @param model What the plugin knows.
 * @param limit The largest number of items in each list.
 * @returns The state, then everything that waits for the user.
 */
export function describeStatus(model: AppModel, limit: number): Answer {
  const { activity, conflicts, signInNeeded, requests } = model.status();
  const held = model.heldDeletions();
  const problems = model.problems();
  const isSignInHidden = signInNeeded && activity.kind !== "signed-out";
  return {
    state: activity.kind,
    message: explain(activity),
    vault: model.vaultName() || null,
    device: model.deviceName(),
    ...(activity.kind === "synced"
      ? {
          lastSync: activity.at === null ? null : moment(activity.at),
          changesToSend: activity.pending,
        }
      : {}),
    ...(activity.kind === "syncing"
      ? { progress: countersOf(activity.progress) }
      : {}),
    ...(isSignInHidden ? { signIn: explain({ kind: "signed-out" }) } : {}),
    ordersWaiting: requests,
    conflicts,
    deletionsWaiting: {
      total: held.length,
      ...(held.length === 0
        ? {}
        : {
            message:
              "Many files disappeared together. Only the user can confirm it, with “Show sync status” in Obsidian.",
          }),
      items: held.slice(0, limit).map(({ path, side }) => ({
        path,
        deletedOn: side === "local" ? "this-device" : "another-device",
      })),
    },
    problems: {
      total: problems.length,
      items: problems.slice(0, limit).map(({ path, code }) => ({
        path: path ?? null,
        code,
        message: PROBLEM_MESSAGES[code],
      })),
    },
  };
}

/**
 * What tells if all is well, and what waits for the user.
 */
export const statusCommand: Command = {
  name: "status",
  description: "Tell if the vault is synced, and what waits for the user",
  flags: { limit: LIMIT },
  run: ({ model }, parameters) => describeStatus(model, limitOf(parameters)),
};
