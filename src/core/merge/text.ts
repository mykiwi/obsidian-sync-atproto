import { extensionOf, isCompressible } from "../format/paths.js";
import { merge3, type Conflict } from "./merge3.js";

/**
 * The largest text that is merged line by line, in bytes.
 */
export const MAX_TEXT = 2 * 1024 * 1024;

/**
 * The frontmatter properties whose older value is not worth a copy.
 */
const DATE_PROPERTIES = [
  "modified",
  "updated",
  "date modified",
  "last modified",
  "mtime",
];

/**
 * Decode a file as text, when it is one.
 *
 * @param path The path, whose extension says if the file holds text.
 * @param bytes The content of the file.
 * @returns The text, or `null` for any other content.
 */
export function asText(path: string, bytes: Uint8Array): string | null {
  if (!isCompressible(path) || bytes.length > MAX_TEXT || bytes.includes(0)) {
    return null;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return null;
  }
}

/**
 * Determine if a text is valid JSON.
 *
 * @param text The candidate document.
 * @returns Whether it parses.
 */
function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Determine if a conflict only loses a modification date.
 *
 * @param lines The lines of the version that loses the conflict.
 * @param conflict The ranges that both versions changed.
 * @returns Whether every lost line is a date property of the frontmatter.
 */
function losesOnlyDates(
  lines: string[],
  conflict: Pick<Conflict, "first">,
): boolean {
  if (lines[0]?.trimEnd() !== "---") {
    return false;
  }
  const end = lines.findIndex(
    (line, index) => index > 0 && line.trimEnd() === "---",
  );
  const [from, to] = conflict.first;
  if (end < 0 || from < 1 || to > end) {
    return false;
  }
  return lines.slice(from, to).every((line) => {
    const name = /^([^\s:#][^:]*):/.exec(line)?.[1];
    return (
      name !== undefined && DATE_PROPERTIES.includes(name.trim().toLowerCase())
    );
  });
}

/**
 * Merge two texts that come from the same one.
 *
 * The same three texts give the same result on every device.
 *
 * @param path The path of the file.
 * @param base The common version.
 * @param older The version that loses the conflicts.
 * @param newer The version that wins the conflicts.
 * @param kept The version whose lines the text gets in the conflicts. The
 *   modification dates stay those of the newer one.
 * @returns The merged text, and whether the older version lost something.
 */
export function mergeText(
  path: string,
  base: string,
  older: string,
  newer: string,
  kept: "older" | "newer" = "newer",
): { text: string; conflict: boolean } {
  const lines = older.split("\n");
  const result = merge3(base, older, newer, {
    ...(extensionOf(path) === "canvas" ? { validate: isJson } : {}),
    ...(kept === "older"
      ? { takeFirst: (conflict) => !losesOnlyDates(lines, conflict) }
      : {}),
  });
  return {
    text: result.text,
    conflict: result.conflicts.some(
      (conflict) => !losesOnlyDates(lines, conflict),
    ),
  };
}
