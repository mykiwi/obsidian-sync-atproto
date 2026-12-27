import { hex } from "../crypto/bytes.js";
import { sha256 } from "../crypto/envelope.js";

/**
 * The points of one write.
 */
export const WRITE_POINTS: Record<string, number> = {
  create: 3,
  update: 2,
  delete: 1,
};

/**
 * The hourly point budget.
 */
export const HOURLY_BUDGET = 5000;

/**
 * The daily point budget.
 */
export const DAILY_BUDGET = 35000;

/**
 * The retry delay from a 429 response.
 *
 * @param headers The response headers.
 * @returns The delay in milliseconds.
 */
export function retryDelay(headers: Headers): number {
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) {
      return seconds * 1000;
    }
  }
  const reset = headers.get("ratelimit-reset");
  if (reset) {
    return Math.max(0, Number(reset) * 1000 - Date.now());
  }
  return 60_000;
}

/**
 * Check a head against the expected LtHash state.
 *
 * @param expected The expected state bytes.
 * @param headData The `data` bytes of the head.
 * @returns Whether the state matches.
 */
export async function lthashMatches(
  expected: Uint8Array,
  headData: Uint8Array,
): Promise<boolean> {
  return hex(await sha256(expected)) === hex(headData);
}
