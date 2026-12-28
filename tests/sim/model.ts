import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

/**
 * A line, or a file, that a user took away from a disk.
 */
export interface Removal {
  /**
   * The mark that disappeared.
   */
  token: string;

  /**
   * The name of the device.
   */
  device: string;

  /**
   * Indicates if the whole file went, and not only a line of it.
   */
  whole: boolean;

  /**
   * The mark that the same modification inserted, if any.
   */
  inserted: string | undefined;

  /**
   * Indicates if the user brought the file back from the trash.
   */
  undone: boolean;
}

/**
 * A deletion that nothing contradicted when it was made.
 */
export interface Deletion {
  /**
   * The name of the device.
   */
  device: string;

  /**
   * The path that was deleted.
   */
  path: string;

  /**
   * The file that the device tracked there.
   */
  file: string;

  /**
   * The version that the device had.
   */
  base: string;

  /**
   * The content that was deleted.
   */
  hash: string;

  /**
   * The number of quiet cycles that the device ran since.
   */
  cycles: number;

  /**
   * Indicates if something allows the file to come back.
   */
  excused: boolean;
}

/**
 * A request made from the screens of the plugin.
 */
export interface Asked {
  /**
   * The name of the device.
   */
  device: string;

  /**
   * Whether it restores a version or resolves a conflict.
   */
  kind: "restore" | "resolve";

  /**
   * The file identifier: the one to restore, or the conflict copy.
   */
  file: string;

  /**
   * The content to restore, when there is one.
   */
  hash: string | null;
}

/**
 * A file that a user gave another path.
 */
export interface Move {
  /**
   * The name of the device.
   */
  device: string;

  /**
   * The new path.
   */
  to: string;

  /**
   * The content that moved.
   */
  hash: string;
}

/**
 * Compute the fingerprint of a content.
 *
 * @param bytes The content.
 * @returns The SHA-256, lower-case hex.
 */
export function hashOf(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

/**
 * Find the marks that a content carries, repeated ones included.
 *
 * @param bytes The content.
 * @returns The marks, in the order of the content.
 */
export function tokensOf(bytes: Uint8Array): string[] {
  // A large file has its only mark at the start.
  const text = new TextDecoder().decode(
    bytes.length > 100_000 ? bytes.subarray(0, 64) : bytes,
  );
  return text.match(/tok\d+x/gu) ?? [];
}

/**
 * What the simulated users did, told without looking at the engine.
 */
export class UserModel {
  /**
   * The marks that a user wrote on a disk.
   */
  readonly inserted = new Set<string>();

  /**
   * The marks that a user took away.
   */
  readonly removals: Removal[] = [];

  /**
   * The marks whose fate says nothing, since the user found a file that was
   * only half written.
   */
  readonly loose = new Set<string>();

  /**
   * The marks of the files that a user modified when they were half written: a
   * merge cannot know that such a line is not a new one.
   */
  readonly halved = new Set<string>();

  /**
   * The contents and marks that left each disk by the hand of its user.
   */
  readonly gone = new Set<string>();

  /**
   * The contents that the engine took away from a disk.
   */
  readonly replaced = new Set<string>();

  /**
   * The deletions of tracked files.
   */
  readonly deletions: Deletion[] = [];

  /**
   * The requests made from the screens.
   */
  readonly asked: Asked[] = [];

  /**
   * The files that a user renamed.
   */
  readonly moves: Move[] = [];

  /**
   * The contents that a user put where there was no file, by device.
   *
   * One that the file of this path once had is the same as one that comes out
   * of the trash.
   */
  readonly untrashed = new Set<string>();

  /**
   * Indicates if the case of a folder may differ from one disk to another: on
   * a disk that ignores it, or once a folder was renamed behind Obsidian.
   */
  looseCase = false;

  /**
   * Indicates if a content took the place of another one with the same size and
   * the same date: behind Obsidian, or when the date came from a device whose
   * clock is ahead. Only the daily reading of every content sees it.
   */
  isDisguised = false;

  /**
   * Indicates if the clocks of the devices differ.
   */
  isSkewed = false;

  /**
   * Every content seen, by hash.
   */
  readonly contents = new Map<string, Uint8Array>();

  /**
   * The number of the next mark.
   */
  private next = 1;

  /**
   * Note that a user put a content at a path.
   *
   * The same content at the same path is the file of before, for everyone.
   *
   * @param device The name of the device.
   * @param path The path that has the content now.
   * @param hash The content.
   */
  appear(device: string, path: string, hash: string): void {
    for (const deletion of this.deletions) {
      deletion.excused ||=
        deletion.device === device &&
        deletion.path === path &&
        deletion.hash === hash;
    }
  }

  /**
   * Create a mark that no other modification has.
   *
   * @returns The new mark.
   */
  token(): string {
    return `tok${this.next++}x`;
  }

  /**
   * Remember a content.
   *
   * @param bytes The content.
   * @returns Its hash.
   */
  know(bytes: Uint8Array): string {
    const hash = hashOf(bytes);
    this.contents.set(hash, bytes);
    return hash;
  }

  /**
   * Get the marks of a known content.
   *
   * @param hash The hash of the content, or `null` for none.
   * @returns Its tokens, none for an unknown content.
   */
  marks(hash: string | null): string[] {
    const bytes = hash === null ? undefined : this.contents.get(hash);
    return bytes ? tokensOf(bytes) : [];
  }

  /**
   * Note that a content left a disk by the hand of a user.
   *
   * @param device The name of the device.
   * @param hash The content that is not there anymore.
   */
  leave(device: string, hash: string): void {
    this.gone.add(`${device} ${hash}`);
    for (const token of this.marks(hash)) {
      this.gone.add(`${device} ${token}`);
    }
  }

  /**
   * Note that a user touched a file that the engine had half written.
   *
   * @param device The name of the device.
   * @param hash The content of before, or the one that was on its way.
   * @param kept The marks that the user leaves in the file.
   */
  spoil(device: string, hash: string | null, kept: string[]): void {
    if (hash === null) {
      return;
    }
    this.leave(device, hash);
    for (const token of this.marks(hash)) {
      this.halved.add(token);
      if (!kept.includes(token)) {
        this.loose.add(token);
      }
    }
  }

  /**
   * Note that a user changed or deleted a file.
   *
   * @param device The name of the device.
   * @param before The content that the user saw, or `null` for a new file.
   * @param after The new content, or `null` for a deletion.
   * @param inserted The mark that the modification inserted, if any.
   * @returns The marks that the user took away.
   */
  change(
    device: string,
    before: string | null,
    after: string | null,
    inserted?: string,
  ): Removal[] {
    if (inserted !== undefined) {
      this.inserted.add(inserted);
    }
    if (before === null || before === after) {
      return [];
    }
    this.leave(device, before);
    const kept = new Set(this.marks(after));
    const removals = this.marks(before)
      .filter((token) => !kept.has(token))
      .map((token) => ({
        token,
        device,
        whole: after === null,
        inserted,
        undone: false,
      }));
    this.removals.push(...removals);
    return removals;
  }
}
