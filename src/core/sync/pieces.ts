import { sha256 } from "@noble/hashes/sha2.js";
import type { OpenFile } from "../contracts.js";
import { hex } from "../crypto/bytes.js";
import { contentHash } from "../format/commit.js";
import { PACK_TARGET } from "../format/pack.js";
import type { SyncContext } from "./context.js";

/**
 * The largest file that is held as a whole in memory.
 */
export const WHOLE_LIMIT = 8 * 1024 * 1024;

/**
 * The content that a pack leaves unused, for its envelope and header.
 */
export const PACK_MARGIN = 50;

/**
 * The size of the parts that a large file is cut in: 32 full packs.
 *
 * The devices find the parts of each other because they cut at the same places.
 */
export const PART_SIZE = 32 * (PACK_TARGET - PACK_MARGIN);

/**
 * The fingerprint of a content, and its size.
 */
export interface Fingerprint {
  /**
   * The SHA-256, hex.
   */
  hash: string;

  /**
   * The size in bytes.
   */
  size: number;
}

/**
 * The computation of a SHA-256, piece by piece.
 */
export class RunningHash {
  /**
   * The number of bytes that were given.
   */
  size = 0;

  /**
   * The state of the computation.
   */
  private state = sha256.create();

  /**
   * Add the next piece of the content.
   *
   * @param bytes The bytes that follow the ones of before.
   */
  add(bytes: Uint8Array): void {
    this.state.update(bytes);
    this.size += bytes.length;
  }

  /**
   * Copy the computation, to go on from here twice.
   *
   * @returns The computation, which nothing added to this one changes.
   */
  clone(): RunningHash {
    const copy = new RunningHash();
    copy.state = this.state.clone();
    copy.size = this.size;
    return copy;
  }

  /**
   * Get the hash of the whole content. Nothing can be added afterwards.
   *
   * @returns The SHA-256, hex.
   */
  end(): string {
    return hex(this.state.digest());
  }
}

/**
 * The time that a large transfer lasts before the rest gets its turn, in
 * milliseconds.
 */
const TURN = 60_000;

/**
 * The turn of the large files in a cycle.
 *
 * A transfer may last an hour, and the notes must not wait for its end. It stops
 * after a while, and the next cycle goes on with it, after everything else.
 */
export class Turn {
  /**
   * The time when the turn started.
   */
  private readonly start: number;

  /**
   * The time spent on what an earlier turn already transferred.
   */
  private recalled = 0;

  /**
   * Create a new turn instance.
   *
   * @param now The clock, in milliseconds.
   */
  constructor(private readonly now: () => number) {
    this.start = now();
  }

  /**
   * Look again at what an earlier turn transferred.
   *
   * @template T What the work gives.
   *
   * @param work The work to do.
   * @returns What the work gives.
   */
  async recall<T>(work: () => Promise<T>): Promise<T> {
    const before = this.now();
    try {
      return await work();
    } finally {
      this.recalled += this.now() - before;
    }
  }

  /**
   * Indicates if the rest has waited enough.
   *
   * Going on costs the time to look at the beginning again: a turn transfers
   * for three times longer than that at least.
   */
  get isOver(): boolean {
    const moved = this.now() - this.start - this.recalled;
    return moved >= Math.max(TURN, 3 * this.recalled);
  }
}

/**
 * Read the beginning of a file, piece by piece.
 *
 * @param file The open file.
 * @param wholeLimit The largest file that is held as a whole in memory.
 * @param visit What to do with each piece, given where it starts.
 * @param end Where to stop, in bytes.
 *
 * @throws {Error} When the file cannot be read up to there.
 */
export async function eachPiece(
  file: OpenFile,
  wholeLimit: number,
  visit: (bytes: Uint8Array, at: number) => Promise<void> | void,
  end = file.size,
): Promise<void> {
  const step = Math.min(PACK_TARGET, wholeLimit);
  for (let at = 0; at < end; at += step) {
    await visit(await file.read(at, Math.min(step, end - at)), at);
  }
}

/**
 * Compute the hash of a file, which is not held as a whole when it is large.
 *
 * @param context The context of the cycle.
 * @param path The path on this disk.
 * @param size The size that the disk gives.
 * @param onPiece What to do between two pieces of a large file.
 * @returns The hash and the size that was read, or `null` when there is no such
 *   file.
 *
 * @throws {Error} When the disk refuses to read it.
 */
export async function hashFile(
  context: SyncContext,
  path: string,
  size: number,
  onPiece?: () => void,
): Promise<Fingerprint | null> {
  const { vault, wholeLimit } = context;
  if (size <= wholeLimit) {
    const bytes = await vault.read(path);
    return bytes && { hash: await contentHash(bytes), size: bytes.length };
  }
  const file = await vault.open(path);
  if (!file) {
    return null;
  }
  try {
    const hash = new RunningHash();
    await eachPiece(file, wholeLimit, (bytes) => {
      onPiece?.();
      hash.add(bytes);
    });
    return { hash: hash.end(), size: hash.size };
  } finally {
    await file.close();
  }
}

/**
 * Look at what a path holds.
 *
 * @param context The context of the cycle.
 * @param path The path on this disk.
 * @returns The hash and the size, or `null` when there is no such file.
 *
 * @throws {Error} When the disk refuses to read it.
 */
export async function fingerprint(
  context: SyncContext,
  path: string,
): Promise<Fingerprint | null> {
  const stat = await context.vault.stat(path);
  return stat && hashFile(context, path, stat.size);
}
