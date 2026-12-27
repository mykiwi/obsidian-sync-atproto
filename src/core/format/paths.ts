import { utf8 } from "../crypto/bytes.js";

/**
 * The largest path, in bytes of UTF-8.
 */
const MAX_PATH = 1024;

/**
 * The largest name that the file systems accept.
 *
 * Linux and Android count bytes of UTF-8, Windows and Apple code units.
 */
const MAX_NAME = 255;

/**
 * The end of the name that a file has in the middle of a move.
 *
 * Two files that exchange their names need it, and so does a change of case on
 * the disks that refuse it in one step.
 */
export const MOVE_SUFFIX = ".sync-move";

/**
 * The largest name given to a copy, in bytes of UTF-8.
 *
 * It leaves some room below the limit of the file systems, since some tools add
 * their own suffix.
 */
const MAX_COPY_NAME = 200;

/**
 * The largest device name kept in the name of a copy, in bytes of UTF-8.
 */
const MAX_COPY_DEVICE = 48;

/**
 * The largest extension kept apart from the name of a copy, dot included.
 */
const MAX_COPY_EXTENSION = 64;

/**
 * The last time that a date with a four-digit year can show.
 */
const MAX_DATE = Date.UTC(9999, 11, 31, 23, 59);

/**
 * The extensions of the text formats, which are worth compressing.
 */
const TEXT_EXTENSIONS = new Set([
  "md",
  "markdown",
  "txt",
  "canvas",
  "base",
  "json",
  "csv",
  "tsv",
  "yaml",
  "yml",
  "css",
  "tex",
  "org",
]);

/**
 * The characters without any shape, which some disks skip in a name.
 */
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu;

/**
 * The characters that Obsidian or the system refuses in a name.
 *
 * Obsidian itself refuses the colon everywhere.
 */
const FORBIDDEN = {
  windows: /[:*?"<>|]/u,
  android: /[:*?"<>]/u,
  apple: /:/u,
  linux: /:/u,
};

/**
 * The device names that Windows reserves, with or without an extension.
 *
 * It takes the superscripts 1 to 3 for digits.
 */
const WINDOWS_RESERVED =
  /^(?:con|prn|aux|nul|(?:com|lpt)[1-9\u00b9\u00b2\u00b3])(?:\.|$)/iu;

/**
 * The suffix of a conflict copy, before the extension.
 *
 * It ends with the 4 characters of an identifier, so that what a person writes
 * after it is not taken for a part of it.
 */
const CONFLICT_SUFFIX =
  /(?: \(conflict \d{4}-\d{2}-\d{2} \d{4} (?:(?:(?! \(conflict \d{4}-).)* )?[0-9a-f]{4}\))+(?=(?:\.[^.]*)?$)/u;

/**
 * The suffix of a restored file, before the extension.
 */
const RESTORED_SUFFIX =
  /(?: \(restored \d{4}-\d{2}-\d{2} \d{4}\))+(?=(?:\.[^.]*)?$)/u;

/**
 * Explain why no device may send or apply a path.
 *
 * The authors and the readers of commits share these rules, so a commit that
 * one device writes is never refused by another one.
 *
 * @param path The path to check, relative to the vault.
 * @returns The reason, or `null` when the path is well formed.
 */
export function pathProblem(path: string): string | null {
  if (path === "") {
    return "The path is empty.";
  }
  if (path.startsWith("/")) {
    return "The path is absolute.";
  }
  if (path.includes("\\")) {
    return "The path has a backslash.";
  }
  if (/\p{Cc}/u.test(path)) {
    return "The path has a control character.";
  }
  // Half of a surrogate pair has no UTF-8 form: no other disk can hold it.
  if (/\p{Cs}/u.test(path)) {
    return "The path is not valid Unicode.";
  }
  if (utf8(path).length > MAX_PATH) {
    return `The path is longer than ${MAX_PATH} bytes.`;
  }
  if (path !== path.normalize("NFC")) {
    return "The path is not in the NFC form.";
  }
  // Obsidian replaces these two spaces, and would open another path.
  if (/[\u00a0\u202f]/u.test(path)) {
    return "The path has a non-breaking space.";
  }
  for (const segment of path.split("/")) {
    if (segment === "") {
      return "The path has an empty segment.";
    }
    if (segment === "." || segment === "..") {
      return "The path has a relative segment.";
    }
  }
  return null;
}

/**
 * Determine if a path is one that is never synchronized.
 *
 * @param path The path to test.
 * @param configDir The configuration folder of the vault.
 * @returns Whether a segment is hidden, or the path is the configuration
 * folder or something in it, whatever the case.
 */
export function isHidden(path: string, configDir: string): boolean {
  // Some disks of macOS ignore these characters, and would open `.obsidian`.
  const visible = path.replace(INVISIBLE, "");
  if (visible.split("/").some((segment) => segment.startsWith("."))) {
    return true;
  }
  const folder = trimSlashes(configDir).toLowerCase();
  if (folder === "") {
    return false;
  }
  // Windows also opens a folder by a short name, such as `OBSIDI~1`, or with
  // four digits of a hash when several names start the same way.
  const letters = folder.replace(/[. ]/g, "");
  const [, start = ""] =
    /^([^/~]+)~\d+(?:[./]|$)/.exec(visible.toLowerCase()) ?? [];
  if (
    start !== "" &&
    (start === letters.slice(0, 6) ||
      (start.startsWith(letters.slice(0, 2)) &&
        /^[0-9a-f]{4}$/.test(start.slice(2))))
  ) {
    return true;
  }
  return `${visible}/`.toLowerCase().startsWith(`${folder}/`);
}

/**
 * Explain why a path is impossible on a system.
 *
 * @param path The path to check, already well formed.
 * @param system The system that would hold the file.
 * @returns The reason, or `null` when the path is possible.
 */
export function nameProblem(
  path: string,
  system: "windows" | "apple" | "android" | "linux",
): string | null {
  const [character] = FORBIDDEN[system].exec(path) ?? [];
  if (character !== undefined) {
    return `A name cannot have the character ${character} on this device.`;
  }
  const countsBytes = system === "linux" || system === "android";
  for (const segment of path.split("/")) {
    const length = countsBytes ? utf8(segment).length : segment.length;
    if (length > MAX_NAME) {
      return "The name is too long for this device.";
    }
    if (system !== "windows") {
      continue;
    }
    if (/[. ]$/u.test(segment)) {
      return "A name cannot end with a dot or a space on Windows.";
    }
    if (WINDOWS_RESERVED.test(segment)) {
      return `Windows reserves the name ${segment}.`;
    }
  }
  return null;
}

/**
 * Get the extension of a path.
 *
 * @param path The path of a file.
 * @returns The extension in lower case, without its dot, or an empty string.
 */
export function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name.slice(extensionStart(name) + 1).toLowerCase();
}

/**
 * Determine if a file is text, which is worth compressing.
 *
 * @param path The path of the file.
 * @returns Whether its extension is one of a text format.
 */
export function isCompressible(path: string): boolean {
  return TEXT_EXTENSIONS.has(extensionOf(path));
}

/**
 * Determine if the user excluded a path.
 *
 * Capital letters make no difference: a camera writes `.MP4` where the user
 * types `.mp4`, and what leaves by mistake is never erased from the server.
 *
 * @param path The path to test.
 * @param patterns The patterns, from the root of the vault. A pattern excludes
 * the file or folder that it names, and what the folder contains. `*` stands
 * for any characters but a slash, `**` for any characters.
 * @returns Whether a pattern excludes the path.
 */
export function isExcluded(path: string, patterns: string[]): boolean {
  const target = withoutCase(path);
  return patterns.some((pattern) => {
    const cleaned = withoutCase(trimSlashes(pattern.trim()));
    return cleaned !== "" && matchesStart(cleaned, target);
  });
}

/**
 * Get the path of a conflict copy.
 *
 * Every device gets the same path from the same version, whatever its disk
 * holds.
 *
 * @param path The path of the losing version.
 * @param at The time of the losing version, in milliseconds.
 * @param device The name of the device that wrote it.
 * @param copyId The file identifier of the copy.
 * @returns The path, next to the original.
 */
export function conflictPath(
  path: string,
  at: number,
  device: string,
  copyId: string,
): string {
  const label = ["conflict", utcMinute(at), deviceLabel(device)]
    .filter((part) => part !== "")
    .join(" ");
  return withSuffix(path, CONFLICT_SUFFIX, ` (${label} ${copyId.slice(0, 4)})`);
}

/**
 * Get the path of a restored file whose own path is taken.
 *
 * @param path The path that the file had.
 * @param at The time to show, in milliseconds.
 * @returns The path, next to the original one.
 */
export function restoredPath(path: string, at: number): string {
  return withSuffix(path, RESTORED_SUFFIX, ` (restored ${utcMinute(at)})`);
}

/**
 * Put a suffix between the title and the extension of a file.
 *
 * @param path The path of the file.
 * @param previous The suffix to replace, when the name already has one.
 * @param suffix The new suffix.
 * @returns The new path, always well formed when the given one is.
 */
function withSuffix(path: string, previous: RegExp, suffix: string): string {
  let slash = path.lastIndexOf("/");
  // The suffix goes first: a dot in the device name is not an extension.
  let name = path.slice(slash + 1);
  const bare = name.replace(previous, "");
  // A name made of a suffix alone keeps it: ".md" would be a hidden file.
  if (!bare.startsWith(".")) {
    name = bare;
  }
  let dot = extensionStart(name);
  if (utf8(name.slice(dot)).length > MAX_COPY_EXTENSION) {
    dot = name.length;
  }
  const extension = name.slice(dot);
  const room = MAX_COPY_NAME - utf8(suffix + extension).length;
  const copy = truncate(name.slice(0, dot), room) + suffix + extension;
  // The copy of a very deep file goes to a parent folder, where its path fits.
  while (utf8(path.slice(0, slash + 1) + copy).length > MAX_PATH) {
    slash = path.lastIndexOf("/", slash - 1);
  }
  return path.slice(0, slash + 1) + copy;
}

/**
 * Find where the extension of a name starts.
 *
 * @returns The position of the dot, or the length of the name without one.
 */
function extensionStart(name: string): number {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? dot : name.length;
}

/**
 * Cut a text to a number of bytes, between two characters.
 */
function truncate(text: string, bytes: number): string {
  let kept = "";
  let size = 0;
  for (const character of text) {
    size += utf8(character).length;
    if (size > bytes) {
      break;
    }
    kept += character;
  }
  return kept;
}

/**
 * Get the part of a device name that every system accepts in a file name.
 */
function deviceLabel(device: string): string {
  const safe = device
    .normalize("NFC")
    .replace(/[\\/:*?"<>|\s\p{Cc}\p{Cs}]+/gu, " ")
    .trim();
  return truncate(safe, MAX_COPY_DEVICE).trim();
}

/**
 * Format a time as `2026-12-27 1432`, in UTC.
 */
function utcMinute(at: number): string {
  // The date of a local file may be anything, and the name must be possible.
  const time = Number.isFinite(at) ? Math.min(Math.max(at, 0), MAX_DATE) : 0;
  const iso = new Date(time).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 13)}${iso.slice(14, 16)}`;
}

/**
 * Write a text in the form that all its spellings in capitals share.
 *
 * The small sigma depends on what follows it, which is not the same in a
 * pattern and in a path.
 */
function withoutCase(text: string): string {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/\u03c2/gu, "\u03c3");
}

/**
 * Remove the slashes around a path.
 */
function trimSlashes(path: string): string {
  return path.replace(/^\/+|\/+$/gu, "");
}

/**
 * Determine if a pattern matches a path, or one of the folders that hold it.
 *
 * This follows every possible match at once. A regular expression would try
 * them one after the other, and take seconds for a few stars.
 *
 * @param pattern The pattern, without slashes around.
 * @param path The path to test.
 * @returns Whether the pattern matches up to a slash or to the end.
 */
function matchesStart(pattern: string, path: string): boolean {
  let ends = [0];
  for (const token of pattern.match(/\*{2,}\/|\*{2,}|[^]/gu) ?? []) {
    if (!token.startsWith("*")) {
      ends = ends
        .filter((at) => path.startsWith(token, at))
        .map((at) => at + token.length);
      continue;
    }
    const starts = new Set(ends);
    const [first = Infinity] = ends;
    ends = [];
    let isOpen = false;
    for (let at = first; at <= path.length; at++) {
      const afterSlash = path[at - 1] === "/";
      isOpen = starts.has(at) || (isOpen && !(token === "*" && afterSlash));
      // `**/` stands for whole folders, or for no folder at all.
      if (isOpen && (!token.endsWith("/") || afterSlash || starts.has(at))) {
        ends.push(at);
      }
    }
  }
  return ends.some((at) => at === path.length || path[at] === "/");
}
