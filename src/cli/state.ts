import type { Activity, AppModel } from "../core/app/model.js";
import type { StopReason } from "../core/contracts.js";
import { type Answer, CliError } from "./contract.js";

/**
 * What to say for each reason to stop.
 */
const STOPS: Record<StopReason, string> = {
  "vault-missing": "The vault is no longer on the server.",
  "history-lost": "The server lost a part of the history.",
  "other-key": "The vault on the server has another key.",
  "account-unavailable": "The account is suspended or deactivated.",
  "app-refused": "The server does not accept this plugin.",
};

/**
 * Write a moment in the format that programs read.
 *
 * @param at The time in milliseconds.
 * @returns The date in ISO 8601, in UTC.
 */
export function moment(at: number): string {
  return new Date(at).toISOString();
}

/**
 * Explain a state, with what only the user can do about it.
 *
 * @param activity What the plugin is doing.
 * @returns One or two sentences.
 */
export function explain(activity: Activity): string {
  switch (activity.kind) {
    case "not-set-up":
      return "Sync is not set up. The user has to run “Set up sync” in Obsidian.";
    case "starting":
      return "The plugin is starting. Try again in a few seconds.";
    case "synced":
      if (activity.at === null) {
        return "Nothing was synced yet since Obsidian started.";
      }
      return activity.pending
        ? "Automatic sync is off, and changes wait for a sync."
        : "Everything is synced.";
    case "syncing":
      return "A sync is running.";
    case "offline":
      return "The server cannot be reached. Sync goes on by itself when it answers again.";
    case "waiting":
      return `The server limits the number of requests until ${moment(activity.until)}. Sync goes on by itself.`;
    case "signed-out":
      return "The user has to run “Sign in again” in Obsidian.";
    case "locked":
      return "The key of the vault is not on this device. The user has to run “Unlock this device” in Obsidian.";
    case "update-needed":
      return "Another device uses a newer version of the plugin. The user has to update it here.";
    case "stopped":
      return `${STOPS[activity.reason]} The user has to run “Show sync status” in Obsidian to decide.`;
    case "failed":
      return `The last sync failed: ${activity.detail}`;
    case "keyring-damaged":
      return "The vault is damaged on the server, and a new device cannot open it. The user has to run “Show sync status” in Obsidian to repair it.";
  }
}

/**
 * Refuse to go on when the vault cannot be read on this device.
 *
 * An empty list would say that there is nothing, which nobody knows.
 *
 * @param model What the plugin knows.
 *
 * @throws {CliError} With what the user has to do.
 */
export function checkReadable(model: AppModel): void {
  const { activity } = model.status();
  if (["not-set-up", "starting", "locked"].includes(activity.kind)) {
    throw new CliError(activity.kind, explain(activity));
  }
}

/**
 * Answer with a list, unless it may be empty only because of a failure.
 *
 * @param model What the plugin knows.
 * @param total The number of items that exist.
 * @param items The items to give.
 * @returns The answer.
 *
 * @throws {CliError} When nothing can be told from an empty list.
 */
export function listOf(
  model: AppModel,
  total: number,
  items: Answer[],
): Answer {
  const { activity } = model.status();
  if (total === 0 && activity.kind === "failed") {
    throw new CliError("failed", explain(activity));
  }
  return { total, items };
}
