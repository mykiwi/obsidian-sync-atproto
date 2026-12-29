import type {
  FileStat,
  OpenFile,
  ReadySpan,
  RemoteWrite,
} from "../contracts.js";
import {
  type Change,
  type Chunk,
  commitKey,
  commitTime,
  contentHash,
  nextCommitTime,
  type Part,
} from "../format/commit.js";
import { newPackId } from "../format/pack.js";
import { isCompressible } from "../format/paths.js";
import type { Place } from "../history/journal.js";
import type { SyncContext } from "./context.js";
import { RunningHash, type Turn } from "./pieces.js";
import type { Draft } from "./plan.js";
import { isFile, safeDate } from "./scan.js";
import { send } from "./send.js";
import { setMeta } from "./state.js";
import { type Cursor, sizeReady } from "./uploads.js";

/**
 * Why a large file did not leave as a whole, although it did not change.
 *
 * - `paused`: it had its turn, and goes on during the next cycle.
 * - `replan`: the reserved commit keys are too old to cite its parts.
 * - `dropped`: a part will never arrive, everything is planned again.
 * - `refused`: the server does not want a part as it is.
 */
export type Halt = "paused" | "replan" | "dropped" | "refused";

/**
 * What the sending of a large file asks of the batch under construction.
 */
export interface Outlet {
  /**
   * The largest content of a pack.
   */
  readonly packSize: number;

  /**
   * Seal a pack, and upload it.
   *
   * @param packId The pack identifier.
   * @param content The content of the pack.
   * @param compress Whether to compress it.
   * @param spans The parts of files that it holds.
   */
  store(
    packId: string,
    content: Uint8Array,
    compress: boolean,
    spans: ReadySpan[],
  ): Promise<void>;

  /**
   * Seal a commit.
   *
   * @param key The commit key.
   * @param changes The changes that it holds.
   * @param part The part that it holds, if any.
   * @returns The record to create.
   */
  seal(key: string, changes: Change[], part?: Part): Promise<RemoteWrite>;

  /**
   * Tell the size of the contents that the server has from now on.
   *
   * @param bytes The number of bytes.
   */
  onUploaded: (bytes: number) => void;
}

/**
 * The signal that the disk does not give the content that has to be sent.
 */
class LostContent extends Error {
  /**
   * Create a new lost content instance.
   *
   * @param isChanged Whether the file has another content now. Otherwise, the
   *   disk refuses to read it.
   */
  constructor(readonly isChanged: boolean) {
    super("The disk does not give the content anymore.");
  }
}

/**
 * Wait for the disk.
 *
 * @template T What the disk gives.
 *
 * @param work The request to the disk.
 * @returns What it gives.
 *
 * @throws {LostContent} When it refuses.
 */
async function ask<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch {
    throw new LostContent(false);
  }
}

/**
 * A large file on its way to the server.
 */
class Outgoing {
  /**
   * The open file.
   */
  private file: OpenFile | null = null;

  /**
   * What the disk says of the file since the start.
   */
  private stat: FileStat | null = null;

  /**
   * The time that the large files of this cycle take.
   */
  private readonly turn: Turn;

  /**
   * Create a new outgoing file instance.
   *
   * @param context The context of the cycle.
   * @param outlet The batch under construction.
   * @param content The hash and the size that the scan saw.
   * @param path The path of the version, which says if the content compresses.
   * @param localPath The path on this disk.
   */
  constructor(
    private readonly context: SyncContext,
    private readonly outlet: Outlet,
    private readonly content: { hash: string; size: number },
    private readonly path: string,
    private readonly localPath: string,
  ) {
    this.turn = context.uploads.begin();
  }

  /**
   * Check that the file still is the one that the scan saw.
   *
   * @returns What the disk says of it.
   *
   * @throws {LostContent} When the size or the date changed.
   */
  private async look(): Promise<FileStat> {
    const stat = await ask(this.context.vault.stat(this.localPath));
    this.stat ??= stat;
    if (stat?.size !== this.content.size || stat.mtime !== this.stat?.mtime) {
      throw new LostContent(true);
    }
    return stat;
  }

  /**
   * Read a piece of the file.
   *
   * @param at Where the piece starts.
   * @param length The number of bytes.
   * @returns The bytes.
   *
   * @throws {LostContent} When the file changed, or when the disk refuses.
   */
  private async read(at: number, length: number): Promise<Uint8Array> {
    this.context.check();
    await this.look();
    return ask(this.file!.read(at, length));
  }

  /**
   * Send the parts that the server does not have, then the end of the file.
   *
   * @param key The commit key reserved for the version.
   * @returns The place of the content and the date of the file, or why it did
   *   not leave as a whole.
   *
   * @throws {LostContent} When the disk does not give the content anymore.
   * @throws {RemoteError} When a request failed. What left is not sent again.
   */
  async leave(key: string): Promise<{ place: Place; stat: FileStat } | Halt> {
    const stat = await this.look();
    this.file = await ask(this.context.vault.open(this.localPath));
    try {
      if (this.file?.size !== this.content.size) {
        throw new LostContent(true);
      }
      const place = await this.sendAll(key, stat);
      return typeof place === "string" ? place : { place, stat };
    } finally {
      await this.file?.close();
    }
  }

  /**
   * Walk through the file, part by part.
   *
   * @param key The commit key reserved for the version.
   * @param stat What the disk says of the file.
   * @returns The place of the content, or why it did not leave as a whole.
   *
   * @throws {LostContent} When the disk does not give the content anymore.
   */
  private async sendAll(key: string, stat: FileStat): Promise<Place | Halt> {
    const { state, uploads, partSize } = this.context;
    const { hash, size } = this.content;
    const found = uploads.find(hash, state.journal, state.isUsable);
    const isSame =
      found?.localPath === this.localPath &&
      found.stat.size === stat.size &&
      found.stat.mtime === stat.mtime;
    let cursor = isSame ? found : null;
    const whole = cursor?.hash.clone() ?? new RunningHash();
    let hasSent = false;
    while (size - whole.size > partSize) {
      if (uploads.mustWait) {
        return "paused";
      }
      const at = whole.size;
      const { hash: partHash, digests } = await this.measure(at, whole);
      const { after: before } = cursor ?? {};
      let uncounted = 0;
      const reach = (after: string): Cursor => {
        // What was uploaded for this file was counted at each upload.
        uncounted = partSize - this.sizeReady(at, at + partSize);
        const { localPath } = this;
        const next = { localPath, stat, at: whole.size, after };
        return uploads.reach(hash, { ...next, hash: whole.clone() }, cursor);
      };
      const same = state.journal.partAfter(before, partHash, state.isUsable);
      const reached = same
        ? reach(same)
        : await this.sendPart(at, digests, partHash, before, reach);
      if (typeof reached === "string") {
        return reached;
      }
      cursor = reached;
      hasSent ||= same === null;
      uploads.hasMoved = true;
      if (uncounted > 0) {
        this.outlet.onUploaded(uncounted);
      }
    }
    const { after } = cursor ?? {};
    if (hasSent || (after !== undefined && after >= key)) {
      // A commit comes after the parts that it cites, and after the last one of
      // this device.
      await passKey(this.context, after!);
      return "replan";
    }
    const chunks = await this.sendPieces(whole.size, size, (bytes) =>
      whole.add(bytes),
    );
    if (chunks === null) {
      return "paused";
    }
    await this.look();
    if (whole.end() !== hash) {
      throw new LostContent(true);
    }
    return { ...(after === undefined ? {} : { after }), chunks };
  }

  /**
   * Compute the hashes of a part.
   *
   * @param at Where the part starts.
   * @param whole The hash of the bytes before the part, which goes on with it.
   * @returns The hash of the part, and the ones of its pieces.
   */
  private async measure(
    at: number,
    whole: RunningHash,
  ): Promise<{ hash: string; digests: string[] }> {
    const { partSize } = this.context;
    const { packSize } = this.outlet;
    const work = async (): Promise<{ hash: string; digests: string[] }> => {
      const own = new RunningHash();
      const digests: string[] = [];
      for (const end = at + partSize; own.size < partSize;) {
        const start = at + own.size;
        const bytes = await this.read(start, Math.min(packSize, end - start));
        own.add(bytes);
        whole.add(bytes);
        digests.push(await contentHash(bytes));
      }
      return { hash: own.end(), digests };
    };
    // A part that was cut is read again: it does not count in the turn.
    return this.sizeReady(at, at + partSize) > 0
      ? this.turn.recall(work)
      : work();
  }

  /**
   * Send a part, and the commit that holds it.
   *
   * @param at Where the part starts.
   * @param digests The hashes of its pieces, in order.
   * @param hash The SHA-256 of all its bytes.
   * @param after The commit key of the part before it, if any.
   * @param reach What to call before the commit leaves.
   * @returns The place that the file reaches, or why the part did not leave.
   */
  private async sendPart(
    at: number,
    digests: string[],
    hash: string,
    after: string | undefined,
    reach: (key: string) => Cursor,
  ): Promise<Cursor | Halt> {
    const { context, outlet } = this;
    const { state, now, random, partSize } = context;
    const chunks = await this.sendPieces(at, at + partSize, digests);
    if (chunks === null) {
      return "paused";
    }
    const time = nextCommitTime(
      now(),
      after === undefined ? [] : [after],
      state.get("lastTime") ?? 0,
    );
    const key = commitKey(time, random(8));
    const part = { hash, chunks, ...(after === undefined ? {} : { after }) };
    const write = await outlet.seal(key, [], part);
    context.check();
    // When the answer is lost, the journal tells later if it arrived.
    const cursor = reach(key);
    const delivery = await send(context, {
      writes: [write],
      items: [],
      requests: [],
    });
    return delivery === "arrived" ? cursor : delivery;
  }

  /**
   * Send the pieces of a part of the file that are not uploaded yet, each one in
   * a pack of its own.
   *
   * @param from Where the first piece starts.
   * @param to Where the last one ends.
   * @param known The hashes of the pieces, or the listener for the bytes of
   *   each one when they were never read.
   * @returns The chunks, or `null` when the rest goes first.
   *
   * @throws {LostContent} When a piece does not have its hash anymore.
   */
  private async sendPieces(
    from: number,
    to: number,
    known: string[] | ((bytes: Uint8Array) => void),
  ): Promise<Chunk[] | null> {
    const { outlet, content, path } = this;
    const { uploads } = this.context;
    const { packSize } = outlet;
    const begun = this.sizeReady(from, to);
    const chunks: Chunk[] = [];
    for (let at = from; at < to; at += packSize) {
      const length = Math.min(packSize, to - at);
      let bytes: Uint8Array | null = null;
      let digest: string;
      if (typeof known === "function") {
        const read = (): Promise<Uint8Array> => this.read(at, length);
        // What an earlier turn sent is read again.
        bytes = await (at - from < begun ? this.turn.recall(read) : read());
        known(bytes);
        digest = await contentHash(bytes);
      } else {
        digest = known[chunks.length]!;
      }
      const sent = this.findReady(digest, length);
      if (sent) {
        chunks.push(sent);
        continue;
      }
      if (uploads.mustWait) {
        return null;
      }
      if (!bytes) {
        bytes = await this.read(at, length);
        if ((await contentHash(bytes)) !== digest) {
          throw new LostContent(true);
        }
      }
      const packId = newPackId();
      await outlet.store(packId, bytes, isCompressible(path), [
        { hash: content.hash, at, offset: 0, length, digest },
      ]);
      uploads.hasMoved = true;
      chunks.push([packId, 0, length]);
    }
    return chunks;
  }

  /**
   * Find a piece among the ones that are uploaded, and that no commit cites.
   *
   * @param digest The SHA-256 of the piece.
   * @param size The size of the piece.
   * @returns The chunk to cite, or `null` when the piece has to be sent.
   */
  private findReady(digest: string, size: number): Chunk | null {
    for (const { packId, spans } of this.context.state.ready.values()) {
      for (const { digest: other, offset, length } of spans) {
        if (other === digest && length === size) {
          return [packId, offset, length];
        }
      }
    }
    return null;
  }

  /**
   * Measure what is uploaded between two places of the file, and that no commit
   * cites yet.
   *
   * @param from The first place.
   * @param to The place to stop before.
   * @returns The size in bytes.
   */
  private sizeReady(from: number, to: number): number {
    return sizeReady(
      this.context.state.ready.values(),
      (hash, at) => hash === this.content.hash && at >= from && at < to,
    );
  }
}

/**
 * Make sure that the next commits come after one that they cite.
 *
 * @param context The context of the cycle.
 * @param key The commit key to pass.
 */
export async function passKey(
  { state }: SyncContext,
  key: string,
): Promise<void> {
  const time = commitTime(key);
  if (time > (state.get("lastTime") ?? 0)) {
    await state.save([setMeta("lastTime", time)]);
  }
}

/**
 * Send a large file, without ever holding it as a whole.
 *
 * Its beginning is cut in parts of the same size, each one in a commit that
 * leaves at once. The end is left to the commit of the version.
 *
 * The pieces leave before anyone knows if the file still is the one that the
 * scan saw. When it is not, no version cites them. A part holds what its hash
 * says in any case: a file that has the same beginning can cite it.
 *
 * @param context The context of the cycle.
 * @param outlet The batch under construction.
 * @param draft The version that records what the disk has.
 * @param localPath The path on this disk.
 * @param key The commit key reserved for the version.
 * @returns The place of the content, or why it did not leave as a whole. `gone`
 *   is for a file that is not as the scan saw it.
 *
 * @throws {RemoteError} When a request failed. What left is not sent again.
 */
export async function sendLarge(
  context: SyncContext,
  outlet: Outlet,
  draft: Draft,
  localPath: string,
  key: string,
): Promise<Place | Halt | "gone" | "unreadable"> {
  const content = draft.content!;
  try {
    const file = new Outgoing(context, outlet, content, draft.path, localPath);
    const sent = await file.leave(key);
    if (typeof sent === "string") {
      return sent;
    }
    const mtime = safeDate(context, sent.stat);
    if (draft.entry) {
      draft.entry.mtime = mtime;
    }
    if (mtime >= 0) {
      content.mtime = mtime;
    }
    return sent.place;
  } catch (error) {
    if (!(error instanceof LostContent)) {
      throw error;
    }
    context.uploads.drop(content.hash);
    // The next scan must not trust the date of what it read before.
    await context.state.save([
      { table: "hashes", key: localPath, value: undefined },
    ]);
    return !error.isChanged && (await isFile(context, localPath, true))
      ? "unreadable"
      : "gone";
  }
}
