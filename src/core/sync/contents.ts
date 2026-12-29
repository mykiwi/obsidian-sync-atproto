import type { LocalWrite, ProblemCode, StoredBlob } from "../contracts.js";
import { concat } from "../crypto/bytes.js";
import { type Chunk, contentHash } from "../format/commit.js";
import { openPack, PackError } from "../format/pack.js";
import { RemoteError } from "../remote/errors.js";
import type { SyncContext } from "./context.js";

/**
 * The number of failed downloads in a row that means that the server, and not
 * one of its packs, does not answer.
 */
const MAX_FAILURES = 3;

/**
 * The error for a content that cannot be rebuilt.
 */
export class ContentError extends Error {
  /**
   * Create a new content error instance.
   *
   * @param code The problem to report.
   * @param message The technical detail.
   */
  constructor(
    readonly code: Extract<ProblemCode, "content-missing" | "content-altered">,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The contents of the remote packs, with the last packs kept in memory.
 */
export class ContentReader {
  /**
   * The decrypted packs, the least recently used first.
   */
  private readonly cache = new Map<string, Uint8Array>();

  /**
   * The size of the cached packs.
   */
  private cached = 0;

  /**
   * The contents that a pack gave with another hash than the announced one.
   */
  private readonly altered = new Set<string>();

  /**
   * The packs that the server could not give for now, by identifier. They are
   * not asked again until the next cycle.
   */
  private readonly failed = new Map<string, RemoteError>();

  /**
   * The number of downloads that failed since the last one that passed.
   */
  private failures = 0;

  /**
   * Create a new content reader instance.
   *
   * @param context The context of the cycle.
   */
  constructor(private readonly context: SyncContext) {}

  /**
   * Forget every decrypted pack.
   */
  clear(): void {
    this.cache.clear();
    this.cached = 0;
  }

  /**
   * Allow the packs that the server could not give to be asked again.
   */
  reset(): void {
    this.failed.clear();
    this.failures = 0;
  }

  /**
   * Get the last failure to read a pack for now.
   *
   * @returns The error, or `null` when every download passed.
   */
  get failure(): RemoteError | null {
    return [...this.failed.values()].pop() ?? null;
  }

  /**
   * Determine if the server answers nothing anymore.
   *
   * @returns Whether the last downloads all failed.
   */
  get isDown(): boolean {
    return this.failures >= MAX_FAILURES;
  }

  /**
   * Go on with the other files after a failure that concerns one pack.
   *
   * @param error What a reading threw.
   *
   * @throws {RemoteError} When the server answers nothing anymore.
   * @throws {Error} When this is not a download that may pass later.
   */
  tolerate(error: unknown): void {
    if (
      !(error instanceof RemoteError) ||
      error.kind !== "offline" ||
      this.isDown
    ) {
      throw error;
    }
  }

  /**
   * Ask the server again for a content whose packs it did not have.
   *
   * @param hash The SHA-256 of the content.
   * @returns Whether the content can be read now.
   *
   * @throws {RemoteError} When the server cannot be reached.
   */
  async recover(hash: string): Promise<boolean> {
    const { state } = this.context;
    const isBack = (): boolean =>
      state.journal.chunksOf(hash, state.isUsable) !== null;
    for (const { change } of state.journal.versionsWith(hash)) {
      if (isBack()) {
        break;
      }
      for (const [packId] of change.chunks ?? []) {
        if (state.isUsable(packId)) {
          continue;
        }
        try {
          await this.pack(packId);
        } catch (error) {
          if (error instanceof ContentError) {
            break;
          }
          throw error;
        }
        const cid = state.packs.get(packId)?.cid ?? null;
        await state.save([
          { table: "packs", key: packId, value: { cid, available: true } },
        ]);
      }
    }
    return isBack();
  }

  /**
   * Get a content that the journal knows.
   *
   * @param hash The SHA-256 of the content.
   * @param onRead What to call after each part, with the size read so far. It
   *   starts again when a part is lost, and the content is found elsewhere.
   * @returns The bytes, or `null` when nobody can give them anymore.
   *
   * @throws {RemoteError} When the server cannot be reached.
   */
  async find(
    hash: string,
    onRead?: (size: number) => void,
  ): Promise<Uint8Array | null> {
    const { state } = this.context;
    // Each attempt marks the pack it could not read, so this ends.
    for (;;) {
      const chunks = state.journal.chunksOf(hash, state.isUsable);
      if (!chunks) {
        return null;
      }
      try {
        return await this.read(chunks, hash, onRead);
      } catch (error) {
        if (!(error instanceof ContentError)) {
          throw error;
        }
        if (error.code === "content-altered") {
          this.altered.add(hash);
          return null;
        }
      }
    }
  }

  /**
   * Name what is wrong with a content that `find` did not give.
   *
   * @param hash The SHA-256 of the content.
   * @returns The problem to report.
   */
  problemOf(hash: string): ContentError["code"] {
    return this.altered.has(hash) ? "content-altered" : "content-missing";
  }

  /**
   * Get the content of a version.
   *
   * @param chunks The places of the content.
   * @param hash The SHA-256 that the content must have.
   * @param onRead What to call after each part, with the size read so far.
   * @returns The bytes.
   *
   * @throws {ContentError} When a pack is lost, or is not what it should be.
   */
  async read(
    chunks: Chunk[],
    hash: string,
    onRead?: (size: number) => void,
  ): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    let size = 0;
    for (const [packId, offset, length] of chunks) {
      const pack = await this.pack(packId);
      parts.push(pack.subarray(offset, offset + length));
      size += length;
      onRead?.(size);
    }
    const bytes = concat(...parts);
    if ((await contentHash(bytes)) !== hash) {
      throw new ContentError(
        "content-altered",
        "The content does not have the announced hash.",
      );
    }
    return bytes;
  }

  /**
   * Get a decrypted pack.
   *
   * @param packId The pack identifier.
   * @returns The uncompressed content of the pack.
   *
   * @throws {ContentError} When the pack is lost or not authentic.
   */
  private async pack(packId: string): Promise<Uint8Array> {
    const cached = this.cache.get(packId);
    if (cached) {
      this.cache.delete(packId);
      this.cache.set(packId, cached);
      return cached;
    }
    const { state, keys, mobile } = this.context;
    const blob = state.journal.blobOf(packId);
    const sealed = await this.download(packId, blob);
    if (!sealed) {
      await this.lose(packId, null);
      throw new ContentError("content-missing", "The server lost a pack.");
    }
    let content: Uint8Array;
    try {
      content = await openPack(
        keys.contentBits,
        packId,
        sealed,
        blob ? "blob" : "record",
      );
    } catch (error) {
      if (error instanceof PackError && error.newer) {
        throw new ContentError(
          "content-altered",
          "A newer version of the plugin is needed to read a pack.",
        );
      }
      await this.lose(packId, state.packs.get(packId)?.cid ?? null);
      throw new ContentError("content-missing", "A pack is not authentic.");
    }
    const budget = (mobile ? 6 : 16) * 1024 * 1024;
    this.cache.set(packId, content);
    this.cached += content.length;
    for (const [oldest, bytes] of this.cache) {
      if (this.cached <= budget || oldest === packId) {
        break;
      }
      this.cache.delete(oldest);
      this.cached -= bytes.length;
    }
    return content;
  }

  /**
   * Download a pack, unless it already failed during this cycle.
   *
   * @param packId The pack identifier.
   * @param blob The blob that holds it, for a pack that is not a record.
   * @returns The sealed pack, or `null` when the server does not have it.
   *
   * @throws {RemoteError} When the request failed.
   */
  private async download(
    packId: string,
    blob: StoredBlob | undefined,
  ): Promise<Uint8Array | null> {
    const { remote } = this.context;
    const known = this.failed.get(packId);
    if (known) {
      throw known;
    }
    try {
      const sealed = await (blob
        ? remote.getBlob(blob)
        : remote.getPack(packId));
      this.failures = 0;
      return sealed;
    } catch (error) {
      if (error instanceof RemoteError && error.kind === "offline") {
        this.failed.set(packId, error);
        this.failures += 1;
      }
      throw error;
    }
  }

  /**
   * Remember that a pack cannot be read anymore.
   *
   * @param packId The pack identifier.
   * @param cid The identifier of the record that is not the right one, or
   *   `null` for a record that is not there: it is good again if it returns.
   */
  private async lose(packId: string, cid: string | null): Promise<void> {
    const value = { cid, available: false };
    const write: LocalWrite = { table: "packs", key: packId, value };
    await this.context.state.save([write]);
  }
}
