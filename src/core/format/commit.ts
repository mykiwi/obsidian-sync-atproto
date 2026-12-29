import { hex, randomBytes, text, utf8 } from "../crypto/bytes.js";
import {
  EnvelopeError,
  EnvelopeFormatError,
  metadataAad,
  open,
  pad,
  seal,
  sha256,
  unpad,
} from "../crypto/envelope.js";
import { COMMIT_NSID } from "./nsid.js";
import { pathProblem } from "./paths.js";

/**
 * The version of the body that this code writes and reads.
 */
const BODY_VERSION = 1;

/**
 * The most changes that a commit may have.
 */
export const MAX_CHANGES = 500;

/**
 * The largest body, in bytes of JSON.
 */
export const MAX_BODY = 262144;

/**
 * The longest record key that the protocol allows.
 */
const MAX_RECORD_KEY = 512;

/**
 * The SHA-256 of an empty content.
 */
const EMPTY_HASH =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/**
 * The origins that this code knows.
 */
const ORIGINS = [
  "edit",
  "merge",
  "restore",
  "conflict-copy",
  "collision",
  "dedupe",
] as const;

/**
 * What produced a version.
 */
export type Origin = (typeof ORIGINS)[number];

/**
 * A piece of a pack: its identifier, then an offset and a length in bytes.
 */
export type Chunk = [packId: string, offset: number, length: number];

/**
 * A new version of one file.
 */
export interface Change {
  /**
   * The file identifier, which a rename does not change.
   */
  file: string;

  /**
   * The commits of the versions of this file that this one replaces.
   */
  parents: string[];

  /**
   * The path in the vault, in the NFC form.
   */
  path: string;

  /**
   * Indicates if this version deletes the file.
   */
  deleted?: true;

  /**
   * The SHA-256 of the content, hex. Absent for a deletion.
   */
  hash?: string;

  /**
   * The size of the content in bytes. Absent for a deletion.
   */
  size?: number;

  /**
   * The modification time of the file, for information.
   */
  mtime?: number;

  /**
   * The commit key of the part that the content starts with, after the parts
   * that come before it. The chunks follow. Only a large content has parts.
   */
  after?: string;

  /**
   * The chunks that make the content, or its end. Absent for a deletion.
   */
  chunks?: Chunk[];

  /**
   * What produced the version, an edit when absent.
   */
  origin?: Origin;

  /**
   * The versions that a merge could not include, and the files that hold them.
   */
  conflicts?: { loser: string; copy: string }[];

  /**
   * The file that this one is a copy of, or that was at its path.
   */
  counterpart?: string;
}

/**
 * A run of chunks that the versions of large files put before their own.
 *
 * One commit cannot list all the chunks of a file of any size.
 */
export interface Part {
  /**
   * The SHA-256 of the bytes that these chunks designate, hex. Writers look for
   * it before they send the same bytes again.
   */
  hash: string;

  /**
   * The chunks, in the order of the content.
   */
  chunks: Chunk[];

  /**
   * The commit key of the part that comes before this one, if any.
   */
  after?: string;
}

/**
 * The content of a commit, before it is sealed.
 */
export interface CommitBody {
  /**
   * The format version.
   */
  v: 1;

  /**
   * The device that wrote the commit.
   */
  device: { id: string; name: string };

  /**
   * The time in milliseconds, the same as in the key.
   */
  at: number;

  /**
   * The packs stored as blobs, with their position in the record.
   */
  blobPacks?: Record<string, number>;

  /**
   * The part of a large content that the commit holds, if any.
   */
  part?: Part;

  /**
   * The changes, one by file.
   */
  changes: Change[];
}

/**
 * A change as it was read, with the reason why it cannot be applied.
 */
export type ReadChange = Change & { refused?: string };

/**
 * A commit body as it was read.
 */
export type ReadBody = Omit<CommitBody, "changes"> & { changes: ReadChange[] };

/**
 * The result of reading a commit.
 */
export type CommitReading =
  | { kind: "commit"; body: ReadBody }
  | { kind: "newer"; version: number }
  | { kind: "unreadable"; reason: string };

/**
 * The error for a commit that must not be written.
 */
export class CommitError extends Error {
  /**
   * Create a new commit error instance.
   *
   * @param message The technical detail.
   */
  constructor(message: string) {
    super(message);
    this.name = "CommitError";
  }
}

/**
 * Create a new commit key.
 *
 * @param at The time of the commit, in milliseconds.
 * @param random The 8 bytes that make the key unique.
 * @returns The key, 28 hex characters that sort by time.
 *
 * @throws {CommitError} When the time does not fit in 12 hex characters.
 */
export function commitKey(
  at: number,
  random: Uint8Array = randomBytes(8),
): string {
  if (!Number.isInteger(at) || at < 0 || at >= 2 ** 48) {
    throw new CommitError(`The time ${at} does not fit in a commit key.`);
  }
  return at.toString(16).padStart(12, "0") + hex(random);
}

/**
 * Get the time that a commit key holds.
 *
 * @param key The key to read.
 * @returns The time in milliseconds.
 *
 * @throws {CommitError} When this is not a commit key.
 */
export function commitTime(key: string): number {
  const time = timeOf(key);
  if (time === null) {
    throw new CommitError(`This is not a commit key: ${key}`);
  }
  return time;
}

/**
 * Get the time to give to the next commit.
 *
 * A clock that runs late must not place a version before its parents, nor
 * before another commit of this device.
 *
 * @param now The time of the clock, in milliseconds.
 * @param parentKeys The parents of every change.
 * @param lastEmitted The time of the last commit of this device, or `0`.
 * @returns The time in milliseconds.
 *
 * @throws {CommitError} When a parent is not a commit key.
 */
export function nextCommitTime(
  now: number,
  parentKeys: string[],
  lastEmitted: number,
): number {
  let time = Math.max(Math.floor(now), lastEmitted + 1);
  for (const key of parentKeys) {
    time = Math.max(time, commitTime(key) + 1);
  }
  return time;
}

/**
 * Seal a commit body.
 *
 * @param metaBits The bits of the metadata key.
 * @param key The key that the record will have.
 * @param body The body to seal.
 * @returns The envelope.
 *
 * @throws {CommitError} When a reader would refuse the commit, or ignore a
 * part of it.
 */
export async function sealCommit(
  metaBits: Uint8Array,
  key: string,
  body: CommitBody,
): Promise<Uint8Array> {
  const plain = utf8(JSON.stringify(body));
  const problems: string[] = [];
  const reading = readBody(plain, key, problems);
  if (reading.kind !== "commit") {
    problems.push(
      reading.kind === "newer"
        ? `The version ${reading.version} is not the one to write.`
        : reading.reason,
    );
  }
  // Readers do without this link, but nothing else can give it back to them.
  for (const change of body.changes) {
    const isCopy =
      change.origin === "conflict-copy" && change.parents.length === 0;
    if (
      (isCopy || change.origin === "collision") &&
      change.counterpart === undefined
    ) {
      problems.push(`The change of ${change.file} has no counterpart.`);
    }
  }
  if (problems.length > 0) {
    throw new CommitError(problems.join(" "));
  }
  return seal(metaBits, metadataAad(COMMIT_NSID, key), pad(plain));
}

/**
 * Read a sealed commit.
 *
 * Bad input is a result and not an error: one damaged commit must not stop the
 * reading of the others.
 *
 * @param metaBits The bits of the metadata key.
 * @param key The key that the record has on the server.
 * @param sealed The envelope.
 * @returns The body, or why there is none.
 *
 * @throws {DOMException} When the cryptography of the platform is unavailable.
 */
export async function readCommit(
  metaBits: Uint8Array,
  key: string,
  sealed: Uint8Array,
): Promise<CommitReading> {
  if (key.length > MAX_RECORD_KEY) {
    // The associated data could not hold it, and only the server makes keys.
    return unreadable("The key is too long.");
  }
  let plain: Uint8Array;
  try {
    plain = unpad(await open(metaBits, metadataAad(COMMIT_NSID, key), sealed));
  } catch (error) {
    if (
      error instanceof EnvelopeError ||
      error instanceof EnvelopeFormatError
    ) {
      return { kind: "unreadable", reason: error.message };
    }
    throw error;
  }
  return readBody(plain, key, []);
}

/**
 * Compute the hash that identifies a content.
 *
 * @param bytes The bytes of a file, exactly as the disk has them.
 * @returns The SHA-256, hex.
 */
export async function contentHash(bytes: Uint8Array): Promise<string> {
  return hex(await sha256(bytes));
}

/**
 * Read an authenticated body.
 *
 * @param plain The JSON, in UTF-8.
 * @param key The commit key.
 * @param problems The list that receives everything refused or left out.
 * @returns The body, or why there is none.
 */
function readBody(
  plain: Uint8Array,
  key: string,
  problems: string[],
): CommitReading {
  let json: unknown;
  try {
    json = JSON.parse(text(plain));
  } catch {
    return unreadable("The body is not valid JSON.");
  }
  if (!isObject(json)) {
    return unreadable("The body is not an object.");
  }
  // The version comes first: a newer one may change every other rule.
  const { v, at, device, changes } = json;
  if (!isCount(v) || v < 1) {
    return unreadable("The body has no version.");
  }
  if (v > BODY_VERSION) {
    return { kind: "newer", version: v };
  }
  if (plain.length > MAX_BODY) {
    return unreadable(`The body is larger than ${MAX_BODY} bytes.`);
  }
  const time = timeOf(key);
  if (time === null) {
    return unreadable("The key is not a commit key.");
  }
  if (at !== time) {
    return unreadable("The time is not the one of the key.");
  }
  if (
    !isObject(device) ||
    typeof device.id !== "string" ||
    typeof device.name !== "string"
  ) {
    return unreadable("The device is missing.");
  }
  if (!Array.isArray(changes)) {
    return unreadable("The changes are missing.");
  }
  if (changes.length > MAX_CHANGES) {
    return unreadable(`There are more than ${MAX_CHANGES} changes.`);
  }
  const body: ReadBody = {
    v: BODY_VERSION,
    device: { id: device.id, name: device.name },
    at: time,
    changes: readChanges(changes, key, problems),
  };
  if (json.blobPacks !== undefined) {
    body.blobPacks = readBlobPacks(json.blobPacks, problems);
  }
  const part = json.part === undefined ? null : readPart(json.part, key);
  if (part) {
    body.part = part;
  } else if (json.part !== undefined) {
    problems.push("The part of a content is not valid.");
  }
  return { kind: "commit", body };
}

/**
 * Read the positions of the packs stored as blobs.
 *
 * A wrong entry is left out: only the files that need this pack are affected.
 */
function readBlobPacks(
  value: unknown,
  problems: string[],
): Record<string, number> {
  const packs: Record<string, number> = {};
  if (!isObject(value)) {
    problems.push("The list of blob packs is not an object.");
    return packs;
  }
  for (const [packId, position] of Object.entries(value)) {
    if (isId(packId) && isCount(position)) {
      packs[packId] = position;
    } else {
      problems.push(`The blob pack ${packId} is not valid.`);
    }
  }
  return packs;
}

/**
 * Read a part of a content.
 *
 * A wrong one is left out: only the files that need it are affected.
 *
 * @param value The part to read.
 * @param key The commit key.
 * @returns The part, or `null` when it is not valid.
 */
function readPart(value: unknown, key: string): Part | null {
  if (!isObject(value)) {
    return null;
  }
  const { hash, chunks, after } = value;
  if (
    !isHash(hash) ||
    !isChunkList(chunks) ||
    chunks.length === 0 ||
    (after !== undefined && !isBefore(after, key))
  ) {
    return null;
  }
  return { hash, chunks, ...(after === undefined ? {} : { after }) };
}

/**
 * Read the changes of a commit.
 */
function readChanges(
  values: unknown[],
  key: string,
  problems: string[],
): ReadChange[] {
  const changes: ReadChange[] = [];
  const seen = new Map<string, ReadChange>();
  for (const value of values) {
    if (!isObject(value) || !isId(value.file)) {
      problems.push("A change has no file identifier.");
      continue;
    }
    const change = readChange(value, value.file, key, problems);
    const other = seen.get(change.file);
    if (other) {
      // Nothing says which of the two is right.
      change.refused = "The commit changes this file twice.";
      other.refused = change.refused;
    }
    seen.set(change.file, change);
    changes.push(change);
  }
  for (const change of changes) {
    if (change.refused !== undefined) {
      problems.push(`The change of ${change.file}: ${change.refused}`);
    }
  }
  return changes;
}

/**
 * Read one change.
 *
 * A wrong change is kept, since its file must not be touched by mistake.
 *
 * @param value The change to read.
 * @param file The file identifier, already checked.
 * @param key The commit key.
 * @param problems The list that receives what is left out.
 * @returns The change, with only fields of the right type.
 */
function readChange(
  value: Record<string, unknown>,
  file: string,
  key: string,
  problems: string[],
): ReadChange {
  const path = typeof value.path === "string" ? value.path : "";
  const change: ReadChange = { file, parents: [], path };
  const reasons: (string | null)[] = [pathProblem(path)];

  const parents: unknown[] = Array.isArray(value.parents) ? value.parents : [];
  // A parent with a smaller key makes a loop in the history impossible.
  change.parents = parents.filter((parent) => isBefore(parent, key));
  if (!Array.isArray(value.parents)) {
    reasons.push("The parents are missing.");
  } else if (change.parents.length < parents.length) {
    reasons.push("A parent is not an earlier commit.");
  }

  reasons.push(readState(value, change, key));
  const refused = reasons.find((reason) => reason !== null);
  if (refused) {
    change.refused = refused;
  }
  readDetails(value, change, problems);
  return change;
}

/**
 * Read what a version does to its file: a deletion, or a content.
 *
 * @param value The change to read.
 * @param change The change that receives the valid fields.
 * @param key The commit key.
 * @returns The reason to refuse the change, or `null`.
 */
function readState(
  value: Record<string, unknown>,
  change: ReadChange,
  key: string,
): string | null {
  const { deleted, hash, size, chunks, after } = value;
  if (deleted === true) {
    change.deleted = true;
    return [hash, size, chunks, after].every((field) => field === undefined)
      ? null
      : "A deletion has a content.";
  }
  if (deleted !== undefined) {
    return "The deletion mark is not valid.";
  }
  if (!isHash(hash)) {
    return "The hash is missing or not valid.";
  }
  if (!isCount(size)) {
    return "The size is missing or not valid.";
  }
  if (!isChunkList(chunks)) {
    return "The chunks are missing or not valid.";
  }
  if (after !== undefined && !isBefore(after, key)) {
    // With a smaller key, a list of parts always ends.
    return "The part before the chunks is not an earlier commit.";
  }
  const length = lengthOf(chunks);
  // The parts are in other commits, which may not be there yet.
  if (after === undefined ? length !== size : length > size) {
    return "The chunks do not make the size.";
  }
  if (size === 0 && hash !== EMPTY_HASH) {
    return "The hash is not the one of an empty file.";
  }
  change.hash = hash;
  change.size = size;
  change.chunks = chunks;
  if (after !== undefined) {
    change.after = after;
  }
  return null;
}

/**
 * Add up the lengths of some chunks.
 *
 * @param chunks The chunks to measure.
 * @returns The size of the content that they make, in bytes.
 */
export function lengthOf(chunks: Chunk[]): number {
  return chunks.reduce((sum, [, , length]) => sum + length, 0);
}

/**
 * Read the fields that only inform the user.
 *
 * A wrong one is left out, and the version stays usable.
 */
function readDetails(
  value: Record<string, unknown>,
  change: ReadChange,
  problems: string[],
): void {
  const { mtime, origin, conflicts, counterpart } = value;
  if (typeof mtime === "number" && Number.isFinite(mtime)) {
    // JSON can hold a number like 1e999, which reads as infinity.
    change.mtime = mtime;
  } else if (mtime !== undefined) {
    problems.push(`The date of ${change.file} is not a number.`);
  }
  const known = ORIGINS.find((name) => name === origin);
  if (known) {
    change.origin = known;
  } else if (origin !== undefined) {
    problems.push(`The origin of ${change.file} is unknown.`);
  }
  if (isId(counterpart)) {
    change.counterpart = counterpart;
  } else if (counterpart !== undefined) {
    problems.push(`The counterpart of ${change.file} is not valid.`);
  }
  if (Array.isArray(conflicts) && conflicts.every(isConflict)) {
    change.conflicts = conflicts.map(({ loser, copy }) => ({ loser, copy }));
  } else if (conflicts !== undefined) {
    problems.push(`The conflicts of ${change.file} are not valid.`);
  }
}

/**
 * Get the time in a commit key, or `null` when this is not a commit key.
 */
function timeOf(key: string): number | null {
  return /^[0-9a-f]{28}$/u.test(key)
    ? Number.parseInt(key.slice(0, 12), 16)
    : null;
}

/**
 * Create the result for a commit that must be set aside.
 */
function unreadable(reason: string): CommitReading {
  return { kind: "unreadable", reason };
}

/**
 * Determine if a value is an object with named fields.
 */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Determine if a value is a whole number, zero or more, that is exact.
 */
function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/**
 * Determine if a value is the identifier of a file or of a pack.
 */
function isId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{32}$/u.test(value);
}

/**
 * Determine if a value is a commit key.
 */
function isCommitKey(value: unknown): value is string {
  return typeof value === "string" && timeOf(value) !== null;
}

/**
 * Determine if a value is the key of a commit that comes before another one.
 */
function isBefore(value: unknown, key: string): value is string {
  return isCommitKey(value) && value < key;
}

/**
 * Determine if a value is a SHA-256 in hex.
 */
function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

/**
 * Determine if a value is a list of chunks, which may be empty.
 */
function isChunkList(value: unknown): value is Chunk[] {
  return Array.isArray(value) && value.every(isChunk);
}

/**
 * Determine if a value is a piece of a pack that is not empty.
 */
function isChunk(value: unknown): value is Chunk {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    isId(value[0]) &&
    isCount(value[1]) &&
    isCount(value[2]) &&
    value[2] > 0
  );
}

/**
 * Determine if a value links a losing version to its copy.
 */
function isConflict(value: unknown): value is { loser: string; copy: string } {
  return isObject(value) && isCommitKey(value.loser) && isId(value.copy);
}
