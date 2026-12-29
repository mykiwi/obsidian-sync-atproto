import type {
  FileStat,
  OpenFile,
  PendingItem,
  ReadySpan,
  RemoteWrite,
  StoredBlob,
} from "../contracts.js";
import { concat, utf8 } from "../crypto/bytes.js";
import {
  type Change,
  type Chunk,
  type CommitBody,
  commitTime,
  contentHash,
  MAX_BODY,
  MAX_CHANGES,
  sealCommit,
} from "../format/commit.js";
import {
  newPackId,
  PACK_RECORD_LIMIT,
  PACK_TARGET,
  sealPack,
} from "../format/pack.js";
import { isCompressible } from "../format/paths.js";
import { compare } from "../history/graph.js";

import { TurnEnd } from "./contents.js";
import type { SyncContext } from "./context.js";
import { RunningHash, Turn } from "./pieces.js";
import { type Draft, type ReservedKeys, toChange, type Unit } from "./plan.js";
import { isFile, readDisk, safeDate } from "./scan.js";
import { setMeta } from "./state.js";

/**
 * The largest content of a pack that is stored as a record.
 *
 * The margin holds the envelope, and what deflate adds to random bytes.
 */
const RECORD_CONTENT = PACK_RECORD_LIMIT - 2 * 1024;

/**
 * The largest request that travels without blobs, before base64.
 */
const REQUEST_BUDGET = 690_000;

/**
 * The largest plain body of a commit, with a margin for its header.
 */
const BODY_BUDGET = MAX_BODY - 12 * 1024;

/**
 * The room that a chunk takes in the body of a commit, with the place of its
 * pack among the blobs. The references of the blobs are outside of the body.
 *
 * A merge names the chunks of both versions: they have to fit together.
 */
const CHUNK_COST = 100;

/**
 * The content that a pack leaves unused, for its envelope and header.
 */
const PACK_MARGIN = 50;

/**
 * A batch ready to be sent.
 */
export interface Batch {
  /**
   * The exact request.
   */
  writes: RemoteWrite[];

  /**
   * The changes, and what they do to the index.
   */
  items: PendingItem[];

  /**
   * The user requests that it carries out.
   */
  requests: string[];

  /**
   * The units that the batch holds, at least in part. Without any, nothing
   * can be sent now: the files changed since they were looked at.
   */
  units: Unit[];

  /**
   * The units that are too large for any batch.
   */
  oversized: Unit[];

  /**
   * The units whose files changed since they were looked at.
   */
  gone: Unit[];

  /**
   * The versions whose file is there, and cannot be read.
   */
  unreadable: { file: string; localPath: string }[];

  /**
   * Indicates if the batch needed blobs.
   */
  hasBlobs: boolean;

  /**
   * The paths of the conflict copies.
   */
  conflicts: string[];

  /**
   * Indicates if something planned is left for later.
   */
  partial: boolean;

  /**
   * Indicates if a large file left in part, and goes on in the next cycle.
   */
  paused: boolean;
}

/**
 * The options of a batch.
 */
export interface BatchOptions {
  /**
   * The commit keys to use.
   */
  keys: ReservedKeys;

  /**
   * The largest number of units, which shrinks to isolate a refused file.
   */
  maxUnits: number;

  /**
   * Indicates if small files may share blobs, for a first synchronization.
   */
  grouped: boolean;

  /**
   * The listener for the size of the contents of each blob that the server has.
   */
  onUploaded: (bytes: number) => void;
}

/**
 * A content to put in packs, which may be read as the packs are filled.
 */
interface PackedContent {
  /**
   * The SHA-256 that the content should have.
   */
  hash: string;

  /**
   * The size in bytes.
   */
  size: number;

  /**
   * Read a part. The parts are asked in the order of the content.
   *
   * @param at Where the part starts.
   * @param length The number of bytes.
   */
  read: (at: number, length: number) => Promise<Uint8Array>;

  /**
   * Indicates if the bytes are known to have this hash. Otherwise, it is only
   * known once the last part was read.
   */
  isSure: boolean;
}

/**
 * A part of a file that is already uploaded.
 */
type SentSpan = ReadySpan & {
  /**
   * The pack that holds it.
   */
  packId: string;
};

/**
 * The packs of one series: contents that compress, or contents that do not.
 */
class PackSeries {
  /**
   * The contents waiting for the pack to be full.
   */
  private parts: Uint8Array[] = [];

  /**
   * The size of the waiting contents.
   */
  private size = 0;

  /**
   * The places of the waiting contents.
   */
  private spans: ReadySpan[] = [];

  /**
   * The identifier of the pack being filled.
   */
  private packId = newPackId();

  /**
   * Create a new pack series instance.
   *
   * @param builder The batch that the packs belong to.
   * @param compress Whether the contents are compressed.
   */
  constructor(
    private readonly builder: BatchBuilder,
    private readonly compress: boolean,
  ) {}

  /**
   * Add a content.
   *
   * @param content The content to store.
   * @returns The places it gets.
   *
   * @throws {TurnEnd} When a large content has to let the rest go first.
   */
  async add(content: PackedContent): Promise<Chunk[]> {
    const { hash, size, isSure } = content;
    const { turn } = this.builder;
    const chunks: Chunk[] = [];
    const ready = this.builder.readySpans(content);
    let at = 0;
    while (at < size) {
      const known = ready.filter((span) => span.at === at);
      const done = await turn.recall(() => findSame(known, content));
      if (done) {
        chunks.push([done.packId, done.offset, done.length]);
        at += done.length;
        continue;
      }
      if (this.size >= this.builder.packSize) {
        await this.flush();
        if (!isSure && turn.isOver) {
          throw new TurnEnd("The rest goes first.");
        }
      }
      const next = Math.min(
        size,
        at + this.builder.packSize - this.size,
        ...ready.filter((span) => span.at > at).map((span) => span.at),
      );
      const length = next - at;
      const part = await content.read(at, length);
      const digest = isSure ? {} : { digest: await contentHash(part) };
      this.parts.push(part);
      this.spans.push({ hash, at, offset: this.size, length, ...digest });
      chunks.push([this.packId, this.size, length]);
      this.size += length;
      at = next;
    }
    return chunks;
  }

  /**
   * Seal the pack being filled, and start another one.
   */
  async flush(): Promise<void> {
    if (this.size === 0) {
      return;
    }
    const { packId, spans } = this;
    const content = new Uint8Array(this.size);
    let at = 0;
    for (const part of this.parts) {
      content.set(part, at);
      at += part.length;
    }
    this.parts = [];
    this.spans = [];
    this.size = 0;
    this.packId = newPackId();
    await this.builder.store(packId, content, this.compress, spans);
  }
}

/**
 * Find the part already sent that is the next one of a content.
 *
 * @param spans The parts that start at the same place, each in its pack.
 * @param content The content to send.
 * @returns The part to cite, or `null` when the next part has to be sent.
 */
async function findSame(
  spans: SentSpan[],
  { size, read }: PackedContent,
): Promise<SentSpan | null> {
  const digests = new Map<number, string>();
  for (const span of spans) {
    const { at, length, digest } = span;
    if (at + length > size) {
      continue;
    }
    if (digest === undefined) {
      return span;
    }
    const found =
      digests.get(length) ?? (await contentHash(await read(at, length)));
    digests.set(length, found);
    if (found === digest) {
      return span;
    }
  }
  return null;
}

/**
 * The construction of one batch.
 */
class BatchBuilder {
  /**
   * The largest content of a pack.
   */
  readonly packSize: number;

  /**
   * The packs to create as records.
   */
  readonly packs: RemoteWrite[] = [];

  /**
   * The places of the contents sent with this batch, by hash.
   */
  readonly placed = new Map<string, Chunk[]>();

  /**
   * The contents that do not compress, and the ones that do.
   */
  private readonly series = {
    raw: new PackSeries(this, false),
    text: new PackSeries(this, true),
  };

  /**
   * The time that the large file of this batch takes.
   */
  readonly turn: Turn;

  /**
   * Create a new batch builder instance.
   *
   * @param context The context of the cycle.
   * @param asBlobs Whether the packs are uploaded as blobs.
   * @param onUploaded The listener for the size of each uploaded pack.
   */
  constructor(
    private readonly context: SyncContext,
    readonly asBlobs: boolean,
    private readonly onUploaded: BatchOptions["onUploaded"] = () => {},
  ) {
    this.turn = new Turn(context.now);
    this.packSize = asBlobs
      ? (context.state.get("packTarget") ?? PACK_TARGET) - PACK_MARGIN
      : RECORD_CONTENT;
  }

  /**
   * Find where a content already is.
   *
   * @param hash The SHA-256 of the content.
   * @returns The places, or `null` for a content to send.
   */
  locate(hash: string): Chunk[] | null {
    const { state } = this.context;
    return (
      this.placed.get(hash) ?? state.journal.chunksOf(hash, state.isUsable)
    );
  }

  /**
   * Get the parts already uploaded that a content may have.
   *
   * A large file may change while it leaves: the parts of its earlier content
   * are compared one by one.
   *
   * @param content The content to send.
   * @returns The parts, each in its pack.
   */
  readySpans({ hash, isSure }: PackedContent): SentSpan[] {
    if (!this.asBlobs) {
      return [];
    }
    return [...this.context.state.ready.values()].flatMap(({ packId, spans }) =>
      spans
        .filter((span) =>
          isSure
            ? span.hash === hash && span.digest === undefined
            : span.digest !== undefined,
        )
        .map((span) => ({ packId, ...span })),
    );
  }

  /**
   * Put a content in a pack, unless it is already somewhere.
   *
   * @param path The path, which says if the content compresses.
   * @param hash The SHA-256 of the content.
   * @param bytes The content to send.
   */
  async place(path: string, hash: string, bytes: Uint8Array): Promise<void> {
    if (bytes.length === 0) {
      this.placed.set(hash, []);
    } else if (this.locate(hash) === null) {
      const chunks = await this.add(path, {
        hash,
        size: bytes.length,
        read: async (at, length) => bytes.subarray(at, at + length),
        isSure: true,
      });
      this.placed.set(hash, chunks);
    }
  }

  /**
   * Put a content in the packs of its series.
   *
   * @param path The path, which says if the content compresses.
   * @param content The content to send.
   * @returns The places it gets. They count once they are in `placed`.
   */
  add(path: string, content: PackedContent): Promise<Chunk[]> {
    const series = isCompressible(path) ? this.series.text : this.series.raw;
    return series.add(content);
  }

  /**
   * Seal a pack, and upload it when it is a blob.
   *
   * @param packId The pack identifier.
   * @param content The content of the pack.
   * @param compress Whether to compress it.
   * @param spans The parts of files that it holds.
   */
  async store(
    packId: string,
    content: Uint8Array,
    compress: boolean,
    spans: ReadySpan[],
  ): Promise<void> {
    const { keys, remote, state } = this.context;
    if (!this.asBlobs) {
      const data = await sealPack(
        keys.contentBits,
        packId,
        content,
        compress,
        "record",
      );
      this.packs.push({ collection: "pack", key: packId, data });
      return;
    }
    const sealed = await sealPack(
      keys.contentBits,
      packId,
      content,
      compress,
      "blob",
    );
    this.context.check();
    const blob = await remote.uploadBlob(sealed);
    // From here on, an interrupted batch does not upload this pack again.
    await state.save([
      { table: "ready", key: packId, value: { packId, blob, spans } },
    ]);
    this.onUploaded(content.length);
  }

  /**
   * Seal the packs that are not full.
   */
  async finish(): Promise<void> {
    await this.series.text.flush();
    await this.series.raw.flush();
  }

  /**
   * Seal the commit that holds some changes.
   *
   * @param key The key reserved for the commit.
   * @param drafts The versions to put in it.
   * @returns The record to create.
   */
  async commit(key: string, drafts: Draft[]): Promise<RemoteWrite> {
    const { state, keys, device } = this.context;
    const blobs: StoredBlob[] = [];
    const blobPacks: Record<string, number> = {};
    const changes = drafts.map((draft): Change => {
      const change = toChange(draft);
      if (draft.content !== null) {
        change.chunks =
          draft.content.size === 0 ? [] : this.locate(draft.content.hash)!;
        for (const [packId] of change.chunks) {
          const blob =
            state.ready.get(packId)?.blob ?? state.journal.blobOf(packId);
          if (blob && blobPacks[packId] === undefined) {
            blobPacks[packId] = blobs.length;
            blobs.push(blob);
          }
        }
      }
      return change;
    });
    const body: CommitBody = {
      v: 1,
      device,
      at: commitTime(key),
      ...(blobs.length > 0 ? { blobPacks } : {}),
      changes,
    };
    return {
      collection: "commit",
      key,
      body: await sealCommit(keys.metaBits, key, body),
      blobs,
    };
  }
}

/**
 * Estimate the room that a change takes in a commit.
 *
 * @param builder The batch under construction.
 * @param draft The version to send.
 * @returns The number of bytes.
 */
function cost(builder: BatchBuilder, draft: Draft): number {
  const { content } = draft;
  const packs = content
    ? (builder.locate(content.hash)?.length ??
      Math.ceil(content.size / builder.packSize) + 1)
    : 0;
  return utf8(JSON.stringify(toChange(draft))).length + packs * CHUNK_COST;
}

/**
 * Get the contents of some versions that the server does not have.
 *
 * @param builder The batch under construction.
 * @param drafts The versions to send.
 * @returns The size of each new content, by hash.
 */
function newContents(
  builder: BatchBuilder,
  drafts: Draft[],
): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const { content } of drafts) {
    if (content && content.size > 0 && builder.locate(content.hash) === null) {
      sizes.set(content.hash, content.size);
    }
  }
  return sizes;
}

/**
 * Add up sizes.
 *
 * @param sizes The sizes to add.
 * @returns The total size.
 */
function sum(sizes: Iterable<number>): number {
  let total = 0;
  for (const size of sizes) {
    total += size;
  }
  return total;
}

/**
 * Measure the contents that are left to send for some versions.
 *
 * What an interrupted batch already uploaded is not sent again.
 *
 * @param context The context of the cycle.
 * @param units The versions to send.
 * @returns The size before compression, in bytes.
 */
export function sizeLeft(context: SyncContext, units: Unit[]): number {
  const sizes = newContents(
    new BatchBuilder(context, true),
    units.flatMap((unit) => [...unit.local, ...unit.computed]),
  );
  const uploaded = [...context.state.ready.values()]
    .flatMap(({ spans }) => spans)
    .filter(({ hash }) => sizes.has(hash));
  return sum(sizes.values()) - sum(uploaded.map(({ length }) => length));
}

/**
 * Build the next batch, uploading its blobs on the way.
 *
 * Notes leave first, in records. The files that need a blob follow, in
 * batches of their own.
 *
 * @param context The context of the cycle.
 * @param units The versions to send, in the order of their importance.
 * @param options The keys and limits of the batch.
 * @returns The batch, which may hold nothing.
 */
export async function buildBatch(
  context: SyncContext,
  units: Unit[],
  options: BatchOptions,
): Promise<Batch> {
  const probe = new BatchBuilder(context, false);
  // What is read in pieces leaves in pieces, which only blobs can hold.
  const most = Math.min(RECORD_CONTENT, context.wholeLimit);
  const sized = units.map((unit) => {
    const sizes = newContents(probe, [...unit.local, ...unit.computed]);
    const large =
      [...sizes.values()].some((size) => size > most) ||
      // The versions of the disk always leave together.
      sum(newContents(probe, unit.local).values()) > most;
    return { unit, large, total: sum(sizes.values()) };
  });
  const small = sized.filter((item) => !item.large);
  const grouped =
    options.grouped && sum(small.map((item) => item.total)) > PACK_TARGET;
  const asBlobs = grouped || small.length === 0;
  const candidates = asBlobs ? sized : small;
  if (asBlobs && context.state.get("packTarget") === undefined) {
    const limit = await context.remote.getBlobLimit();
    await context.state.save([
      setMeta("packTarget", Math.min(PACK_TARGET, limit)),
    ]);
  }

  const builder = new BatchBuilder(context, asBlobs, options.onUploaded);
  const budget = asBlobs
    ? (context.mobile ? 8 : 16) * 1024 * 1024
    : REQUEST_BUDGET;
  const local: Draft[] = [];
  const computed: Draft[] = [];
  const requests: string[] = [];
  const taken: Unit[] = [];
  const oversized: Unit[] = [];
  const gone: Unit[] = [];
  const unreadable: Batch["unreadable"] = [];
  let partial = candidates.length < units.length;
  let paused = false;
  let spent = 0;
  let localCost = 0;
  let computedCost = 0;

  const costOf = (drafts: Draft[]): number =>
    sum(drafts.map((draft) => cost(builder, draft)));
  const fits = (nextLocal: Draft[], nextComputed: Draft[]): boolean => {
    const contents = sum(
      newContents(builder, [...nextLocal, ...nextComputed]).values(),
    );
    const costs = [costOf(nextLocal), costOf(nextComputed)];
    const texts = asBlobs
      ? 0
      : localCost + computedCost + costs[0]! + costs[1]!;
    return (
      local.length + nextLocal.length <= MAX_CHANGES &&
      computed.length + nextComputed.length <= MAX_CHANGES &&
      localCost + costs[0]! <= BODY_BUDGET &&
      computedCost + costs[1]! <= BODY_BUDGET &&
      // A single file may be larger than the budget of a batch.
      ((asBlobs && spent === 0) || spent + contents + texts <= budget)
    );
  };

  for (const { unit } of candidates) {
    context.check();
    if (taken.length >= options.maxUnits) {
      partial = true;
      break;
    }
    let later = unit.computed;
    if (!fits(unit.local, later)) {
      partial = true;
      later = [];
      if (unit.local.length === 0 || !fits(unit.local, [])) {
        if (taken.length > 0) {
          break;
        }
        oversized.push(unit);
        continue;
      }
    }
    const before =
      spent + sum(newContents(builder, [...unit.local, ...later]).values());
    const read = await takeLocal(context, builder, unit.local, budget - spent);
    if (read === "paused") {
      partial = true;
      paused = true;
      break;
    }
    if (read === "gone") {
      partial = true;
      gone.push(unit);
      continue;
    }
    if (typeof read === "object") {
      partial = true;
      unreadable.push(read);
      continue;
    }
    if (read === "changed") {
      // What was computed from the previous content is computed again later.
      partial = true;
      later = [];
    }
    for (const { path, content } of later) {
      if (content?.source.kind === "text") {
        await builder.place(path, content.hash, utf8(content.source.text));
      }
    }
    if (
      later.some(
        ({ content }) =>
          content !== null &&
          content.size > 0 &&
          builder.locate(content.hash) === null,
      )
    ) {
      partial = true;
      later = [];
    }
    if (unit.local.length === 0 && later.length === 0) {
      continue;
    }
    spent = before;
    localCost += costOf(unit.local);
    computedCost += costOf(later);
    local.push(...unit.local);
    computed.push(...later);
    if (later.length === unit.computed.length) {
      requests.push(...unit.requests);
    }
    taken.push(unit);
  }
  if (taken.length > 0) {
    await builder.finish();
  }

  const writes: RemoteWrite[] = [...builder.packs];
  const items: PendingItem[] = [];
  for (const [key, drafts] of [
    [options.keys.local, local],
    [options.keys.computed, computed],
  ] as const) {
    if (drafts.length > 0) {
      drafts.sort((a, b) => compare(a.file, b.file));
      writes.push(await builder.commit(key, drafts));
      for (const { file, entry } of drafts) {
        items.push({
          commit: key,
          file,
          ...(entry === undefined ? {} : { entry }),
        });
      }
    }
  }
  return {
    writes,
    items,
    requests,
    units: taken,
    oversized,
    gone,
    unreadable,
    hasBlobs: asBlobs,
    conflicts: [...local, ...computed]
      .filter(
        ({ origin }) => origin === "conflict-copy" || origin === "collision",
      )
      .map(({ path }) => path),
    partial,
    paused,
  };
}

/**
 * Read the local files of a unit and put them in packs.
 *
 * The hash, the size and the date of a version come from the bytes that are
 * sent, not from the ones that the scan saw.
 *
 * @param context The context of the cycle.
 * @param builder The batch under construction.
 * @param drafts The versions that record what the disk has.
 * @param room What the batch can still hold, in bytes.
 * @returns Whether the files are as the scan saw them, `paused` when a large one
 *   goes on later, or the one that cannot be read.
 */
async function takeLocal(
  context: SyncContext,
  builder: BatchBuilder,
  drafts: Draft[],
  room: number,
): Promise<
  "same" | "changed" | "gone" | "paused" | Batch["unreadable"][number]
> {
  let result: "same" | "changed" = "same";
  for (const draft of drafts) {
    const { content } = draft;
    if (content?.source.kind !== "disk") {
      continue;
    }
    if (content.size > 0 && builder.locate(content.hash) !== null) {
      // The server already has this content: nothing to read.
      continue;
    }
    const { localPath } = content.source;
    if (content.size > context.wholeLimit) {
      const sent = await takeLarge(context, builder, draft, localPath);
      if (sent === "unreadable") {
        return { file: draft.file, localPath };
      }
      if (sent !== "same") {
        return sent;
      }
      continue;
    }
    const read = await readDisk(context, localPath);
    if (!read) {
      // The next scan must not trust the date of what it read before.
      await context.state.save([
        { table: "hashes", key: localPath, value: undefined },
      ]);
      return (await isFile(context, localPath, true)) &&
        !(await isLarge(context, localPath))
        ? { file: draft.file, localPath }
        : "gone";
    }
    const { file, bytes } = read;
    if (file.hash !== content.hash) {
      // A name that moved since the scan may now show another note, and a text
      // that grew may not fit in this batch: the next scan sees both.
      const isMoved = context.state.events.size > 0;
      const isBig = file.size > Math.min(room, RECORD_CONTENT);
      if (isMoved || (isBig && !builder.asBlobs)) {
        return "gone";
      }
      result = "changed";
      content.hash = file.hash;
      content.size = file.size;
      if (draft.entry) {
        draft.entry.hash = file.hash;
        draft.entry.size = file.size;
      }
    }
    if (draft.entry) {
      draft.entry.mtime = file.mtime;
    }
    if (file.mtime >= 0) {
      content.mtime = file.mtime;
    }
    await builder.place(draft.path, file.hash, bytes);
  }
  return result;
}

/**
 * Determine if a file became too large to be read as a whole.
 *
 * @param context The context of the cycle.
 * @param localPath The path on this disk.
 * @returns Whether it is large now.
 */
async function isLarge(
  { vault, wholeLimit }: SyncContext,
  localPath: string,
): Promise<boolean> {
  try {
    return ((await vault.stat(localPath))?.size ?? 0) > wholeLimit;
  } catch {
    return false;
  }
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
 * Send a large file, without ever holding it as a whole.
 *
 * Each part leaves as soon as it is read, before anyone knows if the file still
 * is the one that the scan saw. When it is not, no version cites these parts.
 *
 * @param context The context of the cycle.
 * @param builder The batch under construction.
 * @param draft The version that records what the disk has.
 * @param localPath The path on this disk.
 * @returns Whether the file is as the scan saw it, or `paused` when it goes on
 *   later.
 *
 * @throws {RemoteError} When a request failed. What left is not sent again.
 */
async function takeLarge(
  context: SyncContext,
  builder: BatchBuilder,
  draft: Draft,
  localPath: string,
): Promise<"same" | "gone" | "paused" | "unreadable"> {
  const { state, vault } = context;
  const content = draft.content!;
  const ask = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work;
    } catch {
      throw new LostContent(false);
    }
  };
  let first: FileStat | null = null;
  const look = async (): Promise<FileStat> => {
    const stat = await ask(vault.stat(localPath));
    first ??= stat;
    if (stat?.size !== content.size || stat.mtime !== first?.mtime) {
      throw new LostContent(true);
    }
    return stat;
  };
  const hash = new RunningHash();
  // Every byte is read once, or the hash would not be the one of what leaves.
  let last: { at: number; bytes: Uint8Array } = {
    at: 0,
    bytes: new Uint8Array(),
  };
  let file: OpenFile | null = null;
  try {
    const before = await look();
    file = await ask(vault.open(localPath));
    if (file?.size !== content.size) {
      throw new LostContent(true);
    }
    const source = file;
    const chunks = await builder.add(draft.path, {
      hash: content.hash,
      size: content.size,
      read: async (at, length) => {
        await look();
        // The parts of an earlier attempt may start inside of the last piece.
        const known = last.bytes.subarray(at - last.at);
        if (length > known.length) {
          const rest = length - known.length;
          const bytes = await ask(source.read(at + known.length, rest));
          hash.add(bytes);
          last = { at, bytes: known.length > 0 ? concat(known, bytes) : bytes };
        }
        return last.bytes.subarray(at - last.at, at - last.at + length);
      },
      isSure: false,
    });
    await look();
    if (hash.end() !== content.hash) {
      throw new LostContent(true);
    }
    builder.placed.set(content.hash, chunks);
    const mtime = safeDate(context, before);
    if (draft.entry) {
      draft.entry.mtime = mtime;
    }
    if (mtime >= 0) {
      content.mtime = mtime;
    }
    return "same";
  } catch (error) {
    if (error instanceof TurnEnd) {
      return "paused";
    }
    if (!(error instanceof LostContent)) {
      throw error;
    }
    // The next scan must not trust the date of what it read before.
    await state.save([{ table: "hashes", key: localPath, value: undefined }]);
    return !error.isChanged && (await isFile(context, localPath, true))
      ? "unreadable"
      : "gone";
  } finally {
    await file?.close();
  }
}
