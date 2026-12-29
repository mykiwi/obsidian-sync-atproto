import type { FileStat, ReadyBlob } from "../contracts.js";
import type { Journal } from "../history/journal.js";
import { type RunningHash, Turn } from "./pieces.js";

/**
 * How far the sending of a large file is.
 */
export interface Cursor {
  /**
   * The path on this disk.
   */
  localPath: string;

  /**
   * What the disk said of the file when it was read.
   */
  stat: Pick<FileStat, "size" | "mtime">;

  /**
   * The number of bytes that are in parts.
   */
  at: number;

  /**
   * The commit key of the last part.
   */
  after: string;

  /**
   * The hash of these bytes. It must be copied before anything is added.
   */
  hash: RunningHash;
}

/**
 * How far the large files are, from one cycle to the next.
 *
 * It only saves some reading: nothing is lost with it, since the journal holds
 * the parts that left.
 */
export class Uploads {
  /**
   * The places reached in each content, by hash: the last one, then the one
   * before it.
   */
  private readonly cursors = new Map<string, Cursor[]>();

  /**
   * The time that the large files of this cycle take, once there is one.
   */
  private current: Turn | null = null;

  /**
   * Indicates if something moved forward during this cycle.
   */
  hasMoved = false;

  /**
   * Create a new uploads instance.
   *
   * @param now The clock, in milliseconds.
   */
  constructor(private readonly now: () => number) {}

  /**
   * Give the large files a new turn, for a new cycle.
   */
  reset(): void {
    this.current = null;
    this.hasMoved = false;
  }

  /**
   * Get the turn of the large files in this cycle, which starts here when there
   * is none yet.
   *
   * @returns The turn.
   */
  begin(): Turn {
    return (this.current ??= new Turn(this.now));
  }

  /**
   * Indicates if the rest goes first now. Each cycle moves forward, even when
   * one piece takes longer than a turn.
   */
  get mustWait(): boolean {
    return this.hasMoved && this.begin().isOver;
  }

  /**
   * Note that a part is about to be in the journal, or is there already.
   *
   * @param hash The SHA-256 of the whole content.
   * @param cursor The place that it reaches.
   * @param before The place where the part starts, unless it is the first one.
   * @returns The new place.
   */
  reach(hash: string, cursor: Cursor, before: Cursor | null): Cursor {
    this.cursors.set(hash, before ? [cursor, before] : [cursor]);
    return cursor;
  }

  /**
   * Get the place reached in a content.
   *
   * @param hash The SHA-256 of the whole content.
   * @param journal The journal, which may not have the last part: nobody knows
   *   if it arrived.
   * @param usable The test that says if a pack can be read.
   * @returns The place, or `null` to start from the beginning.
   */
  find(
    hash: string,
    journal: Journal,
    usable: (packId: string) => boolean,
  ): Cursor | null {
    const cursors = this.cursors.get(hash) ?? [];
    return cursors.find(({ after }) => journal.isWhole(after, usable)) ?? null;
  }

  /**
   * Forget the place reached in a content, because the file changed.
   *
   * @param hash The SHA-256 of the whole content.
   */
  drop(hash: string): void {
    this.cursors.delete(hash);
  }

  /**
   * Forget everything, once nothing is left to send.
   */
  clear(): void {
    this.cursors.clear();
  }
}

/**
 * Measure what is uploaded of some contents, and that no commit cites yet.
 *
 * @param ready The uploaded blobs.
 * @param isWanted The test that says if a place of a content counts.
 * @returns The size in bytes. What left twice counts once.
 */
export function sizeReady(
  ready: Iterable<ReadyBlob>,
  isWanted: (hash: string, at: number) => boolean,
): number {
  const lengths = new Map<string, number>();
  for (const { spans } of ready) {
    for (const { hash, at, length } of spans) {
      if (isWanted(hash, at)) {
        lengths.set(`${hash} ${at}`, length);
      }
    }
  }
  let size = 0;
  for (const length of lengths.values()) {
    size += length;
  }
  return size;
}
