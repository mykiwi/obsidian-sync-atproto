import type { Change } from "./format/commit.js";

/**
 * The current head of a remote repository.
 */
export interface RemoteHead {
  /**
   * The revision identifier.
   */
  rev: string;

  /**
   * The LtHash state, when available.
   */
  data?: string;
}

/**
 * The read side of a remote repository.
 */
export interface RemoteStore {
  /**
   * Get the current head.
   *
   * @returns The current head.
   */
  getHead(): Promise<RemoteHead>;

  /**
   * List the operations since a revision.
   *
   * @param since The revision to start from.
   * @returns The operations, newest last.
   */
  listOps(since: string): Promise<{ key: string; cid: string }[]>;

  /**
   * Read a commit record.
   *
   * @param key The commit key to read.
   * @returns The sealed record bytes.
   */
  getCommit(key: string): Promise<Uint8Array>;

  /**
   * Read a record pack.
   *
   * @param packId The pack identifier.
   * @returns The sealed pack bytes.
   */
  getRecordPack(packId: string): Promise<Uint8Array>;

  /**
   * Read a blob pack.
   *
   * @param packId The pack identifier.
   * @returns The blob bytes.
   */
  getBlobPack(packId: string): Promise<Uint8Array>;

  /**
   * Upload a blob.
   *
   * @param bytes The blob bytes to upload.
   * @returns The blob reference.
   */
  uploadBlob(bytes: Uint8Array): Promise<string>;

  /**
   * Apply a batch of writes atomically.
   *
   * @param writes The writes to apply.
   */
  applyWrites(writes: { key: string; bytes: Uint8Array }[]): Promise<void>;
}

/**
 * The local persistent state of one vault.
 */
export interface LocalStore {
  /**
   * Load the mirror of the journal.
   *
   * @returns The commits, keyed by commit key.
   */
  loadMirror(): Promise<Map<string, Uint8Array>>;

  /**
   * Save the mirror of the journal.
   *
   * @param mirror The commits, keyed by commit key.
   */
  saveMirror(mirror: Map<string, Uint8Array>): Promise<void>;
}

/**
 * The vault files, as seen by the sync engine.
 */
export interface VaultIO {
  /**
   * List the tracked files.
   *
   * @returns The vault-relative paths.
   */
  list(): Promise<string[]>;

  /**
   * Read the raw bytes of a file.
   *
   * @param path The vault-relative path.
   * @returns The bytes.
   */
  read(path: string): Promise<Uint8Array>;

  /**
   * Write a file, expecting the given bytes or absence at the path.
   *
   * @param path The vault-relative path.
   * @param bytes The bytes to write.
   * @param expected The bytes expected at the path, or `null` for absence.
   */
  write(
    path: string,
    bytes: Uint8Array,
    expected: Uint8Array | null,
  ): Promise<void>;

  /**
   * Move a file.
   *
   * @param from The source path.
   * @param to The destination path.
   */
  move(from: string, to: string): Promise<void>;

  /**
   * Delete a file.
   *
   * @param path The vault-relative path.
   */
  remove(path: string): Promise<void>;

  /**
   * Determine if a path exists.
   *
   * @param path The vault-relative path.
   * @returns Whether the path exists.
   */
  exists(path: string): Promise<boolean>;
}

/**
 * One planned change for a file.
 */
export interface Plan {
  /**
   * The file identifier.
   */
  file: string;

  /**
   * The change to send, when any.
   */
  change?: Change;

  /**
   * The path to write on disk, when any.
   */
  writePath?: string;

  /**
   * The content to write on disk, when any.
   */
  writeBytes?: Uint8Array;

  /**
   * Whether to delete the file on disk.
   */
  delete?: boolean;
}

/**
 * A problem found during a cycle.
 */
export interface Problem {
  /**
   * The file or commit concerned.
   */
  subject: string;

  /**
   * The code identifying the problem.
   */
  code: string;

  /**
   * The human-readable detail.
   */
  detail: string;

  /**
   * When the problem first appeared.
   */
  since: number;

  /**
   * When it was last retried.
   */
  lastTry: number;
}

/**
 * The plugin settings.
 */
export interface Settings {
  /**
   * Whether automatic sync is on.
   */
  autoSync: boolean;

  /**
   * The delay after a modification, in milliseconds.
   */
  delayMs: number;

  /**
   * The excluded path patterns.
   */
  exclusions: string[];

  /**
   * The maximum file size in bytes.
   */
  maxSize: number;

  /**
   * Whether mass deletions ask for confirmation.
   */
  confirmMassDeletions: boolean;

  /**
   * The name shown for this device.
   */
  deviceName: string;
}
