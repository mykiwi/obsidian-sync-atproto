import { hex } from "../crypto/bytes.js";
import { sha256 } from "../crypto/envelope.js";

/**
 * An intent to write a file.
 */
export interface WriteIntent {
  /**
   * The path to write.
   */
  path: string;

  /**
   * The expected hash after writing.
   */
  hash: string;

  /**
   * The base hash seen before writing.
   */
  baseHash: string;

  /**
   * Whether the intent is settled.
   */
  settled: boolean;
}

/**
 * The intents of one cycle.
 */
export class Intents {
  /**
   * The intents, keyed by path.
   */
  items = new Map<string, WriteIntent>();

  /**
   * Mark a path before writing it.
   *
   * @param path The path to write.
   * @param hash The expected hash.
   * @param baseHash The base hash seen before writing.
   */
  mark(path: string, hash: string, baseHash: string): void {
    this.items.set(path, { path, hash, baseHash, settled: false });
  }

  /**
   * Check a path after writing it.
   *
   * @param path The path written.
   * @param bytes The bytes read back.
   * @returns Whether the hash matches.
   */
  async check(path: string, bytes: Uint8Array): Promise<boolean> {
    const intent = this.items.get(path);
    if (!intent) {
      return true;
    }
    const matches = hex(await sha256(bytes)) === intent.hash;
    intent.settled = matches;
    return matches;
  }

  /**
   * Whether an intent is still open for the path.
   *
   * @param path The path whose intent is tested.
   * @returns Whether the intent is open.
   */
  open(path: string): boolean {
    return this.items.get(path)?.settled === false;
  }
}

/**
 * A frozen file, with its reason.
 */
export interface Frozen {
  /**
   * The file identifier.
   */
  file: string;

  /**
   * The reason the file is frozen.
   */
  reason: string;
}

/**
 * Detect frozen files: a parent missing from the mirror.
 *
 * @param parents The parents of the versions.
 * @param mirrorKeys The commits in the mirror.
 * @returns The frozen files found.
 */
export function frozenFiles(
  parents: { file: string; parents: string[] }[],
  mirrorKeys: Set<string>,
): Frozen[] {
  const out: Frozen[] = [];
  for (const item of parents) {
    if (item.parents.some((parent) => !mirrorKeys.has(parent))) {
      out.push({ file: item.file, reason: "missing-parent" });
    }
  }
  return out;
}
