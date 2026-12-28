import { CliError, type Flag, type Parameters } from "./contract.js";

/**
 * The number of items in a list, unless the caller asks for another one.
 */
export const DEFAULT_LIMIT = 20;

/**
 * The largest number of items that a caller can ask for.
 */
const LARGEST_LIMIT = 1000;

/**
 * How long a command waits for the synchronization, in seconds.
 */
const DEFAULT_WAIT = 60;

/**
 * The longest wait that a caller can ask for, in seconds.
 */
const LONGEST_WAIT = 3600;

/**
 * The parameter of the lists.
 */
export const LIMIT: Flag = {
  value: "<number>",
  description: `Largest number of items (default: ${DEFAULT_LIMIT})`,
};

/**
 * The parameter of the commands that synchronize.
 */
export const TIMEOUT: Flag = {
  value: "<seconds>",
  description: `How long to wait for the sync (default: ${DEFAULT_WAIT}). It goes on afterwards`,
};

/**
 * Determine if two paths name the same file.
 *
 * @param one A path of the vault, or nothing for a deleted file.
 * @param typed The path that the caller gave.
 * @returns Whether only the way to write the accents may differ.
 */
export function isSamePath(one: string | null, typed: string): boolean {
  return one?.normalize("NFC") === typed.normalize("NFC");
}

/**
 * Read a parameter that the command cannot do without.
 *
 * @param parameters What was typed.
 * @param name The name of the parameter.
 * @returns The value.
 *
 * @throws {CliError} When it is missing or empty.
 */
export function required(parameters: Parameters, name: string): string {
  const value = parameters[name];
  // A name without value is given as a flag that is on.
  if (value === undefined || value === "" || value === "true") {
    throw new CliError("invalid-parameter", `Give ${name}=<value>.`);
  }
  return value;
}

/**
 * Read a whole number.
 *
 * @param parameters What was typed.
 * @param name The name of the parameter.
 * @param fallback The value to use without the parameter.
 * @param largest The largest value to accept.
 * @returns The number, from 1.
 *
 * @throws {CliError} When the value is not such a number.
 */
function count(
  parameters: Parameters,
  name: string,
  fallback: number,
  largest: number,
): number {
  const text = parameters[name];
  if (text === undefined) {
    return fallback;
  }
  const value = /^\d+$/u.test(text) ? Number(text) : 0;
  if (value < 1 || value > largest) {
    throw new CliError(
      "invalid-parameter",
      `Give ${name} as a whole number from 1 to ${largest}.`,
    );
  }
  return value;
}

/**
 * Read how many items a list can give.
 *
 * @param parameters What was typed.
 * @returns The largest number of items.
 *
 * @throws {CliError} When it is not a number that is accepted.
 */
export function limitOf(parameters: Parameters): number {
  return count(parameters, "limit", DEFAULT_LIMIT, LARGEST_LIMIT);
}

/**
 * Read how long to wait for the synchronization.
 *
 * @param parameters What was typed.
 * @returns The time in seconds.
 *
 * @throws {CliError} When it is not a number that is accepted.
 */
export function waitOf(parameters: Parameters): number {
  return count(parameters, "timeout", DEFAULT_WAIT, LONGEST_WAIT);
}
