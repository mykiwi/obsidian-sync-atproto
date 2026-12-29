import type { Settings } from "../contracts.js";

/**
 * The size of a mebibyte.
 */
const MIB = 1024 * 1024;

/**
 * The largest file that the settings can allow, in bytes.
 *
 * One commit has to name every pack of two versions of the file, when it settles
 * their conflict. It has room for about 2,400 packs, of 2 MiB each.
 */
export const LARGEST_FILE = 1800 * MIB;

/**
 * The longest delay after a modification.
 */
const LONGEST_DELAY = 60 * 60 * 1000;

/**
 * Get the settings of a new installation.
 *
 * @param mobile Whether this is a phone or a tablet.
 * @returns The values that the user can change afterwards.
 */
export function defaultSettings(mobile: boolean): Settings {
  return {
    autoSync: true,
    delayMs: 10_000,
    exclusions: [],
    maxSize: mobile ? 20 * MIB : LARGEST_FILE,
    confirmMassDeletions: true,
  };
}

/**
 * Get the fields of stored settings, with those that this version ignores.
 *
 * A newer version may have written them: they have to be saved again as is.
 *
 * @param value What the file holds.
 * @returns A copy of the fields, empty when the file holds something else.
 */
export function storedFields(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? { ...value }
    : {};
}

/**
 * Read settings that anyone may have edited, or that a newer version wrote.
 *
 * @param value What the file holds.
 * @param mobile Whether this is a phone or a tablet.
 * @param defaults What replaces each value that makes no sense.
 * @returns The settings, all of them usable.
 */
export function readSettings(
  value: unknown,
  mobile: boolean,
  defaults = defaultSettings(mobile),
): Settings {
  const given = (
    typeof value === "object" && value !== null ? value : {}
  ) as Partial<Record<keyof Settings, unknown>>;
  const flag = (name: "autoSync" | "confirmMassDeletions"): boolean => {
    const found = given[name];
    return typeof found === "boolean" ? found : defaults[name];
  };
  const number = (
    name: "delayMs" | "maxSize",
    least: number,
    most: number,
  ): number => {
    const found = given[name];
    return typeof found === "number" && found >= least && found <= most
      ? Math.floor(found)
      : defaults[name];
  };
  const { exclusions } = given;
  return {
    autoSync: flag("autoSync"),
    delayMs: number("delayMs", 1_000, LONGEST_DELAY),
    exclusions: Array.isArray(exclusions)
      ? exclusions
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) => item !== "")
      : defaults.exclusions,
    maxSize: number("maxSize", 1, LARGEST_FILE),
    confirmMassDeletions: flag("confirmMassDeletions"),
  };
}
