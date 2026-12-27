/**
 * The result of validating a vault-relative path.
 */
export interface PathVerdict {
  /**
   * Whether the path may be sent or applied.
   */
  ok: boolean;

  /**
   * The reason when the path is refused.
   */
  reason?: string;
}

/**
 * Validate a vault-relative path before sending or applying it.
 *
 * @param path The path to validate.
 * @param configDir The Obsidian config directory name.
 * @returns The verdict.
 */
export function validatePath(path: string, configDir: string): PathVerdict {
  if (path.length === 0) {
    return { ok: false, reason: "empty" };
  }
  if (path.startsWith("/") || path.includes("\\")) {
    return { ok: false, reason: "absolute or backslash" };
  }
  if (new TextEncoder().encode(path).length > 1024) {
    return { ok: false, reason: "too long" };
  }
  if (path !== path.normalize("NFC")) {
    return { ok: false, reason: "not NFC" };
  }
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      return { ok: false, reason: "bad segment" };
    }
    if ([...segment].some((char) => char.charCodeAt(0) < 32)) {
      return { ok: false, reason: "control character" };
    }
    if (segment.startsWith(".")) {
      return { ok: false, reason: "hidden segment" };
    }
  }
  if (segments[0]?.toLowerCase() === configDir.toLowerCase()) {
    return { ok: false, reason: "config directory" };
  }
  return { ok: true };
}

/**
 * Determine if a path is hidden.
 *
 * @param path The path to test.
 * @returns Whether any segment starts with a dot.
 */
export function isHiddenPath(path: string): boolean {
  return path.split("/").some((segment) => segment.startsWith("."));
}

/**
 * The extension of a path, lower-case.
 *
 * @param path The path to test.
 * @returns The extension without the dot, or `""`.
 */
export function extensionOf(path: string): string {
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) {
    return "";
  }
  return name.slice(dot + 1).toLowerCase();
}

/**
 * Determine if a file is compressible text.
 *
 * @param path The path of the file.
 * @returns Whether the extension is on the compressible list.
 */
export function isCompressible(path: string): boolean {
  return [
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
  ].includes(extensionOf(path));
}
