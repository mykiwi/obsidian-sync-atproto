import type { LocalWrite, ProblemCode, StoredBlob } from "../contracts.js";
import { concat } from "../crypto/bytes.js";
import { type Chunk, contentHash } from "../format/commit.js";
import { openPack, PackError } from "../format/pack.js";
import { RemoteError } from "../remote/errors.js";
import type { SyncContext } from "./context.js";
import { eachPiece, RunningHash, Turn } from "./pieces.js";
import { setMeta } from "./state.js";
import { CycleEnd } from "./stop.js";

/**
 * The number of failed downloads in a row that means that the server, and not
 * one of its packs, does not answer.
 */
const MAX_FAILURES = 3;

/**
 * What is said of a content that is not the announced one.
 */
const WRONG_HASH = "The content does not have the announced hash.";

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
 * The error for a content that the disk cannot receive.
 */
export class PartialError extends Error {}

/**
 * The signal that a large content goes on during the next cycle.
 */
export class TurnEnd extends PartialError {}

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
   * Indicates if a large content waits for the next cycle to go on.
   */
  hasPaused = false;

  /**
   * The large contents that were not the announced one, although their beginning
   * came from an earlier attempt.
   */
  private readonly doubted = new Set<string>();

  /**
   * The time that the large contents of this cycle take, once there is one.
   */
  private turn: Turn | null = null;

  /**
   * Indicates if the large contents take turns with the rest.
   */
  private takesTurns = true;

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
   * Start again: the packs that the server could not give may be asked again,
   * and the large contents have a new turn.
   *
   * @param takesTurns Whether a large content stops when its turn is over.
   */
  reset(takesTurns = true): void {
    this.failed.clear();
    this.failures = 0;
    this.hasPaused = false;
    this.turn = null;
    this.takesTurns = takesTurns;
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
      for (const [packId] of state.journal.chunksIn(change) ?? []) {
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
  find(
    hash: string,
    onRead?: (size: number) => void,
  ): Promise<Uint8Array | null> {
    return this.gather(hash, (chunks) => this.read(chunks, hash, onRead));
  }

  /**
   * Put a content that the journal knows in a partial file of the vault, named
   * by its hash, without holding it as a whole.
   *
   * What an earlier attempt received is not asked again.
   *
   * @param hash The SHA-256 of the content.
   * @param onRead What to call after each part, with the size that the partial
   *   file has so far. It starts again when the content is found elsewhere.
   * @returns The size in bytes, or `null` when nobody can give the content
   *   anymore.
   *
   * @throws {RemoteError} When the server cannot be reached.
   * @throws {PartialError} When the disk refuses the content.
   * @throws {TurnEnd} When the rest has to go first.
   */
  save(hash: string, onRead?: (size: number) => void): Promise<number | null> {
    return this.gather(hash, async (chunks) => {
      for (;;) {
        const [size, isResumed] = await this.receive(chunks, hash, onRead);
        const wasDoubted = this.doubted.delete(hash);
        if (size !== null) {
          return size;
        }
        if (!isResumed || wasDoubted) {
          throw new ContentError("content-altered", WRONG_HASH);
        }
        // The end of what was there may have been lost with the power. The next
        // attempt starts from nothing, and may take several cycles.
        this.doubted.add(hash);
      }
    });
  }

  /**
   * Gather a content from the places where the journal says that it is.
   *
   * @template T What the reading gives.
   *
   * @param hash The SHA-256 of the content.
   * @param work The reading, given the places of the content.
   * @returns What the reading gave, or `null` when nobody can give the content
   *   anymore.
   *
   * @throws {RemoteError} When the server cannot be reached.
   */
  private async gather<T>(
    hash: string,
    work: (chunks: Chunk[]) => Promise<T>,
  ): Promise<T | null> {
    const { state } = this.context;
    // Each attempt marks the pack it could not read, so this ends.
    for (;;) {
      const chunks = state.journal.chunksOf(hash, state.isUsable);
      if (!chunks) {
        return null;
      }
      try {
        return await work(chunks);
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
      throw new ContentError("content-altered", WRONG_HASH);
    }
    return bytes;
  }

  /**
   * Stop here when the large contents had their turn.
   *
   * @param turn The turn of this cycle.
   *
   * @throws {TurnEnd} When the rest has to go first.
   */
  private giveWay(turn: Turn): void {
    if (this.takesTurns && turn.isOver) {
      this.hasPaused = true;
      throw new TurnEnd("The rest goes first.");
    }
  }

  /**
   * Complete the partial file of a content, pack by pack.
   *
   * @param chunks The places of the content.
   * @param hash The SHA-256 that the content must have.
   * @param onRead What to call after each part, with the size that the partial
   *   file has so far.
   * @returns The size, or `null` when the file had another hash and was
   *   deleted, then whether it had a beginning already.
   *
   * @throws {ContentError} When a pack is lost, or is not what it should be.
   * @throws {PartialError} When the disk refuses the content.
   * @throws {TurnEnd} When the rest has to go first.
   */
  private async receive(
    chunks: Chunk[],
    hash: string,
    onRead?: (size: number) => void,
  ): Promise<[size: number | null, isResumed: boolean]> {
    const { context } = this;
    const { partials } = context.vault;
    const turn = (this.turn ??= new Turn(context.now));
    this.giveWay(turn);
    if (context.state.get("receiving") !== true) {
      await context.state.save([setMeta("receiving", true)]);
    }
    const total = chunks.reduce((sum, [, , length]) => sum + length, 0);
    const sum = new RunningHash();
    const recall = async (): Promise<void> => {
      const file = await partials.open(hash);
      try {
        if (file && file.size <= total) {
          await eachPiece(file, context.wholeLimit, (bytes) => {
            context.check();
            sum.add(bytes);
          });
          return;
        }
      } finally {
        await file?.close();
      }
      await partials.remove(hash);
    };
    await turn.recall(() => onDisk(recall));
    const isResumed = sum.size > 0;
    if (isResumed) {
      onRead?.(sum.size);
    }
    let at = 0;
    for (const [packId, offset, length] of chunks) {
      const known = Math.min(Math.max(0, sum.size - at), length);
      at += length;
      if (known === length) {
        continue;
      }
      context.check();
      this.giveWay(turn);
      const pack = await this.pack(packId);
      // The plugin may have started again meanwhile, on the same partial file.
      context.check();
      const part = pack.subarray(offset + known, offset + length);
      try {
        await onDisk(() => partials.append(hash, part));
      } catch (error) {
        // On a full disk, it would leave no room for the notes.
        await onDisk(() => partials.remove(hash));
        throw error;
      }
      sum.add(part);
      onRead?.(sum.size);
    }
    if (sum.end() === hash) {
      return [total, isResumed];
    }
    await onDisk(() => partials.remove(hash));
    return [null, isResumed];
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

/**
 * Work on a partial file.
 *
 * @template T What the work gives.
 *
 * @param work The work to do.
 * @returns What the work gives.
 *
 * @throws {CycleEnd} When the cycle has to end.
 * @throws {PartialError} When the disk refuses.
 */
async function onDisk<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof CycleEnd) {
      throw error;
    }
    throw new PartialError(
      error instanceof Error ? error.message : String(error),
    );
  }
}
