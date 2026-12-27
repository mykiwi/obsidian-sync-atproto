import { randomBytes, text, utf8 } from "../crypto/bytes.js";
import { metadataAad, open, pad, seal, unpad } from "../crypto/envelope.js";
import { sha256 } from "../crypto/envelope.js";
import { COMMIT_NSID } from "./nsid.js";

/**
 * The origin of a change.
 */
export type Origin =
  | "edit"
  | "merge"
  | "restore"
  | "conflict-copy"
  | "collision"
  | "dedupe";

/**
 * A single file change in a commit body.
 */
export interface Change {
  /**
   * The file identifier.
   */
  file: string;

  /**
   * The commits of the versions this one replaces.
   */
  parents: string[];

  /**
   * The vault-relative path, NFC, with `/` separators.
   */
  path: string;

  /**
   * Whether this version deletes the file.
   */
  deleted?: true;

  /**
   * The SHA-256 of the plaintext content, hex.
   */
  hash?: string;

  /**
   * The plaintext size in bytes.
   */
  size?: number;

  /**
   * The modification time, informative only.
   */
  mtime?: number;

  /**
   * The content chunks: pack, offset, length.
   */
  chunks?: [packId: string, offset: number, length: number][];

  /**
   * The origin of this change.
   */
  origin?: Origin;

  /**
   * The conflicts kept by a merge.
   */
  conflicts?: { loser: string; copy: string }[];

  /**
   * The file identifier of the counterpart.
   */
  counterpart?: string;
}

/**
 * The body of a commit, before sealing.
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
   * The commit time in milliseconds, equal to the key time.
   */
  at: number;

  /**
   * The blob packs, packId to position in the record `blobs`.
   */
  blobPacks?: Record<string, number>;

  /**
   * The changes, at most 500, one per file.
   */
  changes: Change[];
}

/**
 * The error for a commit body that fails validation.
 */
export class CommitError extends Error {}

/**
 * Create a new commit key from a time and random bytes.
 *
 * @param at The time in milliseconds.
 * @param random The 8 random bytes.
 * @returns The 28-hex key.
 */
export function commitKey(
  at: number,
  random: Uint8Array = randomBytes(8),
): string {
  return (
    at.toString(16).padStart(12, "0") +
    Array.from(random)
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("")
  );
}

/**
 * The next commit time, strictly after the parents and the last emitted time.
 *
 * @param now The current time in milliseconds.
 * @param parentTimes The times of the parent commits.
 * @param lastEmitted The last emitted time, or `0`.
 * @returns The time to use for the key.
 */
export function nextCommitTime(
  now: number,
  parentTimes: number[],
  lastEmitted: number,
): number {
  return Math.max(
    now,
    lastEmitted + 1,
    ...parentTimes.map((time) => time + 1),
    1,
  );
}

/**
 * Validate a parsed commit body.
 *
 * @param body The body to validate.
 * @param key The commit key, whose time must equal `body.at`.
 * @returns The validated body.
 *
 * @throws {CommitError} When a field is missing or inconsistent.
 */
export function validateBody(body: unknown, key: string): CommitBody {
  if (typeof body !== "object" || body === null) {
    throw new CommitError("Body is not an object.");
  }
  const candidate = body as Partial<CommitBody>;
  if (candidate.v !== 1) {
    throw new CommitError(`Unsupported body version: ${String(candidate.v)}`);
  }
  if (
    typeof candidate.at !== "number" ||
    candidate.at.toString(16).padStart(12, "0") !== key.slice(0, 12)
  ) {
    throw new CommitError("Body time differs from the key time.");
  }
  if (!Array.isArray(candidate.changes) || candidate.changes.length > 500) {
    throw new CommitError("Changes must be an array of at most 500.");
  }
  for (const change of candidate.changes) {
    if (typeof change !== "object" || change === null) {
      throw new CommitError("Change is not an object.");
    }
    const c = change as Partial<Change>;
    if (
      typeof c.file !== "string" ||
      !Array.isArray(c.parents) ||
      typeof c.path !== "string"
    ) {
      throw new CommitError("Change lacks file, parents or path.");
    }
    if (c.deleted === true) {
      if (
        c.hash !== undefined ||
        c.size !== undefined ||
        c.chunks !== undefined
      ) {
        throw new CommitError("A deleted change carries content.");
      }
    } else {
      if (
        typeof c.hash !== "string" ||
        typeof c.size !== "number" ||
        !Array.isArray(c.chunks)
      ) {
        throw new CommitError("A live change lacks hash, size or chunks.");
      }
      const total = c.chunks.reduce((sum, chunk) => sum + chunk[2], 0);
      if (total !== c.size) {
        throw new CommitError("Chunk lengths do not add up to the size.");
      }
    }
  }
  return candidate as CommitBody;
}

/**
 * Seal a commit body into a record.
 *
 * @param metaBits The `K_meta` bits.
 * @param key The commit key to use.
 * @param body The body to seal.
 * @returns The sealed record bytes.
 *
 * @throws {DOMException} When the sealing fails.
 */
export async function sealCommit(
  metaBits: Uint8Array,
  key: string,
  body: CommitBody,
): Promise<Uint8Array<ArrayBuffer>> {
  return seal(
    metaBits,
    metadataAad(COMMIT_NSID, key),
    pad(utf8(JSON.stringify(body))),
  );
}

/**
 * Open a commit record into a validated body.
 *
 * @param metaBits The `K_meta` bits.
 * @param key The commit key to use.
 * @param sealed The sealed record bytes.
 * @returns The validated body.
 *
 * @throws {CommitError} When the body is invalid.
 * @throws {Error} When the envelope does not authenticate.
 */
export async function openCommit(
  metaBits: Uint8Array,
  key: string,
  sealed: Uint8Array,
): Promise<CommitBody> {
  const plain = unpad(
    await open(metaBits, metadataAad(COMMIT_NSID, key), sealed),
  );
  return validateBody(JSON.parse(text(plain)) as unknown, key);
}

/**
 * The SHA-256 hex of content bytes.
 *
 * @param bytes The content bytes to hash.
 * @returns The hex digest.
 *
 * @throws {DOMException} When the digest fails.
 */
export async function contentHash(bytes: Uint8Array): Promise<string> {
  return Array.from(await sha256(bytes))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
