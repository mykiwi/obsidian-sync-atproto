import {
  type BlobRef,
  type Client,
  type DidString,
  getBlobCidString,
  getBlobMime,
  getBlobSize,
  isTypedBlobRef,
  l,
  parseCid,
  XrpcResponseError,
} from "@atproto/lex";
import {
  type SpaceClient,
  SpaceRepoVerificationError,
  type SpaceWriteOperationHelper,
} from "@atproto/lex-space";
import { software } from "../lexicons/index.js";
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
} from "../contracts.js";
import { hex } from "../crypto/bytes.js";
import { generationMarker, type KeyringRecord } from "../format/keyring.js";
import { type Budget, RemoteError, toRemoteError } from "./errors.js";
import { COLLECTION_NSIDS, RecordSetHash } from "./record-set.js";

/**
 * The type of the vault Space.
 */
export type VaultSpace = typeof software.mk.obsidian.space.main;

/**
 * What a remote store needs to reach a vault.
 */
export interface SpaceStoreOptions {
  /**
   * The opened Space.
   */
  space: SpaceClient<VaultSpace>;

  /**
   * The client of the same account, for what is not part of a Space.
   */
  client: Client;

  /**
   * The account whose repository holds the vault.
   */
  did: DidString;

  /**
   * The clock, in milliseconds.
   */
  now?: () => number;
}

/**
 * One write of a batch, as the Space client wants it.
 */
type Operation = SpaceWriteOperationHelper.Operation;

/**
 * The builder that checks each write against its lexicon.
 */
type Writer = SpaceWriteOperationHelper<VaultSpace>;

/**
 * The key of the only keyring that counts.
 */
const KEYRING_KEY = "self";

/**
 * The largest page that the server gives.
 */
const PAGE = 1000;

/**
 * The size of a page of commits, whose values may weigh 256 KiB each.
 */
const COMMIT_PAGE = 20;

/**
 * The points that the server counts for a creation.
 */
const CREATE_COST = 3;

/**
 * The points that the server counts for an update.
 */
const UPDATE_COST = 2;

/**
 * The blob limit of a server that does not announce one, in bytes.
 */
const DEFAULT_BLOB_LIMIT = 5 * 1024 * 1024;

/**
 * The time windows of the limits that count each family, in seconds.
 *
 * A response only describes the limit that is the closest to its end, which
 * may be the one on every request: the window tells which one it is.
 */
const WINDOWS: Record<Budget, number[]> = {
  blobs: [86_400],
  writes: [3600, 86_400],
  other: [300],
};

/**
 * The part of the server description that matters here.
 */
const describeServer = l.query(
  "com.atproto.server.describeServer",
  l.params({}),
  l.jsonPayload({ blobUploadLimit: l.optional(l.integer()) }),
);

/**
 * What the server last said of a budget.
 */
interface BudgetState {
  /**
   * The points left.
   */
  remaining: number;

  /**
   * When the budget is full again, in milliseconds.
   */
  until: number;
}

/**
 * Get the bytes of a field that anyone could have written.
 *
 * @param value The value of the field.
 * @returns The bytes, empty when the field holds something else.
 */
function bytesOf(value: unknown): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(0);
}

/**
 * Convert the blob reference of a record into its stored form.
 *
 * @param ref The reference as the server gives it.
 * @returns The stored form.
 */
function toStored(ref: BlobRef): StoredBlob {
  return {
    cid: getBlobCidString(ref),
    mimeType: getBlobMime(ref),
    size: getBlobSize(ref) ?? 0,
  };
}

/**
 * Read a commit record without trusting it.
 *
 * A malformed field gives an empty body, that no key opens, so that the
 * commit is set aside like any other unreadable one.
 *
 * @param key The name of the record in its collection.
 * @param cid The content identifier of the record.
 * @param value The fields that the server gives.
 * @returns What could be read of it.
 */
function toCommit(
  key: string,
  cid: string,
  value: Record<string, unknown> = {},
): RemoteCommit {
  const cited = (value.blobs ?? []) as unknown;
  const blobs = Array.isArray(cited)
    ? cited.filter((blob) => isTypedBlobRef(blob))
    : [];
  // The body names the blobs by their position, which a missing one shifts.
  const isWhole = Array.isArray(cited) && blobs.length === cited.length;
  return {
    key,
    cid,
    body: isWhole ? bytesOf(value.body) : new Uint8Array(0),
    blobs: isWhole ? blobs.map(toStored) : [],
  };
}

/**
 * Read a keyring record without trusting it.
 *
 * Unknown fields are kept, because a repair writes the record back.
 *
 * @param value The fields that the server gives.
 * @returns The keyring, with fields of the right type.
 */
function toKeyring(value: Record<string, unknown>): KeyringRecord {
  const { $type: _, ...fields } = value;
  const slots = Array.isArray(fields.slots) ? (fields.slots as unknown[]) : [];
  return {
    ...fields,
    keyId: bytesOf(fields.keyId),
    slots: slots.filter(isSlot),
    info: bytesOf(fields.info),
  } as KeyringRecord;
}

/**
 * Determine if a value has the shape of a keyring slot.
 *
 * Only the fields that every derivation has are required: a slot of a newer
 * version has to survive when this one writes the keyring back.
 *
 * @param value The value to look at.
 * @returns Whether it is a slot, of a known derivation or not.
 */
function isSlot(value: unknown): value is KeyringRecord["slots"][number] {
  const slot = value as {
    kdf?: { name?: unknown };
    wrapped?: unknown;
  } | null;
  return (
    slot?.wrapped instanceof Uint8Array && typeof slot.kdf?.name === "string"
  );
}

/**
 * Determine if an error only says that something does not exist.
 *
 * The code alone is not enough: a server that is out of order, or that refuses
 * the session, knows nothing of what it holds.
 *
 * @param error The error of a reading.
 * @param code The precise code of the absence.
 * @returns Whether the server looked and found nothing.
 */
function isAbsence(error: unknown, code: string): boolean {
  return (
    error instanceof RemoteError &&
    error.code === code &&
    (error.status === 400 || error.status === 404)
  );
}

/**
 * Determine if the server answers that the content of a blob is gone.
 *
 * The reference server has a code for a blob that no record cites, but only a
 * message for a cited one whose file was lost.
 *
 * @param error The error of the client.
 * @returns Whether the blob does not exist anymore.
 */
function isLostBlob(error: unknown): error is XrpcResponseError {
  return (
    error instanceof XrpcResponseError &&
    error.error === "InvalidRequest" &&
    /^blob not found\b/i.test(error.message)
  );
}

/**
 * Build the marker of a generation left behind.
 *
 * It holds no slot: a slot would let an old passphrase open the vault for as
 * long as the marker exists, which is forever.
 *
 * @param op The builder of the batch.
 * @param record The keyring that is written with the marker.
 * @param leaving The generation left behind.
 * @returns The creation, that fails when another device left it first.
 */
function markerOf(
  op: Writer,
  record: KeyringRecord,
  leaving: number,
): Operation {
  return op.create(
    software.mk.obsidian.keyring.$build({
      v: record.v,
      keyId: record.keyId,
      slots: [],
      info: new Uint8Array(0),
    }),
    { rkey: generationMarker(leaving) },
  );
}

/**
 * The journal of a vault in the Space of its account.
 */
export class SpaceRemoteStore implements RemoteStore {
  /**
   * The opened Space.
   */
  readonly #space: SpaceClient<VaultSpace>;

  /**
   * The client of the same account.
   */
  readonly #client: Client;

  /**
   * The account whose repository holds the vault.
   */
  readonly #did: DidString;

  /**
   * The clock, in milliseconds.
   */
  readonly #now: () => number;

  /**
   * What the server last said of each budget.
   */
  readonly #budgets = new Map<Budget, BudgetState>();

  /**
   * The largest blob that the server accepts, once it was asked.
   */
  #blobLimit?: number;

  /**
   * Create a new Space remote store instance.
   *
   * @param options What the store needs to reach the vault.
   */
  constructor(options: SpaceStoreOptions) {
    this.#space = options.space;
    this.#client = options.client;
    this.#did = options.did;
    this.#now = options.now ?? Date.now;
  }

  /**
   * Get the current head.
   *
   * @returns The head, or `null` when nothing was ever written.
   *
   * @throws {RemoteError} When the request fails.
   */
  getHead(): Promise<RemoteHead | null> {
    return this.#read("RepoNotFound", null, async () => {
      const response = await this.#space.getLatestCommit({ repo: this.#did });
      return { response, result: () => toHead(response.body.commit) };
    });
  }

  /**
   * List the operations that follow a revision, without values.
   *
   * @param since The revision to start after, or `null` for the whole log.
   * @param cursor The position given by the previous page.
   * @returns The page of operations.
   *
   * @throws {RemoteError} When the request fails.
   */
  listOps(since: string | null, cursor?: string): Promise<OpsPage> {
    const nothing: OpsPage = {
      ops: [],
      cursor: null,
      head: { rev: "", data: new RecordSetHash().digest() },
    };
    return this.#read("RepoNotFound", nothing, async () => {
      const response = await this.#space.listRepoOps({
        repo: this.#did,
        // The head of a repository without any write has an empty revision.
        since: since || undefined,
        cursor,
        limit: PAGE,
        excludeValues: true,
      });
      return {
        response,
        result: () => ({
          ops: response.body.ops.flatMap(toOp),
          cursor: response.body.cursor ?? null,
          head: toHead(response.body.commit),
        }),
      };
    });
  }

  /**
   * List the keys of a collection, without values.
   *
   * @param collection The collection to list.
   * @param cursor The position given by the previous page.
   * @returns The page of keys.
   *
   * @throws {RemoteError} When the request fails.
   */
  listKeys(collection: Collection, cursor?: string): Promise<Page<RecordId>> {
    return this.#call("other", 1, async () => {
      const response = await this.#space.listRecords({
        repo: this.#did,
        collection: COLLECTION_NSIDS[collection],
        cursor,
        limit: PAGE,
        excludeValues: true,
      });
      return {
        response,
        result: () => ({
          items: response.body.records.map(({ rkey, cid }) => ({
            key: rkey,
            cid,
          })),
          cursor: response.body.cursor ?? null,
        }),
      };
    });
  }

  /**
   * List the commits with their values, 20 by page.
   *
   * @param cursor The position given by the previous page.
   * @returns The page of commits.
   *
   * @throws {RemoteError} When the request fails.
   */
  listCommits(cursor?: string): Promise<Page<RemoteCommit>> {
    return this.#call("other", 1, async () => {
      const response = await this.#space.listRecords({
        repo: this.#did,
        collection: COLLECTION_NSIDS.commit,
        cursor,
        limit: COMMIT_PAGE,
      });
      return {
        response,
        result: () => ({
          items: response.body.records.map(({ rkey, cid, value }) =>
            toCommit(rkey, cid, value),
          ),
          cursor: response.body.cursor ?? null,
        }),
      };
    });
  }

  /**
   * Read a commit.
   *
   * @param key The commit to look for.
   * @returns The commit, or `null` when the server says it does not exist.
   *
   * @throws {RemoteError} When the request fails.
   */
  getCommit(key: string): Promise<RemoteCommit | null> {
    return this.#getRecord("commit", key, (cid, value) =>
      toCommit(key, cid, value),
    );
  }

  /**
   * Read a pack stored as a record.
   *
   * @param packId The pack identifier.
   * @returns The sealed envelope, or `null` when it does not exist.
   *
   * @throws {RemoteError} When the request fails.
   */
  getPack(packId: string): Promise<Uint8Array | null> {
    return this.#getRecord("pack", packId, (_, value) => bytesOf(value.data));
  }

  /**
   * Read a blob.
   *
   * @param blob The reference found in a commit.
   * @returns The blob bytes, or `null` when it does not exist. They are empty
   *   when the server altered them, like a malformed record.
   *
   * @throws {RemoteError} When the request fails.
   */
  async getBlob(blob: StoredBlob): Promise<Uint8Array | null> {
    const attempt = () => this.#fetchBlob(blob.cid);
    const bytes = await attempt();
    if (bytes !== "altered") {
      return bytes;
    }
    // Wrong bytes come from a wifi portal or a cut connection as well as from
    // an altered blob. Only the server can answer this request, and only an
    // altered blob is wrong twice.
    await this.#call("other", 1, async () => {
      const response = await this.#space.listBlobs({
        repo: this.#did,
        limit: 1,
      });
      return { response, result: () => null };
    });
    const again = await attempt();
    return again === "altered" ? new Uint8Array(0) : again;
  }

  /**
   * List the identifiers of the blobs that the records reference.
   *
   * @param cursor The position given by the previous page.
   * @returns The page of content identifiers.
   *
   * @throws {RemoteError} When the request fails.
   */
  listBlobs(cursor?: string): Promise<Page<string>> {
    return this.#call("other", 1, async () => {
      const response = await this.#space.listBlobs({
        repo: this.#did,
        cursor,
        limit: PAGE,
      });
      return {
        response,
        result: () => ({
          items: response.body.cids,
          cursor: response.body.cursor ?? null,
        }),
      };
    });
  }

  /**
   * Upload a blob.
   *
   * @param bytes The blob content.
   * @returns The reference to cite in a commit.
   *
   * @throws {RemoteError} When the request fails.
   */
  uploadBlob(bytes: Uint8Array): Promise<StoredBlob> {
    return this.#call("blobs", 1, async () => {
      const response = await this.#client.uploadBlob(
        bytes as Uint8Array<ArrayBuffer>,
        { encoding: "application/octet-stream" },
      );
      return { response, result: () => toStored(response.body.blob) };
    });
  }

  /**
   * Create records in one atomic batch.
   *
   * @param writes The records to create.
   * @returns The content identifiers, in the order of the writes.
   *
   * @throws {RemoteError} When the request fails: then nothing was written,
   * or its answer was lost.
   */
  applyWrites(writes: RemoteWrite[]): Promise<string[]> {
    return this.#write(writes.length * CREATE_COST, (op) =>
      writes.map((write) => {
        const options = { rkey: write.key };
        if (write.collection === "pack") {
          return op.create(
            software.mk.obsidian.pack.$build({ v: 1, data: write.data }),
            options,
          );
        }
        return op.create(
          software.mk.obsidian.commit.$build({
            v: 1,
            body: write.body,
            // The server keeps a blob for as long as a record cites it.
            blobs: write.blobs.map(({ cid, mimeType, size }) => ({
              $type: "blob",
              ref: parseCid(cid, { flavor: "raw" }),
              mimeType: mimeType as `${string}/${string}`,
              size,
            })),
          }),
          options,
        );
      }),
    );
  }

  /**
   * Read the keyring.
   *
   * @returns The keyring, or `null` when the server says it does not exist.
   *
   * @throws {RemoteError} When the request fails.
   */
  getKeyring(): Promise<RemoteKeyring | null> {
    return this.#getRecord("keyring", KEYRING_KEY, (cid, value) => ({
      cid,
      record: toKeyring(value),
    }));
  }

  /**
   * Create the keyring, and nothing else than a creation.
   *
   * @param record The keyring to store.
   * @param leaving The generation left behind, whose marker is also created.
   *
   * @throws {RemoteError} When the request fails, with the `exists` kind when
   * there is already a keyring or a marker of this generation.
   */
  async createKeyring(record: KeyringRecord, leaving?: number): Promise<void> {
    const marked = leaving !== undefined;
    await this.#write(marked ? 2 * CREATE_COST : CREATE_COST, (op) => [
      ...(marked ? [markerOf(op, record, leaving)] : []),
      op.create(software.mk.obsidian.keyring.$build({ ...record }), {
        rkey: KEYRING_KEY,
      }),
    ]);
  }

  /**
   * Replace the keyring, unless another device left the same generation.
   *
   * @param record The keyring to store.
   * @param leaving The generation left behind, whose marker is created.
   *
   * @throws {RemoteError} When the request fails, with the `exists` kind when
   * another device left this generation first.
   */
  async replaceKeyring(record: KeyringRecord, leaving: number): Promise<void> {
    await this.#write(CREATE_COST + UPDATE_COST, (op) => [
      markerOf(op, record, leaving),
      op.update(software.mk.obsidian.keyring.$build({ ...record }), {
        rkey: KEYRING_KEY,
      }),
    ]);
  }

  /**
   * Get the largest blob that the server accepts.
   *
   * @returns The size in bytes.
   *
   * @throws {RemoteError} When the request fails.
   */
  async getBlobLimit(): Promise<number> {
    this.#blobLimit ??= await this.#call("other", 1, async () => {
      const response = await this.#client.xrpc(describeServer, {
        service: null,
        labelers: null,
      });
      return {
        response,
        result: () => {
          const limit = response.body.blobUploadLimit ?? 0;
          return limit > 0 ? limit : DEFAULT_BLOB_LIMIT;
        },
      };
    });
    return this.#blobLimit;
  }

  /**
   * Download a blob once.
   *
   * @param cid The content identifier of the blob.
   * @returns The bytes, `null` when there is no such blob, or `"altered"` when
   *   they are not the ones that the identifier names.
   *
   * @throws {RemoteError} When the request fails.
   */
  async #fetchBlob(cid: string): Promise<Uint8Array | "altered" | null> {
    return this.#read<Uint8Array | "altered", null>(
      "BlobNotFound",
      null,
      async () => {
        try {
          const response = await this.#space.getBlob({ repo: this.#did, cid });
          return { response, result: () => response.body };
        } catch (error) {
          if (error instanceof SpaceRepoVerificationError) {
            return {
              response: { headers: new Headers() },
              result: () => "altered",
            };
          }
          if (isLostBlob(error)) {
            throw new RemoteError("blob-missing", "BlobNotFound", {
              status: error.status,
              cause: error,
            });
          }
          throw error;
        }
      },
    );
  }

  /**
   * Read one record.
   *
   * @template T The converted record.
   *
   * @param collection The collection it belongs to.
   * @param key The name it has in the collection.
   * @param convert The conversion of the identifier and value.
   * @returns The converted record, or `null` when it does not exist.
   *
   * @throws {RemoteError} When the request fails.
   */
  #getRecord<T>(
    collection: Collection,
    key: string,
    convert: (cid: string, value: Record<string, unknown>) => T,
  ): Promise<T | null> {
    return this.#read("RecordNotFound", null, async () => {
      const response = await this.#space.getRecord(
        COLLECTION_NSIDS[collection],
        key,
        { repo: this.#did },
      );
      return {
        response,
        result: () => convert(response.body.cid, response.body.value),
      };
    });
  }

  /**
   * Send one atomic batch.
   *
   * @param cost The points that the server counts for it.
   * @param build The function that lists the operations.
   * @returns The content identifiers of the records written, in order.
   *
   * @throws {RemoteError} When the request fails.
   */
  #write(cost: number, build: (op: Writer) => Operation[]): Promise<string[]> {
    return this.#call("writes", cost, async () => {
      let expected = 0;
      const response = await this.#space.applyWrites((op) => {
        const operations = build(op);
        expected = operations.length;
        return operations;
      });
      return {
        response,
        result: () => {
          const cids = (response.body.results ?? []).flatMap((result) =>
            "cid" in result && typeof result.cid === "string"
              ? [result.cid]
              : [],
          );
          // The batch arrived but we do not know what it became: like a lost
          // answer, the caller has to read its commit again.
          if (cids.length !== expected) {
            throw new RemoteError("offline", "InvalidResponse");
          }
          return cids;
        },
      };
    });
  }

  /**
   * Send a read, for which one error means an absence.
   *
   * @template T The converted answer.
   * @template N The value that stands for an absence.
   *
   * @param code The precise error code that means an absence.
   * @param nothing The value that stands for an absence.
   * @param send The request.
   * @returns The converted answer.
   *
   * @throws {RemoteError} When the request fails for any other reason.
   */
  async #read<T, N>(
    code: string,
    nothing: N,
    send: () => Promise<Answer<T>>,
  ): Promise<T | N> {
    try {
      return await this.#call("other", 1, send);
    } catch (error) {
      if (isAbsence(error, code)) {
        return nothing;
      }
      throw error;
    }
  }

  /**
   * Send a request, unless its budget is exhausted.
   *
   * @template T The converted answer.
   *
   * @param route The family of the request.
   * @param cost The points that the server counts for it.
   * @param send The request.
   * @returns The converted answer.
   *
   * @throws {RemoteError} When the request fails, or is too early.
   */
  async #call<T>(
    route: Budget,
    cost: number,
    send: () => Promise<Answer<T>>,
  ): Promise<T> {
    const budget = this.#budgets.get(route);
    if (budget && budget.remaining < cost && this.#now() < budget.until) {
      throw new RemoteError("waiting", "RateLimitExceeded", {
        until: budget.until,
        budget: route,
      });
    }
    try {
      const { response, result } = await send();
      this.#note(route, response.headers);
      return result();
    } catch (error) {
      const failure = toRemoteError(error, route, this.#now());
      const headers = (error as { headers?: unknown } | null)?.headers;
      if (headers instanceof Headers) {
        this.#note(route, headers);
      }
      const { until, budget: refused } = failure;
      if (until !== undefined && refused) {
        this.#budgets.set(refused, { remaining: 0, until });
      }
      throw failure;
    }
  }

  /**
   * Note what a response says of the budget that it describes.
   *
   * @param route The family of the request.
   * @param headers The headers of the response.
   */
  #note(route: Budget, headers: Headers): void {
    const policy = /^\s*\d+\s*;\s*w=(\d+)\s*$/.exec(
      headers.get("ratelimit-policy") ?? "",
    );
    const window = Number(policy?.[1]);
    const budget = ([route, "other"] as const).find((name) =>
      WINDOWS[name].includes(window),
    );
    const remaining = headers.get("ratelimit-remaining")?.trim() ?? "";
    const reset = Number(headers.get("ratelimit-reset") ?? Number.NaN) * 1000;
    if (!budget || !/^\d+$/.test(remaining) || !Number.isFinite(reset)) {
      return;
    }
    this.#budgets.set(budget, {
      remaining: Number(remaining),
      // The reset is a date of the server: when this device is late, waiting
      // for that date could last longer than the budget itself.
      until: Math.min(reset, this.#now() + window * 1000),
    });
  }
}

/**
 * What a request gives back once it succeeded.
 *
 * @template T The converted answer.
 */
interface Answer<T> {
  /**
   * The response, for its headers.
   */
  response: { headers: Headers };

  /**
   * The conversion of the body, done once the headers were read.
   */
  result: () => T;
}

/**
 * Convert the commit of a repository.
 *
 * @param commit The signed state that the server gives.
 * @returns The revision, and the digest in hex.
 */
function toHead(commit: { rev: string; data: Uint8Array }): RemoteHead {
  return { rev: commit.rev, data: hex(commit.data) };
}

/**
 * Convert an entry of the operation log.
 *
 * @param op The entry given by the server.
 * @returns The operation, or nothing for a collection that is not ours.
 */
function toOp(op: {
  collection: string;
  rkey: string;
  cid: string | null;
  prev: string | null;
}): RemoteOp[] {
  const names = Object.keys(COLLECTION_NSIDS) as Collection[];
  const collection = names.find(
    (name) => COLLECTION_NSIDS[name] === op.collection,
  );
  return collection
    ? [{ collection, key: op.rkey, cid: op.cid, prev: op.prev }]
    : [];
}
