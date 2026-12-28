import type { AppModel, Outcome } from "../core/app/model.js";
import type { Platform } from "../core/app/platform.js";
import type { Answer } from "./contract.js";
import { explain } from "./state.js";

/**
 * Wait for some work, but not forever.
 *
 * @template T What the work gives.
 *
 * @param work The work, which goes on after the end of the wait.
 * @param seconds How long to wait.
 * @param later The timer.
 * @returns What the work gives, or `null` when it takes longer.
 */
export async function within<T>(
  work: Promise<T>,
  seconds: number,
  later: Platform["later"],
): Promise<T | null> {
  let cancel = (): void => {};
  const tooLong = new Promise<null>((resolve) => {
    cancel = later(() => {
      resolve(null);
    }, seconds * 1000);
  });
  try {
    return await Promise.race([work, tooLong]);
  } finally {
    cancel();
  }
}

/**
 * Tell how far an order went.
 *
 * @param model What the plugin knows.
 * @param outcome The result, or `null` when the wait ended before.
 * @returns Whether it is done, and otherwise what happens next.
 */
export function describeOutcome(
  model: AppModel,
  outcome: Outcome | null,
): Answer {
  if (outcome === "done") {
    return { done: true };
  }
  if (outcome === null) {
    return {
      done: false,
      message: "The sync is still running. Look at the status later.",
    };
  }
  const { activity } = model.status();
  const reason = activity.kind === "synced" ? "" : ` ${explain(activity)}`;
  return {
    done: false,
    message: `This is kept for the next sync that can do it.${reason}`,
  };
}
