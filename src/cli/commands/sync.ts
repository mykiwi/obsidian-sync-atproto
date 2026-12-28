import { CliError, type Command } from "../contract.js";
import { within } from "../outcome.js";
import { DEFAULT_LIMIT, TIMEOUT, waitOf } from "../parameters.js";
import { explain } from "../state.js";
import { describeStatus } from "./status.js";

/**
 * What exchanges the changes with the server, then gives the status.
 */
export const syncCommand: Command = {
  name: "sync",
  description: "Send and receive the changes now",
  flags: { timeout: TIMEOUT },
  run: async ({ model, later }, parameters) => {
    const seconds = waitOf(parameters);
    const before = model.status().activity;
    if (before.kind === "not-set-up" || before.kind === "starting") {
      throw new CliError(before.kind, explain(before));
    }
    const finished = await within(
      model.syncNow().then(() => true),
      seconds,
      later,
    );
    const { activity } = model.status();
    if (!["synced", "syncing", "keyring-damaged"].includes(activity.kind)) {
      throw new CliError(activity.kind, explain(activity));
    }
    return {
      done: finished === true,
      ...describeStatus(model, DEFAULT_LIMIT),
    };
  },
};
