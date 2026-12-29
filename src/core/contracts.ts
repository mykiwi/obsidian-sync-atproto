import type { ReadBody } from "./format/commit.js";
import type { KeyringRecord } from "./format/keyring.js";

/**
 * The three record collections of a vault, without their namespace.
 */
export type Collection = "commit" | "pack" | "keyring";

// --- Remote -----------------------------------------------------------------

/**
 * The current head of the remote repository.
 */
export interface RemoteHead {
  /**
   * The revision, a sortable string that grows with each write.
   */
  rev: string;

  /**
   * The digest of the record set, lower-case hex.
   */
  data: string;
}

/**
 * The reference of an uploaded blob, in a form that can be stored as is.
 */
export interface StoredBlob {
  /**
   * The content identifier, as a string.
   */
  cid: string;

  /**
   * The media type that the server recorded.
   */
  mimeType: string;

  /**
   * The length in bytes.
   */
  size: number;
}

/**
 * A commit record as the server returns it, still sealed.
 */
export interface RemoteCommit {
  /**
   * The record key.
   */
  key: string;

  /**
   * The content identifier of the record.
   */
  cid: string;

  /**
   * The sealed envelope of the commit body.
   */
  body: Uint8Array;

  /**
   * The blobs that the commit depends on.
   */
  blobs: StoredBlob[];
}

/**
 * One entry of the remote operation log.
 */
export interface RemoteOp {
  /**
   * The collection that was written.
   */
  collection: Collection;

  /**
   * The record key.
   */
  key: string;

  /**
   * The identifier of the new record, or `null` for a deletion.
   */
  cid: string | null;

  /**
   * The identifier of the record it replaced, or `null` for a creation.
   */
  prev: string | null;
}

/**
 * One page of the remote operation log.
 */
export interface OpsPage {
  /**
   * The operations, oldest first.
   */
  ops: RemoteOp[];

  /**
   * The position of the next page, or `null` on the last one.
   */
  cursor: string | null;

  /**
   * The head that the server returned with this page.
   */
  head: RemoteHead;
}

/**
 * One page of a listing.
 *
 * @template T The listed items.
 */
export interface Page<T> {
  /**
   * The listed items.
   */
  items: T[];

  /**
   * The position of the next page, or `null` on the last one.
   */
  cursor: string | null;
}

/**
 * The key and content identifier of a remote record.
 */
export interface RecordId {
  /**
   * The key that names the record in its collection.
   */
  key: string;

  /**
   * The content identifier.
   */
  cid: string;
}

/**
 * One creation in an atomic batch.
 */
export type RemoteWrite =
  | { collection: "pack"; key: string; data: Uint8Array }
  | {
      collection: "commit";
      key: string;
      body: Uint8Array;
      blobs: StoredBlob[];
    };

/**
 * The keyring record with the identifier it has on the server.
 */
export interface RemoteKeyring {
  /**
   * The content identifier.
   */
  cid: string;

  /**
   * The record, not verified.
   */
  record: KeyringRecord;
}

/**
 * The journal of a vault on its server.
 *
 * Every method rejects with a `RemoteError`, and with nothing else. An absent
 * record or blob is a `null`, never an error, and an error is never a `null`.
 */
export interface RemoteStore {
  /**
   * Get the current head.
   *
   * @returns The head, or `null` when nothing was ever written.
   */
  getHead(): Promise<RemoteHead | null>;

  /**
   * List the operations that follow a revision, without values.
   *
   * @param since The revision to start after, or `null` for the whole log.
   * @param cursor The position given by the previous page.
   * @returns The page of operations.
   */
  listOps(since: string | null, cursor?: string): Promise<OpsPage>;

  /**
   * List the keys of a collection, without values.
   *
   * @param collection The collection to list.
   * @param cursor The position given by the previous page.
   * @returns The page of keys.
   */
  listKeys(collection: Collection, cursor?: string): Promise<Page<RecordId>>;

  /**
   * List the commits with their values, 20 by page.
   *
   * @param cursor The position given by the previous page.
   * @returns The page of commits.
   */
  listCommits(cursor?: string): Promise<Page<RemoteCommit>>;

  /**
   * Read a commit.
   *
   * @param key The commit to look for.
   * @returns The commit, or `null` when the server says it does not exist.
   */
  getCommit(key: string): Promise<RemoteCommit | null>;

  /**
   * Read a pack stored as a record.
   *
   * @param packId The pack identifier.
   * @returns The sealed envelope, or `null` when it does not exist.
   */
  getPack(packId: string): Promise<Uint8Array | null>;

  /**
   * Read a blob.
   *
   * @param blob The reference found in a commit.
   * @returns The blob bytes, or `null` when it does not exist.
   */
  getBlob(blob: StoredBlob): Promise<Uint8Array | null>;

  /**
   * List the identifiers of the blobs that the records reference.
   *
   * @param cursor The position given by the previous page.
   * @returns The page of content identifiers.
   */
  listBlobs(cursor?: string): Promise<Page<string>>;

  /**
   * Upload a blob.
   *
   * @param bytes The blob content.
   * @returns The reference to cite in a commit.
   */
  uploadBlob(bytes: Uint8Array): Promise<StoredBlob>;

  /**
   * Create records in one atomic batch.
   *
   * @param writes The records to create.
   * @returns The content identifiers, in the order of the writes.
   */
  applyWrites(writes: RemoteWrite[]): Promise<string[]>;

  /**
   * Read the keyring.
   *
   * @returns The keyring, or `null` when the server says it does not exist.
   */
  getKeyring(): Promise<RemoteKeyring | null>;

  /**
   * Create the keyring, and nothing else than a creation.
   *
   * @param record The keyring to store.
   * @param leaving The generation left behind, whose marker is also created.
   */
  createKeyring(record: KeyringRecord, leaving?: number): Promise<void>;

  /**
   * Replace the keyring, unless another device left the same generation.
   *
   * @param record The keyring to store.
   * @param leaving The generation left behind, whose marker is created.
   */
  replaceKeyring(record: KeyringRecord, leaving: number): Promise<void>;

  /**
   * Get the largest blob that the server accepts.
   *
   * @returns The size in bytes.
   */
  getBlobLimit(): Promise<number>;
}

// --- Vault ------------------------------------------------------------------

/**
 * The size and date of a file.
 */
export interface FileStat {
  /**
   * The size in bytes.
   */
  size: number;

  /**
   * The modification time in milliseconds.
   */
  mtime: number;
}

/**
 * A file that Obsidian indexes.
 */
export interface VaultFile extends FileStat {
  /**
   * The path in the vault, exactly as the disk has it.
   */
  path: string;
}

/**
 * The result of an operation on a file that declares what it expects.
 */
export type DiskResult =
  | { done: true; stat: FileStat | null }
  | {
      done: false;

      /**
       * The reason: another content is there, nothing is there, or the
       * operation itself failed.
       */
      reason: "changed" | "absent" | "failed";

      detail?: string;
    };

/**
 * A file that is read piece by piece.
 */
export interface OpenFile {
  /**
   * The size in bytes, when the file was opened.
   */
  readonly size: number;

  /**
   * Read a piece. The pieces are asked in the order of the file, except the few
   * ones that are asked again.
   *
   * @param at Where the piece starts.
   * @param length The number of bytes to read.
   * @returns Exactly these bytes. It rejects when it cannot give them all.
   */
  read(at: number, length: number): Promise<Uint8Array>;

  /**
   * Release what the reading needed.
   */
  close(): Promise<void>;
}

/**
 * The large files that are being received, out of sight of the user.
 *
 * They stay after a crash, so that a reception goes on where it stopped.
 */
export interface PartialFiles {
  /**
   * List the names of the files.
   *
   * @returns The names, in no particular order.
   */
  list(): Promise<string[]>;

  /**
   * Open a file.
   *
   * @param name The name of the file.
   * @returns The file, or `null` when there is none.
   */
  open(name: string): Promise<OpenFile | null>;

  /**
   * Add bytes at the end of a file, which is created when needed.
   *
   * @param name The name of the file.
   * @param bytes The bytes to add.
   */
  append(name: string, bytes: Uint8Array): Promise<void>;

  /**
   * Delete a file, if it exists.
   *
   * @param name The name of the file.
   */
  remove(name: string): Promise<void>;
}

/**
 * The files of the local vault.
 *
 * An expectation is the SHA-256 of a content in hex, or `null` for an absence.
 * An operation whose expectation is not met changes nothing.
 */
export interface VaultIO {
  /**
   * List every file that Obsidian indexes.
   *
   * @returns The files, in no particular order.
   */
  list(): Promise<VaultFile[]>;

  /**
   * Get the size and date of a file.
   *
   * @param path The file to look at.
   * @returns The size and date, or `null` when there is no such file.
   */
  stat(path: string): Promise<FileStat | null>;

  /**
   * Read the raw bytes of a file.
   *
   * @param path The file to read.
   * @returns The bytes, or `null` when there is no such file.
   */
  read(path: string): Promise<Uint8Array | null>;

  /**
   * Open a file, to read it without holding it as a whole.
   *
   * @param path The file to read.
   * @returns The file, or `null` when there is no such file.
   */
  open(path: string): Promise<OpenFile | null>;

  /**
   * The large files that are being received.
   */
  readonly partials: PartialFiles;

  /**
   * Determine if the disk itself has something at a path.
   *
   * @param path The place to look at.
   * @returns Whether a file or folder exists there.
   */
  exists(path: string): Promise<boolean>;

  /**
   * Determine if a cloud service holds a file that is not on this device.
   *
   * @param path The file that may be elsewhere.
   * @returns Whether a placeholder stands for the file.
   */
  isPlaceholder(path: string): Promise<boolean>;

  /**
   * Create or replace a file, then read it back.
   *
   * @param path The file to write.
   * @param bytes The new content.
   * @param expected The content expected there, or `null` for an absence.
   * @param mtime The modification time to give, when known.
   * @returns The result, `done` only when the new content was read back.
   */
  write(
    path: string,
    bytes: Uint8Array,
    expected: string | null,
    mtime?: number,
  ): Promise<DiskResult>;

  /**
   * Create or replace a file with a received one, then read it back.
   *
   * The received file is gone once this is done, and stays otherwise.
   *
   * @param name The name of the received file.
   * @param hash The SHA-256 of its content.
   * @param path The file to write.
   * @param expected The content expected there, or `null` for an absence.
   * @param mtime The modification time to give, when known.
   * @param onStart What to do once everything was checked, before the disk
   *   changes.
   * @returns The result, `done` only when the disk has the new content.
   */
  adopt(
    name: string,
    hash: string,
    path: string,
    expected: string | null,
    mtime?: number,
    onStart?: () => Promise<void>,
  ): Promise<DiskResult>;

  /**
   * Move a file to a free path.
   *
   * @param from The current path.
   * @param to The new path.
   * @param expected The content expected at the current path.
   * @returns The result, `changed` also when the new path is taken.
   */
  move(from: string, to: string, expected: string): Promise<DiskResult>;

  /**
   * Move a file to the trash.
   *
   * @param path The file to delete.
   * @param expected The content expected there.
   * @returns The result, `done` only when the path is free afterwards.
   */
  remove(path: string, expected: string): Promise<DiskResult>;

  /**
   * Get the path that this disk would use, given the case of its folders.
   *
   * @param path The path of a version.
   * @returns The same path, with the case of the existing parent folders.
   */
  localPath(path: string): Promise<string>;

  /**
   * Find a file whose path differs only by case.
   *
   * @param path The path to compare, exactly as the disk would have it.
   * @returns The existing path, or `null` when there is none, or when this
   *   file system tells the two paths apart.
   */
  caseClash(path: string): Promise<string | null>;

  /**
   * Explain why a file name is impossible on this system.
   *
   * @param path The path of a version.
   * @returns The reason, or `null` when the name is possible.
   */
  nameProblem(path: string): string | null;
}

// --- Local state ------------------------------------------------------------

/**
 * A commit in the local mirror, opened and validated.
 */
export interface MirrorCommit {
  /**
   * The key that names the commit.
   */
  key: string;

  /**
   * The content identifier of its record.
   */
  cid: string;

  /**
   * The validated body.
   */
  body: ReadBody;

  /**
   * The blobs that the commit depends on.
   */
  blobs: StoredBlob[];
}

/**
 * What this device knows of a file on its disk.
 */
export interface IndexEntry {
  /**
   * The file identifier.
   */
  file: string;

  /**
   * The path of the version that the disk reflects.
   */
  path: string;

  /**
   * The path on this disk, which may differ by the case of a folder.
   */
  localPath: string;

  /**
   * The commit of the version that the disk reflects, or `null` for a copy
   * that still has to move to its path.
   */
  base: string | null;

  /**
   * The SHA-256 of the content, hex.
   */
  hash: string;

  /**
   * The size noted just before the content was read.
   */
  size: number;

  /**
   * The date noted just before the content was read, or `-1` to read again.
   */
  mtime: number;

  /**
   * Indicates if the file was frozen during the last cycle.
   */
  frozen?: true;

  /**
   * Indicates if the file was missing at the last scan.
   */
  absent?: true;

  /**
   * Indicates if the user renamed the file, or one of its folders, since the
   * version that the disk reflects.
   */
  renamed?: true;
}

/**
 * A change of a pending batch, and what settling it does to the index.
 */
export interface PendingItem {
  /**
   * The commit that holds the change.
   */
  commit: string;

  /**
   * The file identifier.
   */
  file: string;

  /**
   * The index entry once the batch arrived, `null` to forget the file, or
   * absent when the version was computed and the disk never had it.
   */
  entry?: IndexEntry | null;
}

/**
 * The batch that was sealed, and whose arrival is not yet known.
 */
export interface PendingBatch {
  /**
   * The exact request, replayed as is.
   */
  writes: RemoteWrite[];

  /**
   * The changes of its commits.
   */
  items: PendingItem[];

  /**
   * The user requests that it carries out.
   */
  requests: string[];
}

/**
 * A part of a file, in a pack.
 */
export interface ReadySpan {
  /**
   * The SHA-256 of the whole content of the file.
   */
  hash: string;

  /**
   * Where the part starts in the file.
   */
  at: number;

  /**
   * Where the part starts in the pack.
   */
  offset: number;

  /**
   * The number of bytes.
   */
  length: number;

  /**
   * The SHA-256 of the part, when it was sent before the whole file was read.
   * Only a part of the disk with this digest is the same one.
   */
  digest?: string;
}

/**
 * A blob that was uploaded and that no commit references yet.
 */
export interface ReadyBlob {
  /**
   * The pack identifier.
   */
  packId: string;

  /**
   * The reference to cite.
   */
  blob: StoredBlob;

  /**
   * The parts of files that the pack holds.
   */
  spans: ReadySpan[];
}

/**
 * An operation on the disk, recorded before it starts.
 */
export interface Intent {
  /**
   * The file identifier, also the key of the intent.
   */
  file: string;

  /**
   * The nature of the operation.
   */
  kind: "create" | "replace" | "move" | "delete";

  /**
   * The path the file has, or `null` for a creation.
   */
  from: string | null;

  /**
   * The temporary path used to swap names.
   */
  temp?: string;

  /**
   * The path the file gets, or `null` for a deletion.
   */
  to: string | null;

  /**
   * The content expected before the operation, or `null` for an absence.
   */
  expected: string | null;

  /**
   * The version that the disk reflects afterwards.
   */
  target: string;

  /**
   * The content expected afterwards, or `null` for a deletion.
   */
  hash: string | null;

  /**
   * The file whose path a replacement takes over.
   */
  replaces?: string;

  /**
   * The number of times the operation was started.
   */
  tries: number;

  /**
   * Indicates if the user renamed the file, or one of its folders, since the
   * operation was recorded: its paths are the new ones.
   */
  renamed?: true;

  /**
   * Indicates if the file was not there anymore once it was written. Only a
   * rename that is heard of later tells where its content went.
   */
  lost?: true;
}

/**
 * What to keep of a conflict.
 *
 * `take-other` takes the lines of the copy where the versions could not be
 * merged, and the whole copy when the file is not a text.
 */
export type ConflictAction = "keep-current" | "take-other" | "keep-both";

/**
 * Something the user asked for, carried out by the next cycle.
 */
export type UserRequest =
  | { id: string; kind: "restore"; file: string; commit: string }
  | {
      id: string;
      kind: "resolve";
      copy: string;
      action: ConflictAction;

      /**
       * The version of the copy that the user answered about. An answer is
       * void when the copy changed since, for its author still needs it.
       */
      seen: string;
    }
  | { id: string; kind: "continue"; file: string }
  | { id: string; kind: "remove"; file: string };

/**
 * A rename or a deletion made by the user while Obsidian runs.
 */
export type DiskEvent =
  | { kind: "rename"; from: string; to: string }
  | { kind: "delete"; path: string };

/**
 * A commit that could not be read.
 */
export interface AsideCommit {
  /**
   * The key that names the commit.
   */
  key: string;

  /**
   * The content identifier of its record.
   */
  cid: string;

  /**
   * The reason it was set aside.
   */
  reason: string;

  /**
   * Indicates if a newer plugin is needed to read it.
   */
  newer: boolean;

  /**
   * The version of the plugin that failed to read it.
   */
  reader: string;
}

/**
 * A pack that the server has, or should have.
 */
export interface KnownPack {
  /**
   * The content identifier, or `null` when it is not known.
   */
  cid: string | null;

  /**
   * Indicates if the pack can be read.
   */
  available: boolean;
}

/**
 * The codes of the problems that a file or a commit may have.
 */
export type ProblemCode =
  | "excluded"
  | "hidden"
  | "path-invalid"
  | "too-large"
  | "too-large-for-server"
  | "name-impossible"
  | "case-clash"
  | "not-downloaded"
  | "read-failed"
  | "write-failed"
  | "write-interrupted"
  | "move-interrupted"
  | "content-missing"
  | "content-altered"
  | "history-incomplete"
  | "change-invalid"
  | "commit-unreadable"
  | "server-refused";

/**
 * A problem of the last cycle.
 */
export interface Problem {
  /**
   * The file identifier or commit key, or the path of an untracked file.
   */
  subject: string;

  /**
   * The path to show, when there is one.
   */
  path?: string;

  /**
   * The nature of the problem.
   */
  code: ProblemCode;

  /**
   * The technical detail, without any secret. For a file that is too large, it
   * is the size in bytes, and nothing else.
   */
  detail: string;

  /**
   * When the problem first appeared.
   */
  since: number;

  /**
   * When it was last tried.
   */
  lastTry: number;

  /**
   * The number of failed attempts, for the growing delay.
   */
  tries: number;

  /**
   * Indicates if a new attempt handles a large file, which deserves a longer
   * delay.
   */
  isLarge?: true;
}

/**
 * A deletion that waits for a decision.
 */
export interface HeldDeletion {
  /**
   * The file identifier.
   */
  file: string;

  /**
   * The version that the deletion would drop from a disk.
   */
  base: string;

  /**
   * The path to show.
   */
  path: string;

  /**
   * Whether the file was deleted on this device or on another one.
   */
  side: "local" | "remote";
}

/**
 * The single values of the local state.
 */
export interface MetaValues {
  /**
   * The revision up to which the operations were received.
   */
  cursor: string;

  /**
   * The state of the record set hash.
   */
  setHash: Uint8Array;

  /**
   * The position of a first reading that is not finished.
   */
  firstRead: { rev: string; cursor: string | null };

  /**
   * The last commit time that this device used.
   */
  lastTime: number;

  /**
   * When the whole key list was last compared.
   */
  lastCheck: number;

  /**
   * When every content was last hashed again.
   */
  lastRehash: number;

  /**
   * The largest pack to send to this server, in bytes.
   */
  packTarget: number;

  /**
   * The batch whose arrival is not yet known.
   */
  pending: PendingBatch;

  /**
   * Indicates if the vault may have partial files.
   */
  receiving: boolean;

  /**
   * The last keyring that this device accepted.
   */
  keyring: { record: KeyringRecord; cid: string | null; gen: number };

  /**
   * The deletions that wait for a decision.
   */
  held: HeldDeletion[];

  /**
   * The deletions that the user approved.
   */
  approved: HeldDeletion[];

  /**
   * Indicates if a first synchronization ran to its end.
   */
  firstDone: boolean;

  /**
   * The paths of the files that were there when the first synchronization
   * began, and that are not tracked yet. Absent until every file was looked at.
   */
  initial?: string[];

  /**
   * The paths of the last scan that are not synchronized. Absent before a
   * first scan.
   */
  ignored?: string[];

  /**
   * Indicates if the server lost commits, so that local contents win.
   */
  keepLocal: boolean;
}

/**
 * The tables of the local state, by the type of their rows.
 */
export interface LocalTables {
  /**
   * The mirror of the journal, by commit key.
   */
  commits: MirrorCommit;

  /**
   * The tracked files, by file identifier.
   */
  index: IndexEntry;

  /**
   * The operations started on the disk, by file identifier.
   */
  intents: Intent;

  /**
   * The user requests, by request identifier.
   */
  requests: UserRequest;

  /**
   * The renames and deletions seen in Obsidian, by order of arrival.
   */
  events: DiskEvent;

  /**
   * The unreadable commits, by commit key.
   */
  aside: AsideCommit;

  /**
   * The problems of the last cycle, by subject.
   */
  problems: Problem;

  /**
   * The packs of the server, by pack identifier.
   */
  packs: KnownPack;

  /**
   * The uploaded blobs that no commit references, by pack identifier.
   */
  ready: ReadyBlob;

  /**
   * The refusals that last until the content changes, by `file:hash`.
   */
  refusals: { code: ProblemCode; detail: string };

  /**
   * The hashes computed for untracked files, and for the large ones whose
   * content is not the one of the index, by path.
   */
  hashes: { size: number; mtime: number; hash: string };

  /**
   * The single values, by name.
   */
  meta: MetaValues[keyof MetaValues];
}

/**
 * The name of a table.
 */
export type TableName = keyof LocalTables;

/**
 * One write in a local transaction. An `undefined` value deletes the row.
 */
export type LocalWrite = {
  [T in TableName]: {
    table: T;
    key: string;
    value: LocalTables[T] | undefined;
  };
}[TableName];

/**
 * The state of one vault on this device.
 */
export interface LocalStore {
  /**
   * Read a whole table.
   *
   * @param table The table to read.
   * @returns The rows by key, in the order of the keys.
   */
  readAll<T extends TableName>(table: T): Promise<Map<string, LocalTables[T]>>;

  /**
   * Apply writes in one transaction: all of them, or none.
   *
   * @param writes The writes to apply, in order.
   */
  write(writes: LocalWrite[]): Promise<void>;

  /**
   * Release the underlying database.
   */
  close(): void;

  /**
   * Delete everything that the store holds.
   */
  destroy(): Promise<void>;
}

// --- Engine -----------------------------------------------------------------

/**
 * The plugin settings that the engine follows.
 */
export interface SyncSettings {
  /**
   * The excluded path patterns, one folder or `*` pattern each.
   */
  exclusions: string[];

  /**
   * The largest file to send or receive, in bytes, or `0` for no limit.
   */
  maxSize: number;

  /**
   * Whether mass deletions ask for a confirmation.
   */
  confirmMassDeletions: boolean;
}

/**
 * The plugin settings, as the user edits them.
 */
export interface Settings extends SyncSettings {
  /**
   * Whether the plugin synchronizes by itself.
   */
  autoSync: boolean;

  /**
   * The delay after a modification, in milliseconds.
   */
  delayMs: number;
}

/**
 * The reason for which synchronization stopped until the user acts.
 */
export type StopReason =
  | "vault-missing"
  | "history-lost"
  | "other-key"
  | "account-unavailable"
  | "app-refused";

/**
 * How a cycle ended.
 */
export type CycleOutcome =
  | { kind: "done" }
  | { kind: "offline"; detail: string }
  | { kind: "waiting"; until: number; budget: "blobs" | "writes" | "other" }
  | { kind: "session"; detail: string }
  | { kind: "update" }
  | { kind: "stopped"; reason: StopReason; detail: string };

/**
 * The result of a cycle.
 */
export interface CycleReport {
  /**
   * How the cycle ended.
   */
  outcome: CycleOutcome;

  /**
   * Indicates if another cycle has work to do right away.
   */
  again: boolean;

  /**
   * The number of versions sent.
   */
  sent: number;

  /**
   * The number of files written, moved or deleted on this disk.
   */
  applied: number;

  /**
   * The paths of the conflict copies created by this cycle.
   */
  conflicts: string[];

  /**
   * Indicates if the server changed the keyring since the last cycle.
   */
  keyringMoved: boolean;
}

/**
 * The phase of a running cycle.
 */
export interface Progress {
  /**
   * The current phase.
   */
  phase: "reading-history" | "checking-files" | "sending" | "receiving";

  /**
   * The number of items done.
   */
  done: number;

  /**
   * The number of items to do, or `null` when it is not known.
   */
  total: number | null;

  /**
   * The size of the contents on their way, when files are sent or received.
   *
   * It is an estimate: the contents are measured before they are compressed and
   * encrypted, and a file can change until it leaves.
   */
  bytes?: ProgressBytes;
}

/**
 * How much of the contents went through.
 */
export interface ProgressBytes {
  /**
   * The size of what was sent or received, in bytes.
   */
  done: number;

  /**
   * The size of everything there is to send or receive, in bytes.
   */
  total: number;
}

/**
 * What a first synchronization would do.
 */
export interface Preview {
  /**
   * The files to send.
   */
  send: number;

  /**
   * The size of the files to send, in bytes.
   */
  sendBytes: number;

  /**
   * The files to receive.
   */
  receive: number;

  /**
   * The size of the files to receive, in bytes.
   */
  receiveBytes: number;

  /**
   * The files that are the same on both sides.
   */
  same: number;

  /**
   * The local files that another device deleted, renamed or modified.
   */
  update: number;

  /**
   * The files with two different contents at the same path.
   */
  both: number;

  /**
   * The files of either side that are over the maximum size of this device.
   */
  tooLarge: number;
}

/**
 * A conflict that waits for a decision.
 */
export interface OpenConflict {
  /**
   * The file identifier of the copy.
   */
  copy: string;

  /**
   * Where the copy is in the vault.
   */
  copyPath: string;

  /**
   * The file identifier of the original.
   */
  original: string;

  /**
   * The path of the original, or `null` when it is deleted.
   */
  originalPath: string | null;

  /**
   * The commit of the version that the copy holds.
   */
  commit: string;

  /**
   * The answer that the next cycle will carry out, or `null` without one.
   */
  answer: ConflictAction | null;
}

/**
 * The nature of a version, for the history screens.
 */
export type VersionKind =
  | "created"
  | "modified"
  | "renamed"
  | "deleted"
  | "restored"
  | "merged"
  | "conflict";

/**
 * A version of a file, for the history screens.
 */
export interface VersionInfo {
  /**
   * The commit key.
   */
  commit: string;

  /**
   * The file identifier.
   */
  file: string;

  /**
   * The path at that version.
   */
  path: string;

  /**
   * The previous path, when the version renamed the file.
   */
  oldPath?: string;

  /**
   * The time in milliseconds.
   */
  at: number;

  /**
   * The name of the device.
   */
  device: string;

  /**
   * The nature of the version.
   */
  kind: VersionKind;

  /**
   * The size in bytes, `0` for a deletion.
   */
  size: number;

  /**
   * The difference of size with the previous version.
   */
  sizeDelta: number;

  /**
   * The SHA-256 of the content, or `null` for a deletion.
   */
  hash: string | null;

  /**
   * The commit of the previous version, or `null` for the first one.
   */
  previous: string | null;
}
