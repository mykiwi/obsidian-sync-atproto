import type {
  PendingItem,
  ReadySpan,
  RemoteWrite,
  StoredBlob,
} from "../contracts.js";
import { utf8 } from "../crypto/bytes.js";
import {
  type Change,
  type Chunk,
  type CommitBody,
  commitTime,
  MAX_BODY,
  MAX_CHANGES,
  type Part,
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
import type { Place } from "../history/journal.js";
import type { SyncContext } from "./context.js";
import { type Halt, type Outlet, passKey, sendLarge } from "./large.js";
import { PACK_MARGIN } from "./pieces.js";
import { type Draft, type ReservedKeys, toChange, type Unit } from "./plan.js";
import { isFile, readDisk } from "./scan.js";
import { setMeta } from "./state.js";
import { sizeReady } from "./uploads.js";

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
 * The room that the name of a part takes in the body of a commit.
 */
const AFTER_COST = 50;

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
   * The versions of a large file that did not leave as a whole, and why. Then
   * the batch is empty, except after a pause.
   */
  halted: { unit: Unit; why: Halt } | null;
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
   * @param hash The SHA-256 of the content.
   * @param bytes The content to store.
   * @returns The places it gets.
   */
  async add(hash: string, bytes: Uint8Array): Promise<Chunk[]> {
    const chunks: Chunk[] = [];
    const ready = this.builder.readySpans(hash);
    let at = 0;
    while (at < bytes.length) {
      const done = ready.find((span) => span.at === at);
      if (done) {
        chunks.push([done.packId, done.offset, done.length]);
        at += done.length;
        continue;
      }
      if (this.size >= this.builder.packSize) {
        await this.flush();
      }
      const next = Math.min(
        bytes.length,
        at + this.builder.packSize - this.size,
        ...ready.filter((span) => span.at > at).map((span) => span.at),
      );
      const length = next - at;
      this.parts.push(bytes.subarray(at, next));
      this.spans.push({ hash, at, offset: this.size, length });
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
    const content = new Uint8Array(this.size);
    let at = 0;
    for (const part of this.parts) {
      content.set(part, at);
      at += part.length;
    }
    await this.builder.store(this.packId, content, this.compress, this.spans);
    this.parts = [];
    this.spans = [];
    this.size = 0;
    this.packId = newPackId();
  }
}

/**
 * The construction of one batch.
 */
class BatchBuilder implements Outlet {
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
  readonly placed = new Map<string, Place>();

  /**
   * The contents that do not compress, and the ones that do.
   */
  private readonly series = {
    raw: new PackSeries(this, false),
    text: new PackSeries(this, true),
  };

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
    readonly onUploaded: BatchOptions["onUploaded"] = () => {},
  ) {
    this.packSize = asBlobs
      ? (context.state.get("packTarget") ?? PACK_TARGET) - PACK_MARGIN
      : RECORD_CONTENT;
  }

  /**
   * Find where a content already is.
   *
   * @param hash The SHA-256 of the content.
   * @returns The place, or `null` for a content to send.
   */
  locate(hash: string): Place | null {
    const { state } = this.context;
    return this.placed.get(hash) ?? state.journal.placeOf(hash, state.isUsable);
  }

  /**
   * Get the parts of a content that are already uploaded.
   *
   * The pieces of a large file do not count: the file could have another
   * content when they left.
   *
   * @param hash The SHA-256 of the content.
   * @returns The parts, each in its pack.
   */
  readySpans(hash: string): (ReadySpan & { packId: string })[] {
    if (!this.asBlobs) {
      return [];
    }
    return [...this.context.state.ready.values()].flatMap(({ packId, spans }) =>
      spans
        .filter((span) => span.hash === hash && span.digest === undefined)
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
      this.placed.set(hash, { chunks: [] });
    } else if (this.locate(hash) === null) {
      const series = isCompressible(path) ? this.series.text : this.series.raw;
      this.placed.set(hash, { chunks: await series.add(hash, bytes) });
    }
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
   * Seal the commit that holds some versions.
   *
   * @param key The key reserved for the commit.
   * @param drafts The versions to put in it.
   * @returns The record to create.
   */
  commit(key: string, drafts: Draft[]): Promise<RemoteWrite> {
    const changes = drafts.map((draft): Change => {
      const { content } = draft;
      return {
        ...toChange(draft),
        // The parts of a large content keep their own blobs.
        ...(content === null || content.size === 0
          ? {}
          : this.locate(content.hash)!),
      };
    });
    return this.seal(key, changes);
  }

  /**
   * Seal a commit, with the references of the blobs that its chunks need.
   *
   * @param key The commit key.
   * @param changes The changes that it holds.
   * @param part The part of a large content that it holds, if any.
   * @returns The record to create.
   */
  async seal(
    key: string,
    changes: Change[],
    part?: Part,
  ): Promise<RemoteWrite> {
    const { state, keys, device } = this.context;
    const blobs: StoredBlob[] = [];
    const blobPacks: Record<string, number> = {};
    for (const { chunks = [] } of [...changes, part ?? {}]) {
      for (const [packId] of chunks) {
        const blob =
          state.ready.get(packId)?.blob ?? state.journal.blobOf(packId);
        if (blob && blobPacks[packId] === undefined) {
          blobPacks[packId] = blobs.length;
          blobs.push(blob);
        }
      }
    }
    const body: CommitBody = {
      v: 1,
      device,
      at: commitTime(key),
      ...(blobs.length > 0 ? { blobPacks } : {}),
      ...(part ? { part } : {}),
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
 * @param partSize The size of the parts of a large content. They are not in the
 *   commit of the version, which only names the last one.
 * @returns The number of bytes.
 */
function cost(builder: BatchBuilder, draft: Draft, partSize: number): number {
  const { content } = draft;
  let room = utf8(JSON.stringify(toChange(draft))).length;
  if (content) {
    const place = builder.locate(content.hash);
    const inline = Math.min(content.size, partSize);
    const chunks =
      place?.chunks.length ?? Math.ceil(inline / builder.packSize) + 1;
    room += chunks * CHUNK_COST;
    if (place ? place.after !== undefined : content.size > partSize) {
      room += AFTER_COST;
    }
  }
  return room;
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
  const { state, uploads } = context;
  const sizes = newContents(
    new BatchBuilder(context, true),
    units.flatMap((unit) => [...unit.local, ...unit.computed]),
  );
  // Where the bytes that are not in a part start, for each content.
  const starts = new Map(
    [...sizes.keys()].map((hash) => [
      hash,
      uploads.find(hash, state.journal, state.isUsable)?.at ?? 0,
    ]),
  );
  const uploaded = sizeReady(
    state.ready.values(),
    (hash, at) => at >= (starts.get(hash) ?? Infinity),
  );
  return Math.max(0, sum(sizes.values()) - sum(starts.values()) - uploaded);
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
  let halted: Batch["halted"] = null;
  let spent = 0;
  let localCost = 0;
  let computedCost = 0;

  const costOf = (drafts: Draft[]): number =>
    sum(drafts.map((draft) => cost(builder, draft, context.partSize)));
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
    if (taken.length > 0 && hasParts(context, builder, unit.local)) {
      // The commits of its parts are later than the keys of this batch, which
      // has to leave first. The budget is not enough to say so: a rename takes
      // nothing of it.
      partial = true;
      break;
    }
    const before =
      spent + sum(newContents(builder, [...unit.local, ...later]).values());
    const lastTime = context.state.get("lastTime");
    const read = await takeLocal(
      context,
      builder,
      unit.local,
      budget - spent,
      options.keys.local,
    );
    if (typeof read === "object" && "why" in read) {
      partial = true;
      halted = { unit, why: read.why };
      break;
    }
    if (read === "gone" || typeof read === "object") {
      partial = true;
      if (read === "gone") {
        gone.push(unit);
      } else {
        unreadable.push(read);
      }
      if (context.state.get("lastTime") !== lastTime) {
        // A part left before the file changed: the keys are too old.
        break;
      }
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
    const late = [...unit.local, ...later]
      .map(({ content }) => content && builder.locate(content.hash)?.after)
      .find((after) => after && after >= options.keys.local);
    if (late) {
      // A device whose clock is ahead sent this content: a version always comes
      // after the parts that it names.
      partial = true;
      if (taken.length === 0) {
        await passKey(context, late);
        halted = { unit, why: "replan" };
      }
      break;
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
    halted,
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
 * @param key The commit key reserved for these versions.
 * @returns Whether the files are as the scan saw them, why a large one did not
 *   leave as a whole, or the one that cannot be read.
 */
async function takeLocal(
  context: SyncContext,
  builder: BatchBuilder,
  drafts: Draft[],
  room: number,
  key: string,
): Promise<
  "same" | "changed" | "gone" | { why: Halt } | Batch["unreadable"][number]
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
      const sent = await sendLarge(context, builder, draft, localPath, key);
      if (sent === "unreadable") {
        return { file: draft.file, localPath };
      }
      if (typeof sent === "string") {
        return sent === "gone" ? sent : { why: sent };
      }
      builder.placed.set(content.hash, sent);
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
 * Determine if some versions hold a large file with parts to send.
 *
 * @param context The context of the cycle.
 * @param builder The batch under construction.
 * @param drafts The versions that record what the disk has.
 * @returns Whether other commits have to leave before the one of the versions.
 */
function hasParts(
  { wholeLimit, partSize }: SyncContext,
  builder: BatchBuilder,
  drafts: Draft[],
): boolean {
  return drafts.some(
    ({ content }) =>
      content?.source.kind === "disk" &&
      content.size > Math.max(wholeLimit, partSize) &&
      builder.locate(content.hash) === null,
  );
}
