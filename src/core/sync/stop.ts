import type { CycleOutcome, StopReason } from "../contracts.js";
import type { RemoteError } from "../remote/errors.js";

/**
 * The signal that ends a cycle before its last step.
 */
export class CycleEnd extends Error {
  /**
   * Create a new cycle end instance.
   *
   * @param outcome How the cycle ends.
   */
  constructor(readonly outcome: CycleOutcome) {
    super(`The cycle ended: ${outcome.kind}.`);
  }
}

/**
 * Build the signal that stops the synchronization until the user acts.
 *
 * @param reason The reason to show.
 * @param detail The technical detail.
 * @returns The signal, to be thrown.
 */
export function stop(reason: StopReason, detail: string): CycleEnd {
  return new CycleEnd({ kind: "stopped", reason, detail });
}

/**
 * Get how a cycle ends after a remote error that no step could handle.
 *
 * @param error The error of the request.
 * @param now The current time, for a pause without an announced end.
 * @returns The outcome of the cycle, or `null` when the server refuses a
 * request that it should accept. Waiting would not help: the user has to know.
 */
export function outcomeOf(
  error: RemoteError,
  now: number,
): CycleOutcome | null {
  switch (error.kind) {
    case "session":
      return { kind: "session", detail: error.code };
    case "stopped":
      return {
        kind: "stopped",
        reason: error.reason ?? "vault-missing",
        detail: error.code,
      };
    case "waiting":
      return {
        kind: "waiting",
        until: error.until ?? now + 60_000,
        budget: error.budget ?? "other",
      };
    case "offline":
      return { kind: "offline", detail: error.code };
    default:
      return null;
  }
}
