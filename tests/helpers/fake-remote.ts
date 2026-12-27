import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type {
  Collection,
  OpsPage,
  Page,
  RecordId,
  RemoteCommit,
  RemoteHead,
  RemoteKeyring,
  RemoteOp,
  RemoteStore,
  RemoteWrite,
  StoredBlob,
} from "../../src/core/contracts.js";
import {
  generationMarker,
  type KeyringRecord,
} from "../../src/core/format/keyring.js";
import { SPACE_NSID } from "../../src/core/format/nsid.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import {
  COLLECTION_NSIDS,
  RecordSetHash,
} from "../../src/core/remote/record-set.js";
import { cidOf } from "./cid.js";
import { around, type Hook } from "./hook.js";

/**
 * The account that owns the vault. Only its length matters, in request sizes.
 */
const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";

/**
 * The Space of the vault. Only its length matters, in request sizes.
 */
const SPACE = `at:space/${DID}/${SPACE_NSID}/vault`;

/**
 * The most writes that one batch may hold.
 */
const MAX_WRITES = 200;

/**
 * The largest JSON body of a write request, in bytes.
 */
const MAX_JSON = 1_000_000;

/**
 * The largest blob of a server with the default settings, in bytes.
 */
const DEFAULT_BLOB_LIMIT = 5 * 1024 * 1024;

/**
 * The number of commits in a page that carries their values.
 */
const COMMITS_PAGE = 20;

/**
 * The number of items in a page without values.
 */
const LIST_PAGE = 1000;

/**
 * The alphabet of revisions: its order is also the order of its characters.
 */
const TID_ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";

/**
 * The first bytes of a JPEG image.
 */
const JPEG = [0xff, 0xd8, 0xff];

/**
 * A record as it is stored, without its collection.
 */
type RecordValue =
  | { collection: "commit"; body: Uint8Array; blobs: StoredBlob[] }
  | { collection: "pack"; data: Uint8Array }
  | { collection: "keyring"; record: KeyringRecord };

/**
 * A record on the server.
 */
interface StoredRecord {
  /**
   * The content identifier.
   */
  cid: string;

  /**
   * The content. It is replaced as a whole, and never modified.
   */
  value: RecordValue;
}

/**
 * A blob on the server.
 */
interface BlobRow {
  /**
   * The content, or `null` when the host lost it.
   */
  bytes: Uint8Array | null;

  /**
   * The reference that a record has to cite exactly.
   */
  ref: StoredBlob;

  /**
   * Indicates if a record cited the blob, which makes it permanent.
   */
  permanent: boolean;

  /**
   * Indicates if the blob is left out of the listings.
   */
  unlisted: boolean;
}

/**
 * An operation of the log, with its position.
 */
interface LoggedOp extends RemoteOp {
  /**
   * The revision that the operation belongs to.
   */
  rev: string;

  /**
   * The rank of the operation in its batch.
   */
  idx: number;
}

/**
 * A write that a batch carries out.
 */
interface PreparedWrite {
  /**
   * The nature of the write.
   */
  action: "create" | "update";

  /**
   * The record key.
   */
  key: string;

  /**
   * The content to store.
   */
  value: RecordValue;
}

/**
 * The settings of a fake server.
 */
export interface FakeServerOptions {
  /**
   * The clock of the server, which gives the revisions.
   */
  now?: () => number;

  /**
   * The largest blob that the server accepts, in bytes.
   */
  blobLimit?: number;

  /**
   * The most items in a page, for tests that want many short pages.
   */
  pageSize?: number;
}

/**
 * Give the error of a refused request.
 *
 * @param kind The class of the error.
 * @param code The code that the server answers.
 * @param status The HTTP status.
 * @returns The error to throw.
 */
function refusal(
  kind: "exists" | "blob-missing" | "too-large" | "request",
  code: string,
  status = 400,
): RemoteError {
  return new RemoteError(kind, code, { status });
}

/**
 * Copy a value, bytes included, as a trip over the network does.
 *
 * @template T The copied value.
 *
 * @param value The value to copy.
 * @returns A value that shares nothing with the original.
 */
function copy<T>(value: T): T {
  if (value instanceof Uint8Array) {
    return value.slice() as T;
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => copy(item)) as T;
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, copy(item)]),
    ) as T;
  }
  return value;
}

/**
 * Give the record that travels for a value.
 *
 * @param value The stored value.
 * @returns The record, with its type.
 */
function recordOf(value: RecordValue): Record<string, unknown> {
  const $type = COLLECTION_NSIDS[value.collection];
  switch (value.collection) {
    case "commit":
      return {
        $type,
        v: 1,
        body: value.body,
        blobs: value.blobs.map((blob) => ({
          $type: "blob",
          ref: { $link: blob.cid },
          mimeType: blob.mimeType,
          size: blob.size,
        })),
      };
    case "pack":
      return { $type, v: 1, data: value.data };
    case "keyring":
      return { $type, ...value.record };
  }
}

/**
 * Serialize a value, with the hash of each byte string in place of its bytes.
 *
 * The names of an object are sorted, so that two equal records have the same
 * identifier whatever the order in which they were built.
 *
 * @param value The value to serialize.
 * @returns The text, and the number of bytes that the real JSON would take.
 */
function serialize(value: unknown): { text: string; size: number } {
  let difference = 0;
  const walk = (item: unknown): unknown => {
    if (item instanceof Uint8Array) {
      const hash = bytesToHex(sha256(item));
      // Bytes travel as base64 without padding.
      difference += Math.ceil((item.length * 4) / 3) - hash.length;
      return { $bytes: hash };
    }
    if (Array.isArray(item)) {
      return item.map(walk);
    }
    if (typeof item === "object" && item !== null) {
      return Object.fromEntries(
        Object.entries(item)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([name, inner]) => [name, walk(inner)]),
      );
    }
    return item;
  };
  const text = JSON.stringify(walk(value));
  return {
    text,
    size: new TextEncoder().encode(text).length + difference,
  };
}

/**
 * Give the media type that the server guesses from the content of a blob.
 *
 * @param bytes The blob content.
 * @returns The media type.
 */
function guessType(bytes: Uint8Array): string {
  return JPEG.every((byte, at) => bytes[at] === byte)
    ? "image/jpeg"
    : "application/octet-stream";
}

/**
 * Write a number as a revision.
 *
 * @param value The number, on 64 bits.
 * @returns The 13 characters.
 */
function encodeTid(value: bigint): string {
  let out = "";
  for (let shift = 60n; shift >= 0n; shift -= 5n) {
    out += TID_ALPHABET.charAt(Number((value >> shift) & 31n));
  }
  return out;
}

/**
 * Read the number that a revision stands for.
 *
 * @param rev The 13 characters.
 * @returns The number.
 */
function decodeTid(rev: string): bigint {
  let value = 0n;
  for (const char of rev) {
    value = (value << 5n) | BigInt(TID_ALPHABET.indexOf(char));
  }
  return value;
}

/**
 * Split items in a page and the position of the next one.
 *
 * A full page always announces another one, which may then be empty.
 *
 * @template T The listed items.
 *
 * @param rest The items that follow the previous page.
 * @param limit The size of a full page.
 * @param positionOf Gives the position of the last item of a page.
 * @returns At most `limit` items, and where the next ones start.
 */
function pageOf<T>(
  rest: T[],
  limit: number,
  positionOf: (item: T) => string,
): Page<T> {
  const items = rest.slice(0, limit);
  const last = items[items.length - 1];
  return {
    items,
    cursor:
      last !== undefined && items.length === limit ? positionOf(last) : null,
  };
}

/**
 * Find where the keys smaller than a given one start.
 *
 * @param keys The keys, from the greatest to the smallest.
 * @param key The key to look for, which may be gone.
 * @returns The rank of the first smaller key.
 */
function firstBelow(keys: string[], key: string): number {
  let low = 0;
  let high = keys.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((keys[middle] as string) < key) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return low;
}

/**
 * A server in memory, with the rules of the reference PDS.
 *
 * One server holds one vault. Every device has its own `connect()`.
 */
export class FakeServer {
  /**
   * The number of write calls that were accepted, each with its revision.
   */
  writes = 0;

  /**
   * The number of blobs that were accepted.
   */
  uploads = 0;

  /**
   * The names of the methods that reached the server, refused ones included.
   */
  readonly requests: string[] = [];

  /**
   * The current revision, or `null` before the first write.
   */
  private rev: string | null = null;

  /**
   * The records, by collection and key.
   */
  private records = new Map<string, StoredRecord>();

  /**
   * The blobs, by content identifier.
   */
  private blobs = new Map<string, BlobRow>();

  /**
   * The number of commits that cite each blob.
   */
  private citations = new Map<string, number>();

  /**
   * The keys of each collection, greatest first, until a write changes them.
   */
  private readonly sorted = new Map<Collection, string[]>();

  /**
   * The operation log, oldest first.
   */
  private log: LoggedOp[] = [];

  /**
   * The hash of the current records.
   */
  private set = new RecordSetHash();

  /**
   * The failures that the next requests meet.
   */
  private readonly failures: { error: Error; method: string | undefined }[] =
    [];

  /**
   * Indicates if the owner deleted the Space.
   */
  private deleted = false;

  /**
   * The settings.
   */
  private readonly options: FakeServerOptions;

  /**
   * Create a new FakeServer instance.
   *
   * @param options The settings to use.
   */
  constructor(options: FakeServerOptions = {}) {
    this.options = options;
  }

  /**
   * Connect a device.
   *
   * @param hook The hook to call around every method of this device.
   * @returns The store, as this device sees it.
   */
  connect(hook?: Hook): RemoteStore {
    return new FakeRemote(this, hook);
  }

  // --- Test controls ---------------------------------------------------------

  /**
   * Make a coming request fail, before it has any effect.
   *
   * @param error The error to answer with.
   * @param method The method to refuse, or any when absent.
   */
  failNext(error: Error, method?: string): void {
    this.failures.push({ error, method });
  }

  /**
   * Lose a record, as a host that imports an incomplete copy does.
   *
   * The revision moves, and the whole operation log is lost with it.
   *
   * @param collection The collection to look in.
   * @param key The key that names the record.
   *
   * @throws {Error} When there is no such record.
   */
  dropRecord(collection: Collection, key: string): void {
    this.demand(collection, key);
    this.store(collection, key, null);
    this.reimported();
  }

  /**
   * Replace the bytes of a record, without any trace in the log.
   *
   * The revision moves, and the whole operation log is lost with it.
   *
   * @param collection The collection to look in.
   * @param key The key that names the record.
   * @param bytes The commit body, the pack content or the keyring metadata.
   *
   * @throws {Error} When there is no such record.
   */
  alterRecord(collection: Collection, key: string, bytes: Uint8Array): void {
    const { value } = this.demand(collection, key);
    const content = bytes.slice();
    switch (value.collection) {
      case "commit":
        this.store(collection, key, { ...value, body: content });
        break;
      case "pack":
        this.store(collection, key, { ...value, data: content });
        break;
      case "keyring":
        this.store(collection, key, {
          ...value,
          record: { ...value.record, info: content },
        });
        break;
    }
    this.reimported();
  }

  /**
   * Delete a record the regular way, as another app of the account can.
   *
   * @param collection The collection to look in.
   * @param key The key that names the record.
   *
   * @throws {Error} When there is no such record.
   */
  deleteRecord(collection: Collection, key: string): void {
    const { cid } = this.demand(collection, key);
    const rev = this.nextRev();
    this.store(collection, key, null);
    this.log.push({ rev, idx: 0, collection, key, cid: null, prev: cid });
    this.rev = rev;
  }

  /**
   * Lose the content of a blob.
   *
   * A blob that no record cites is forgotten, so that citing it fails. The
   * reference server goes on listing a cited blob whose content is lost.
   *
   * @param cid The content identifier of the blob.
   * @param listed Whether a cited blob stays in the listings.
   *
   * @throws {Error} When there is no such blob.
   */
  dropBlob(cid: string, listed = true): void {
    const blob = this.blobs.get(cid);
    if (!blob) {
      throw new Error(`No such blob: ${cid}`);
    }
    if (blob.permanent) {
      blob.bytes = null;
      blob.unlisted = !listed;
    } else {
      this.blobs.delete(cid);
    }
  }

  /**
   * Damage the content of a blob that a record cites.
   *
   * @param cid The content identifier of the blob.
   *
   * @throws {Error} When no record cites such a blob.
   */
  alterBlob(cid: string): void {
    const blob = this.blobs.get(cid);
    if (!blob?.permanent) {
      throw new Error(`No such blob: ${cid}`);
    }
    // The client notices it, and gives nothing in place of the content.
    blob.bytes = new Uint8Array(0);
  }

  /**
   * Delete the Space, as its owner can from another app.
   */
  deleteSpace(): void {
    this.deleted = true;
    this.rev = null;
    this.records = new Map();
    this.blobs = new Map();
    this.citations = new Map();
    this.sorted.clear();
    this.log = [];
    this.set = new RecordSetHash();
  }

  /**
   * Take a copy of the whole server.
   *
   * @returns A function that puts the copy back, its old revision included.
   */
  backup(): () => void {
    const { rev, deleted } = this;
    const records = new Map(this.records);
    const blobs = [...this.blobs].map(
      ([cid, blob]) => [cid, { ...blob }] as const,
    );
    const citations = new Map(this.citations);
    const log = [...this.log];
    const set = this.set.state();
    return () => {
      this.rev = rev;
      this.deleted = deleted;
      this.records = new Map(records);
      this.blobs = new Map(blobs.map(([cid, blob]) => [cid, { ...blob }]));
      this.citations = new Map(citations);
      this.sorted.clear();
      this.log = [...log];
      this.set = new RecordSetHash(set);
    };
  }

  // --- Requests --------------------------------------------------------------

  /**
   * Note a request, and refuse it when a failure was asked for.
   *
   * @param method The method that the device called.
   *
   * @throws {Error} When a failure was asked for this request.
   */
  receive(method: string): void {
    this.requests.push(method);
    const at = this.failures.findIndex(
      (failure) => failure.method === undefined || failure.method === method,
    );
    const failure = this.failures[at];
    if (failure) {
      this.failures.splice(at, 1);
      throw failure.error;
    }
  }

  /**
   * Get the current head.
   *
   * @returns The head, or `null` when nothing was ever written.
   */
  head(): RemoteHead | null {
    return this.rev === null
      ? null
      : { rev: this.rev, data: this.set.digest() };
  }

  /**
   * List the operations that follow a revision.
   *
   * @param since The revision to start after, or `null` for the whole log.
   * @param cursor The position given by the previous page.
   * @returns The page, which may end in the middle of a batch.
   *
   * @throws {RemoteError} When a position is invalid.
   */
  ops(since: string | null, cursor: string | undefined): OpsPage {
    // The head of a repository without any write has an empty revision.
    const start = since || null;
    if (start !== null && !/^[2-7a-z]{13}$/.test(start)) {
      throw refusal("request", "InvalidRequest");
    }
    const position =
      cursor === undefined ? null : /^([2-7a-z]{13})\/(\d+)$/.exec(cursor);
    if (cursor !== undefined && !position) {
      throw refusal("request", "InvalidCursor");
    }
    const head = this.head() ?? { rev: "", data: this.set.digest() };
    const [, rev = "", idx = ""] = position ?? [];
    const rest = this.log.filter((op) =>
      position && (start === null || rev > start)
        ? op.rev > rev || (op.rev === rev && op.idx > Number(idx))
        : start === null || op.rev > start,
    );
    const page = pageOf(
      rest,
      this.options.pageSize ?? LIST_PAGE,
      (op) => `${op.rev}/${op.idx}`,
    );
    return {
      ops: page.items.map(({ collection, key, cid, prev }) => ({
        collection,
        key,
        cid,
        prev,
      })),
      cursor: page.cursor,
      head,
    };
  }

  /**
   * List the records of a collection, from the greatest key to the smallest.
   *
   * @param collection The collection to list.
   * @param limit The size of a page when the test gives none.
   * @param cursor The position given by the previous page.
   * @returns The page of records.
   *
   * @throws {RemoteError} When the position is invalid.
   */
  list(
    collection: Collection,
    limit: number,
    cursor: string | undefined,
  ): Page<StoredRecord & { key: string }> {
    const prefix = `${SPACE}/${COLLECTION_NSIDS[collection]}/`;
    if (cursor !== undefined && !cursor.startsWith(prefix)) {
      throw refusal("request", "InvalidCursor");
    }
    const keys = this.sortedKeys(collection);
    const start =
      cursor === undefined ? 0 : firstBelow(keys, cursor.slice(prefix.length));
    const size = Math.min(limit, this.options.pageSize ?? limit);
    const page = pageOf(
      keys.slice(start, start + size),
      size,
      (key) => `${prefix}${key}`,
    );
    return {
      items: page.items.map((key) => ({
        key,
        ...this.demand(collection, key),
      })),
      cursor: page.cursor,
    };
  }

  /**
   * Read a record.
   *
   * @param collection The collection to look in.
   * @param key The key that names the record.
   * @returns The record, or `null` when it does not exist.
   */
  get(collection: Collection, key: string): StoredRecord | null {
    return this.records.get(`${collection}/${key}`) ?? null;
  }

  /**
   * List the blobs that the records cite, in the order of their identifiers.
   *
   * @param cursor The position given by the previous page.
   * @returns The page of content identifiers.
   */
  citedBlobs(cursor: string | undefined): Page<string> {
    const rest = [...this.citations.keys()]
      .filter(
        (cid) =>
          !this.blobs.get(cid)?.unlisted &&
          (cursor === undefined || cid > cursor),
      )
      .sort();
    return pageOf(rest, this.options.pageSize ?? LIST_PAGE, (cid) => cid);
  }

  /**
   * Read a blob.
   *
   * @param cid The content identifier of the blob.
   * @returns The content, or `null` when it is lost or when no record cites it.
   */
  blob(cid: string): Uint8Array | null {
    return this.citations.has(cid)
      ? (this.blobs.get(cid)?.bytes?.slice() ?? null)
      : null;
  }

  /**
   * Keep an uploaded blob until a record cites it.
   *
   * @param bytes The blob content.
   * @returns The reference to cite.
   *
   * @throws {RemoteError} When the blob is over the limit.
   */
  upload(bytes: Uint8Array): StoredBlob {
    if (bytes.length > this.blobLimit()) {
      throw refusal("too-large", "PayloadTooLarge", 413);
    }
    const cid = cidOf("raw", bytes);
    const ref = { cid, mimeType: guessType(bytes), size: bytes.length };
    // The server never stores a permanent blob again, even a lost one.
    if (!this.blobs.get(cid)?.permanent) {
      this.blobs.set(cid, { bytes, ref, permanent: false, unlisted: false });
    }
    this.uploads += 1;
    return { ...ref };
  }

  /**
   * Get the largest blob that the server accepts.
   *
   * @returns The size in bytes.
   */
  blobLimit(): number {
    return this.options.blobLimit ?? DEFAULT_BLOB_LIMIT;
  }

  /**
   * Carry out a batch: all of its writes under one revision, or none.
   *
   * @param writes The writes to carry out.
   * @returns The content identifiers, in the order of the writes.
   *
   * @throws {RemoteError} When any write is refused.
   */
  apply(writes: PreparedWrite[]): string[] {
    const body = writes.map(({ action, key, value }) => ({
      $type: `com.atproto.space.applyWrites#${action}`,
      collection: COLLECTION_NSIDS[value.collection],
      rkey: key,
      value: recordOf(value),
    }));
    // The server refuses a body from its length, before it reads the content.
    if (serialize({ space: SPACE, repo: DID, writes: body }).size > MAX_JSON) {
      throw refusal("too-large", "PayloadTooLargeError", 413);
    }
    if (writes.length > MAX_WRITES) {
      throw refusal("request", "InvalidRequest");
    }
    if (writes.some(({ key }) => !/^[\w~.:-]{1,512}$/.test(key))) {
      throw refusal("request", "InvalidRequest");
    }
    if (writes.length === 0) {
      return [];
    }
    if (this.deleted) {
      throw new RemoteError("stopped", "SpaceNotFound", {
        status: 400,
        reason: "vault-missing",
      });
    }
    this.checkKeys(writes);
    this.checkBlobs(writes);
    const rev = this.nextRev();
    const cids = writes.map(({ key, value }, idx) => {
      const { collection } = value;
      const prev = this.get(collection, key)?.cid ?? null;
      const cid = this.store(collection, key, value);
      this.log.push({ rev, idx, collection, key, cid, prev });
      return cid;
    });
    this.rev = rev;
    this.writes += 1;
    return cids;
  }

  // --- Internals -------------------------------------------------------------

  /**
   * Check that every creation is on a free key, and every update on a taken one.
   *
   * @param writes The writes to check.
   *
   * @throws {RemoteError} When one of them does not fit.
   */
  private checkKeys(writes: PreparedWrite[]): void {
    const created = new Set<string>();
    for (const { action, key, value } of writes) {
      const path = `${value.collection}/${key}`;
      const taken = this.records.has(path) || created.has(path);
      if (action === "create" && taken) {
        throw refusal("exists", "RecordAlreadyExists");
      }
      if (action === "update" && !taken) {
        throw refusal("request", "RecordNotFound");
      }
      created.add(path);
    }
  }

  /**
   * Check that every cited blob was uploaded, and is cited as it was received.
   *
   * @param writes The writes to check.
   *
   * @throws {RemoteError} When one of the blobs is unknown or different.
   */
  private checkBlobs(writes: PreparedWrite[]): void {
    for (const { value } of writes) {
      for (const cited of value.collection === "commit" ? value.blobs : []) {
        const blob = this.blobs.get(cited.cid);
        if (!blob) {
          throw refusal("blob-missing", "BlobNotFound");
        }
        // The server compares the reference on the first citation only.
        if (!blob.permanent && blob.ref.mimeType !== cited.mimeType) {
          throw refusal("request", "InvalidMimeType");
        }
        if (!blob.permanent && blob.ref.size !== cited.size) {
          throw refusal("request", "InvalidSize");
        }
      }
    }
  }

  /**
   * Set, replace or remove a record, with its hash and its blobs.
   *
   * @param collection The collection to look in.
   * @param key The key that names the record.
   * @param value The new content, or `null` to remove the record.
   * @returns The new content identifier, empty for a removal.
   */
  private store(
    collection: Collection,
    key: string,
    value: RecordValue | null,
  ): string {
    const path = `${collection}/${key}`;
    const old = this.records.get(path);
    if (old) {
      this.set.remove(collection, key, old.cid);
      this.records.delete(path);
    }
    if (!old !== !value) {
      this.sorted.delete(collection);
    }
    let cid = "";
    if (value) {
      const { text } = serialize(recordOf(value));
      cid = cidOf("record", new TextEncoder().encode(text));
      this.set.add(collection, key, cid);
      this.records.set(path, { cid, value });
      this.cite(value, 1);
    }
    if (old) {
      this.cite(old.value, -1);
    }
    return cid;
  }

  /**
   * Count the blobs that a record cites, or stops citing.
   *
   * The first citation makes a blob permanent, the end of the last one deletes
   * it.
   *
   * @param value The content of the record.
   * @param change The change of each count, `1` or `-1`.
   */
  private cite(value: RecordValue, change: 1 | -1): void {
    const cids =
      value.collection === "commit" ? value.blobs.map((blob) => blob.cid) : [];
    for (const cid of new Set(cids)) {
      const count = (this.citations.get(cid) ?? 0) + change;
      const blob = this.blobs.get(cid);
      if (count === 0) {
        this.citations.delete(cid);
        this.blobs.delete(cid);
      } else {
        this.citations.set(cid, count);
        if (blob) {
          blob.permanent = true;
        }
      }
    }
  }

  /**
   * Get the keys of a collection, from the greatest to the smallest.
   *
   * @param collection The collection to look at.
   * @returns The keys, in the order of the listings.
   */
  private sortedKeys(collection: Collection): string[] {
    let keys = this.sorted.get(collection);
    if (!keys) {
      const prefix = `${collection}/`;
      keys = [...this.records.keys()]
        .filter((path) => path.startsWith(prefix))
        .map((path) => path.slice(prefix.length))
        .sort()
        .reverse();
      this.sorted.set(collection, keys);
    }
    return keys;
  }

  /**
   * Get a record that a test wants to act on.
   *
   * @param collection The collection to look in.
   * @param key The key that names the record.
   * @returns The record.
   *
   * @throws {Error} When there is no such record.
   */
  private demand(collection: Collection, key: string): StoredRecord {
    const record = this.get(collection, key);
    if (!record) {
      throw new Error(`No such record: ${collection}/${key}`);
    }
    return record;
  }

  /**
   * Move the revision and forget the log, as an import of the repository does.
   */
  private reimported(): void {
    this.log = [];
    this.rev = this.nextRev();
  }

  /**
   * Get a revision greater than the current one.
   *
   * @returns The revision, from the clock unless the clock went back.
   */
  private nextRev(): string {
    const now = this.options.now?.() ?? Date.now();
    const fromClock = BigInt(Math.floor(now)) * 1000n * 1024n;
    const after = this.rev === null ? 0n : decodeTid(this.rev) + 1n;
    return encodeTid(fromClock > after ? fromClock : after);
  }
}

/**
 * The connection of one device to a fake server.
 */
class FakeRemote implements RemoteStore {
  /**
   * Create a new FakeRemote instance.
   *
   * @param server The server that all the devices share.
   * @param hook The hook to call around every method.
   */
  constructor(
    private readonly server: FakeServer,
    private readonly hook: Hook | undefined,
  ) {}

  /**
   * Get the current head.
   *
   * @returns The head, or `null` when nothing was ever written.
   */
  getHead(): Promise<RemoteHead | null> {
    return this.call("getHead", () => this.server.head());
  }

  /**
   * List the operations that follow a revision.
   *
   * @param since The revision to start after, or `null` for the whole log.
   * @param cursor The position given by the previous page.
   * @returns The page of operations.
   */
  listOps(since: string | null, cursor?: string): Promise<OpsPage> {
    return this.call("listOps", () => this.server.ops(since, cursor));
  }

  /**
   * List the keys of a collection.
   *
   * @param collection The collection to list.
   * @param cursor The position given by the previous page.
   * @returns The page of keys.
   */
  listKeys(collection: Collection, cursor?: string): Promise<Page<RecordId>> {
    return this.call("listKeys", () => {
      const page = this.server.list(collection, LIST_PAGE, cursor);
      return {
        items: page.items.map(({ key, cid }) => ({ key, cid })),
        cursor: page.cursor,
      };
    });
  }

  /**
   * List the commits with their values.
   *
   * @param cursor The position given by the previous page.
   * @returns The page of commits.
   */
  listCommits(cursor?: string): Promise<Page<RemoteCommit>> {
    return this.call("listCommits", () => {
      const page = this.server.list("commit", COMMITS_PAGE, cursor);
      return {
        items: page.items.flatMap(({ key, cid, value }) =>
          value.collection === "commit"
            ? [{ key, cid, body: value.body, blobs: value.blobs }]
            : [],
        ),
        cursor: page.cursor,
      };
    });
  }

  /**
   * Read a commit.
   *
   * @param key The commit to look for.
   * @returns The commit, or `null` when it does not exist.
   */
  getCommit(key: string): Promise<RemoteCommit | null> {
    return this.call("getCommit", () => {
      const record = this.server.get("commit", key);
      return record?.value.collection === "commit"
        ? {
            key,
            cid: record.cid,
            body: record.value.body,
            blobs: record.value.blobs,
          }
        : null;
    });
  }

  /**
   * Read a pack stored as a record.
   *
   * @param packId The pack identifier.
   * @returns The sealed envelope, or `null` when it does not exist.
   */
  getPack(packId: string): Promise<Uint8Array | null> {
    return this.call("getPack", () => {
      const value = this.server.get("pack", packId)?.value;
      return value?.collection === "pack" ? value.data : null;
    });
  }

  /**
   * Read a blob.
   *
   * @param blob The reference found in a commit.
   * @returns The blob bytes, or `null` when it does not exist.
   */
  getBlob(blob: StoredBlob): Promise<Uint8Array | null> {
    return this.call("getBlob", () => this.server.blob(blob.cid));
  }

  /**
   * List the blobs that the records cite.
   *
   * @param cursor The position given by the previous page.
   * @returns The page of content identifiers.
   */
  listBlobs(cursor?: string): Promise<Page<string>> {
    return this.call("listBlobs", () => this.server.citedBlobs(cursor));
  }

  /**
   * Upload a blob.
   *
   * @param bytes The blob content.
   * @returns The reference to cite in a commit.
   */
  uploadBlob(bytes: Uint8Array): Promise<StoredBlob> {
    const sent = bytes.slice();
    return this.call("uploadBlob", () => this.server.upload(sent));
  }

  /**
   * Create records in one atomic batch.
   *
   * @param writes The records to create.
   * @returns The content identifiers, in the order of the writes.
   */
  applyWrites(writes: RemoteWrite[]): Promise<string[]> {
    const sent = writes.map((write): PreparedWrite => {
      const { key, ...value } = copy(write);
      return { action: "create", key, value };
    });
    return this.call("applyWrites", () => this.server.apply(sent));
  }

  /**
   * Read the keyring.
   *
   * @returns The keyring, or `null` when it does not exist.
   */
  getKeyring(): Promise<RemoteKeyring | null> {
    return this.call("getKeyring", () => {
      const stored = this.server.get("keyring", "self");
      return stored?.value.collection === "keyring"
        ? { cid: stored.cid, record: stored.value.record }
        : null;
    });
  }

  /**
   * Store the first keyring of the vault.
   *
   * @param record The keyring to store.
   * @param leaving The generation left behind, whose marker is also created.
   */
  async createKeyring(record: KeyringRecord, leaving?: number): Promise<void> {
    const sent = this.keyringWrites("create", record, leaving);
    await this.call("createKeyring", () => this.server.apply(sent));
  }

  /**
   * Replace the keyring, unless another device left the same generation.
   *
   * @param record The keyring to store.
   * @param leaving The generation left behind, whose marker is created.
   */
  async replaceKeyring(record: KeyringRecord, leaving: number): Promise<void> {
    const sent = this.keyringWrites("update", record, leaving);
    await this.call("replaceKeyring", () => this.server.apply(sent));
  }

  /**
   * Get the largest blob that the server accepts.
   *
   * @returns The size in bytes.
   */
  getBlobLimit(): Promise<number> {
    return this.call("getBlobLimit", () => this.server.blobLimit());
  }

  /**
   * Prepare the batch that stores a keyring.
   *
   * @param action The nature of the write of the keyring itself.
   * @param record The keyring to store.
   * @param leaving The generation left behind, if any.
   * @returns The writes, the marker first.
   */
  private keyringWrites(
    action: "create" | "update",
    record: KeyringRecord,
    leaving: number | undefined,
  ): PreparedWrite[] {
    const writes: PreparedWrite[] = [
      {
        action,
        key: "self",
        value: { collection: "keyring", record: copy(record) },
      },
    ];
    if (leaving !== undefined) {
      // The marker holds nothing that could open the vault.
      const marker: KeyringRecord = {
        v: record.v,
        keyId: record.keyId.slice(),
        slots: [],
        info: new Uint8Array(0),
      };
      writes.unshift({
        action: "create",
        key: generationMarker(leaving),
        value: { collection: "keyring", record: marker },
      });
    }
    return writes;
  }

  /**
   * Send a request to the server.
   *
   * @template T The answer.
   *
   * @param method The method to announce.
   * @param effect What the server does. It runs without any interruption.
   * @returns A copy of the answer.
   */
  private call<T>(method: string, effect: () => T): Promise<T> {
    return around(this.hook, method, () => {
      this.server.receive(method);
      return copy(effect());
    });
  }
}
