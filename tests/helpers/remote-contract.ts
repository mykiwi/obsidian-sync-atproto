import { describe, expect, test } from "vitest";
import type {
  Collection,
  Page,
  RemoteCommit,
  RemoteHead,
  RemoteOp,
  RemoteStore,
  RemoteWrite,
  StoredBlob,
} from "../../src/core/contracts.js";
import {
  generationMarker,
  type KeyringRecord,
} from "../../src/core/format/keyring.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import { RecordSetHash } from "../../src/core/remote/record-set.js";
import { Random } from "./random.js";

/**
 * What happens to a vault without our plugin.
 */
export interface RemoteOwner {
  /**
   * Delete a record, as another app of the account can.
   */
  deleteRecord(collection: Collection, key: string): Promise<void>;

  /**
   * Lose the content of a blob, as a failing disk of the host does.
   */
  loseBlob(cid: string): Promise<void>;

  /**
   * Change the content of a blob, but not its length.
   */
  alterBlob(cid: string): Promise<void>;

  /**
   * Delete the whole Space.
   */
  deleteSpace(): Promise<void>;
}

/**
 * Two devices of one account, connected to the same empty vault.
 */
export interface RemoteDevices {
  /**
   * The device that writes in most tests.
   */
  store: RemoteStore;

  /**
   * The device that reads in most tests.
   */
  other: RemoteStore;

  /**
   * The owner of the account, who acts without our plugin.
   */
  owner: RemoteOwner;
}

/**
 * The generator of the contents, the same on every run.
 */
const random = new Random(20);

/**
 * Create a commit with a random body.
 *
 * @param key The key that names the commit.
 * @param blobs The blobs to cite.
 * @returns The write.
 */
function commit(
  key: string,
  blobs: StoredBlob[] = [],
): RemoteWrite & { collection: "commit" } {
  return { collection: "commit", key, body: random.bytes(120), blobs };
}

/**
 * Create a pack with a random content.
 *
 * @param key The key that names the pack.
 * @param size The number of bytes.
 * @returns The write.
 */
function pack(key: string, size = 200): RemoteWrite & { collection: "pack" } {
  return { collection: "pack", key, data: random.bytes(size) };
}

/**
 * Create a keyring that no other one equals.
 *
 * @returns The record, with a slot of an unknown kind.
 */
function keyring(): KeyringRecord {
  const future = {
    kdf: { name: "future-kdf", salt: random.bytes(16), cost: 7 },
    wrapped: random.bytes(60),
  } as unknown as KeyringRecord["slots"][number];
  return {
    v: 1,
    keyId: random.bytes(16),
    slots: [
      {
        kdf: {
          name: "argon2id",
          version: 19,
          m: 65536,
          t: 3,
          p: 1,
          salt: random.bytes(16),
        },
        wrapped: random.bytes(60),
      },
      {
        kdf: { name: "hkdf-sha256", salt: random.bytes(16) },
        wrapped: random.bytes(60),
      },
      future,
    ],
    info: random.bytes(300),
  };
}

/**
 * Get keys whose order is also the one of their numbers.
 *
 * @param count The number of keys.
 * @returns The keys, in ascending order.
 */
function keysUpTo(count: number): string[] {
  return Array.from({ length: count }, (_, at) =>
    at.toString(16).padStart(28, "0"),
  );
}

/**
 * Send writes in batches of the largest size.
 *
 * @param store The device that sends.
 * @param writes The records to create, as many as wanted.
 */
async function sendAll(
  store: RemoteStore,
  writes: RemoteWrite[],
): Promise<void> {
  for (let at = 0; at < writes.length; at += 200) {
    await store.applyWrites(writes.slice(at, at + 200));
  }
}

/**
 * Follow a listing to its end.
 *
 * @template T The listed items.
 *
 * @param list Reads one page.
 * @returns The items, and the number of pages that held some.
 *
 * @throws {Error} When the listing never ends.
 */
async function follow<T>(
  list: (cursor?: string) => Promise<Page<T>>,
): Promise<{ items: T[]; pages: number }> {
  const items: T[] = [];
  const seen = new Set<string>();
  let pages = 0;
  let cursor: string | undefined;
  do {
    const page = await list(cursor);
    if (page.cursor !== null && seen.has(page.cursor)) {
      throw new Error(`The listing goes back to: ${page.cursor}`);
    }
    seen.add(page.cursor ?? "");
    items.push(...page.items);
    pages += page.items.length > 0 ? 1 : 0;
    cursor = page.cursor ?? undefined;
  } while (cursor !== undefined);
  return { items, pages };
}

/**
 * Follow the operation log to its end.
 *
 * @param store The device that reads.
 * @param since The revision to start after.
 * @returns The operations, the pages that held some, and the last head.
 */
async function followOps(
  store: RemoteStore,
  since: string | null,
): Promise<{ ops: RemoteOp[]; pages: number; head: RemoteHead }> {
  let head: RemoteHead = { rev: "", data: "" };
  const { items, pages } = await follow(async (cursor) => {
    const page = await store.listOps(since, cursor);
    head = page.head;
    return { items: page.ops, cursor: page.cursor };
  });
  return { ops: items, pages, head };
}

/**
 * Get the head of a vault that was written.
 *
 * @param store The device that reads.
 * @returns The current revision and digest.
 *
 * @throws {Error} When nothing was ever written.
 */
async function headOf(store: RemoteStore): Promise<RemoteHead> {
  const head = await store.getHead();
  if (!head) {
    throw new Error("The vault has no head.");
  }
  return head;
}

/**
 * Get the error that a request ends with.
 *
 * @param request The request, which must fail.
 * @returns The error.
 *
 * @throws {Error} When the request succeeds, or with a foreign error.
 */
export async function failureOf(
  request: Promise<unknown>,
): Promise<RemoteError> {
  const outcome = await request.then(
    () => null,
    (error: unknown) => ({ error }),
  );
  if (!(outcome?.error instanceof RemoteError)) {
    throw new Error(`Expected a remote error, got: ${String(outcome?.error)}`);
  }
  return outcome.error;
}

/**
 * Check a remote store against the rules that the engine relies on.
 *
 * @param name The store to announce in the report.
 * @param open Connects two devices to a vault that was never written.
 */
export function describeRemoteStore(
  name: string,
  open: () => Promise<RemoteDevices>,
): void {
  describe(`remote store contract: ${name}`, () => {
    describe("an empty vault", () => {
      test("has no head, no operation and no record", async () => {
        const { store } = await open();
        expect(await store.getHead()).toBeNull();
        const page = await store.listOps(null);
        expect(page.ops).toEqual([]);
        expect(page.cursor).toBeNull();
        const nothing = { items: [], cursor: null };
        expect(await store.listCommits()).toEqual(nothing);
        expect(await store.listBlobs()).toEqual(nothing);
        for (const collection of ["commit", "pack", "keyring"] as const) {
          expect(await store.listKeys(collection)).toEqual(nothing);
        }
      });

      test("gives null for a commit, a pack, a blob or a keyring that is absent", async () => {
        const { store } = await open();
        const blob: StoredBlob = {
          cid: "bafkreih4h56vos3wvaemwap6h27adbjmura6yt7wz7yweh46foqa5cxl2y",
          mimeType: "application/octet-stream",
          size: 10,
        };
        const readings = async () => [
          await store.getCommit("00"),
          await store.getPack("00"),
          await store.getBlob(blob),
          await store.getKeyring(),
        ];
        expect(await readings()).toEqual([null, null, null, null]);
        await store.applyWrites([commit("01")]);
        expect(await readings()).toEqual([null, null, null, null]);
      });
    });

    describe("the keyring", () => {
      test("is read back by the other device as it was created", async () => {
        const { store, other } = await open();
        const record = keyring();
        await store.createKeyring(record);
        const read = await other.getKeyring();
        expect(read?.record).toEqual(record);
        expect((await other.listKeys("keyring")).items).toEqual([
          { key: "self", cid: read?.cid },
        ]);
      });

      test("is never created twice", async () => {
        const { store, other } = await open();
        const record = keyring();
        await store.createKeyring(record);
        const head = await store.getHead();
        const error = await failureOf(other.createKeyring(keyring()));
        expect(error.kind).toBe("exists");
        expect((await other.getKeyring())?.record).toEqual(record);
        expect(await other.getHead()).toEqual(head);
      });

      test("is created with the marker of the generation left behind", async () => {
        const { store, other } = await open();
        const record = keyring();
        await store.createKeyring(record, 4);
        expect((await store.getKeyring())?.record).toEqual(record);
        const { items } = await store.listKeys("keyring");
        expect(items.map((item) => item.key).sort()).toEqual([
          generationMarker(4),
          "self",
        ]);
        const { ops } = await followOps(other, null);
        expect(ops).toHaveLength(2);
      });

      test("is replaced in one revision, with a marker", async () => {
        const { store, other } = await open();
        await store.createKeyring(keyring());
        const before = await headOf(other);
        const old = await other.getKeyring();
        const record = keyring();
        await store.replaceKeyring(record, 1);
        const now = await other.getKeyring();
        expect(now?.record).toEqual(record);
        expect(now?.cid).not.toBe(old?.cid);
        const { ops, head } = await followOps(other, before.rev);
        expect(ops).toHaveLength(2);
        expect(ops).toContainEqual({
          collection: "keyring",
          key: "self",
          cid: now?.cid,
          prev: old?.cid,
        });
        const marker = ops.find((op) => op.key === generationMarker(1));
        expect(marker).toMatchObject({ collection: "keyring", prev: null });
        expect(head.data).not.toBe(before.data);
      });

      test("stays as it is when another device already left the generation", async () => {
        const { store, other } = await open();
        await store.createKeyring(keyring());
        const winner = keyring();
        await store.replaceKeyring(winner, 1);
        const head = await store.getHead();
        const error = await failureOf(other.replaceKeyring(keyring(), 1));
        expect(error.kind).toBe("exists");
        expect((await other.getKeyring())?.record).toEqual(winner);
        expect(await other.getHead()).toEqual(head);
      });

      test("has one winner when two devices replace it at the same time", async () => {
        const { store, other } = await open();
        await store.createKeyring(keyring());
        const before = await headOf(store);
        const records = [keyring(), keyring()] as const;
        const results = await Promise.allSettled([
          store.replaceKeyring(records[0], 1),
          other.replaceKeyring(records[1], 1),
        ]);
        const winner = results.findIndex(
          (result) => result.status === "fulfilled",
        );
        const lost = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason as RemoteError] : [],
        );
        expect(lost.map((error) => error.kind)).toEqual(["exists"]);
        expect((await store.getKeyring())?.record).toEqual(records[winner]);
        expect((await followOps(store, before.rev)).ops).toHaveLength(2);
      });

      test("is not created again when its generation was already left", async () => {
        const { store, other, owner } = await open();
        await store.createKeyring(keyring());
        await store.replaceKeyring(keyring(), 1);
        await owner.deleteRecord("keyring", "self");
        const head = await store.getHead();
        const error = await failureOf(other.createKeyring(keyring(), 1));
        expect(error.kind).toBe("exists");
        expect(await other.getKeyring()).toBeNull();
        expect(await other.getHead()).toEqual(head);
        const record = keyring();
        await other.createKeyring(record, 2);
        expect((await store.getKeyring())?.record).toEqual(record);
      });

      test("cannot be replaced before it exists", async () => {
        const { store } = await open();
        await failureOf(store.replaceKeyring(keyring(), 1));
        expect(await store.getHead()).toBeNull();
        expect(await store.getKeyring()).toBeNull();
      });
    });

    describe("blobs", () => {
      test("are read back with the reference found in a commit", async () => {
        const { store, other } = await open();
        const bytes = random.bytes(5000);
        const blob = await store.uploadBlob(bytes);
        expect(blob.size).toBe(5000);
        await store.applyWrites([commit("01", [blob])]);
        const [found] = (await other.getCommit("01"))?.blobs ?? [];
        expect(found).toEqual(blob);
        expect(await other.getBlob(blob)).toEqual(bytes);
        expect((await other.listBlobs()).items).toEqual([blob.cid]);
      });

      test("do not exist for anyone until a record cites them", async () => {
        const { store } = await open();
        await store.applyWrites([commit("01")]);
        const head = await store.getHead();
        const blob = await store.uploadBlob(random.bytes(100));
        expect(await store.getBlob(blob)).toBeNull();
        expect((await store.listBlobs()).items).toEqual([]);
        expect(await store.getHead()).toEqual(head);
      });

      test("are cited by several commits and listed once", async () => {
        const { store } = await open();
        const blob = await store.uploadBlob(random.bytes(100));
        await store.applyWrites([commit("01", [blob]), commit("02", [blob])]);
        await store.applyWrites([commit("03", [blob, blob])]);
        expect((await store.listBlobs()).items).toEqual([blob.cid]);
        expect((await store.getCommit("03"))?.blobs).toEqual([blob, blob]);
      });

      test("give the same reference when they are sent again", async () => {
        const { store, other } = await open();
        const bytes = random.bytes(100);
        expect(await other.uploadBlob(bytes)).toEqual(
          await store.uploadBlob(bytes),
        );
      });

      test("make a commit fail as a whole when one was never uploaded", async () => {
        const { store } = await open();
        await store.applyWrites([commit("01")]);
        const head = await store.getHead();
        const known = await store.uploadBlob(random.bytes(100));
        const unknown = {
          ...known,
          cid: "bafkreih4h56vos3wvaemwap6h27adbjmura6yt7wz7yweh46foqa5cxl2y",
        };
        const error = await failureOf(
          store.applyWrites([pack("aa"), commit("02", [known, unknown])]),
        );
        expect(error.kind).toBe("blob-missing");
        expect(await store.getPack("aa")).toBeNull();
        expect(await store.getCommit("02")).toBeNull();
        expect(await store.getHead()).toEqual(head);
      });

      test("stay usable after the batch that cited them was refused", async () => {
        const { store } = await open();
        await store.applyWrites([commit("01")]);
        const bytes = random.bytes(100);
        const blob = await store.uploadBlob(bytes);
        const error = await failureOf(
          store.applyWrites([commit("01", [blob])]),
        );
        expect(error.kind).toBe("exists");
        await store.applyWrites([commit("02", [blob])]);
        expect(await store.getBlob(blob)).toEqual(bytes);
      });

      test("have the type that the server guesses, and no other one", async () => {
        const { store } = await open();
        const image = new Uint8Array(100);
        image.set([0xff, 0xd8, 0xff]);
        const blob = await store.uploadBlob(image);
        expect(blob.mimeType).toBe("image/jpeg");
        for (const wrong of [
          { ...blob, mimeType: "application/octet-stream" },
          { ...blob, size: 99 },
        ]) {
          const error = await failureOf(
            store.applyWrites([commit("01", [wrong])]),
          );
          expect(error.kind).toBe("request");
        }
        expect(await store.getHead()).toBeNull();
        await store.applyWrites([commit("01", [blob])]);
        expect(await store.getBlob(blob)).toEqual(image);
      });

      test("disappear with the last record that cites them", async () => {
        const { store, other, owner } = await open();
        const bytes = random.bytes(100);
        const blob = await store.uploadBlob(bytes);
        await store.applyWrites([commit("01", [blob]), commit("02", [blob])]);
        await owner.deleteRecord("commit", "01");
        expect(await other.getBlob(blob)).toEqual(bytes);
        await owner.deleteRecord("commit", "02");
        expect(await other.getBlob(blob)).toBeNull();
        expect((await other.listBlobs()).items).toEqual([]);
        const error = await failureOf(
          store.applyWrites([commit("03", [blob])]),
        );
        expect(error.kind).toBe("blob-missing");
      });

      test("stay lost, but listed, when their host loses the content", async () => {
        const { store, other, owner } = await open();
        const bytes = random.bytes(100);
        const blob = await store.uploadBlob(bytes);
        await store.applyWrites([commit("01", [blob])]);
        await owner.loseBlob(blob.cid);
        expect(await other.getBlob(blob)).toBeNull();
        expect((await other.listBlobs()).items).toEqual([blob.cid]);
        // The server believes that it still has the content, so that sending
        // the same bytes again repairs nothing.
        expect(await store.uploadBlob(bytes)).toEqual(blob);
        await store.applyWrites([commit("02", [blob])]);
        expect(await other.getBlob(blob)).toBeNull();
      });

      test("come empty when their host altered the content", async () => {
        const { store, other, owner } = await open();
        const blob = await store.uploadBlob(random.bytes(100));
        await store.applyWrites([commit("01", [blob])]);
        await owner.alterBlob(blob.cid);
        expect(await other.getBlob(blob)).toEqual(new Uint8Array(0));
      });

      test("are accepted up to the announced limit, and refused above", async () => {
        const { store } = await open();
        const limit = await store.getBlobLimit();
        const bytes = new Uint8Array(limit + 1);
        const error = await failureOf(store.uploadBlob(bytes));
        expect(error.kind).toBe("too-large");
        const blob = await store.uploadBlob(bytes.subarray(1));
        expect(blob.size).toBe(limit);
      });
    });

    describe("a batch", () => {
      test("writes a commit and a pack under one revision", async () => {
        const { store, other } = await open();
        await store.applyWrites([commit("01")]);
        const before = await headOf(other);
        const writes = [pack("aa", 0), commit("02")] as const;
        const cids = await store.applyWrites([...writes]);
        const after = await headOf(other);
        expect(after.rev > before.rev).toBe(true);
        expect(after.data).not.toBe(before.data);
        expect(await other.getPack("aa")).toEqual(writes[0].data);
        const read: RemoteCommit = {
          key: "02",
          cid: cids[1] ?? "",
          body: writes[1].body,
          blobs: [],
        };
        expect(await other.getCommit("02")).toEqual(read);
        const page = await other.listOps(before.rev);
        expect(page.head).toEqual(after);
        expect((await other.listOps(after.rev)).ops).toEqual([]);
        expect((await followOps(other, before.rev)).ops).toEqual([
          { collection: "pack", key: "aa", cid: cids[0], prev: null },
          { collection: "commit", key: "02", cid: cids[1], prev: null },
        ]);
      });

      test("writes nothing when one of its keys exists", async () => {
        const { store, other } = await open();
        const first = commit("01");
        await store.applyWrites([first]);
        const head = await store.getHead();
        const error = await failureOf(
          other.applyWrites([pack("aa"), commit("02"), commit("01")]),
        );
        expect(error.kind).toBe("exists");
        expect(await store.getHead()).toEqual(head);
        expect(await store.getPack("aa")).toBeNull();
        expect(await store.getCommit("02")).toBeNull();
        expect((await store.getCommit("01"))?.body).toEqual(first.body);
        expect((await followOps(store, null)).ops).toHaveLength(1);
      });

      test("writes nothing when it holds the same key twice", async () => {
        const { store } = await open();
        const error = await failureOf(
          store.applyWrites([commit("01"), commit("01")]),
        );
        expect(error.kind).toBe("exists");
        expect(await store.getHead()).toBeNull();
      });

      test("is refused again when the same bytes are sent twice", async () => {
        const { store } = await open();
        const writes = [pack("aa"), commit("01")];
        await store.applyWrites(writes);
        const head = await store.getHead();
        const error = await failureOf(store.applyWrites(writes));
        expect(error.kind).toBe("exists");
        expect(await store.getHead()).toEqual(head);
      });

      test("keeps the keys of the collections apart", async () => {
        const { store } = await open();
        await store.applyWrites([pack("aa"), commit("aa")]);
        expect(await store.getPack("aa")).not.toBeNull();
        expect(await store.getCommit("aa")).not.toBeNull();
      });

      test("does nothing when it is empty", async () => {
        const { store } = await open();
        expect(await store.applyWrites([])).toEqual([]);
        expect(await store.getHead()).toBeNull();
        await store.applyWrites([commit("01")]);
        const head = await store.getHead();
        expect(await store.applyWrites([])).toEqual([]);
        expect(await store.getHead()).toEqual(head);
      });

      test("is refused when a key has a character that no key can have", async () => {
        const { store } = await open();
        const error = await failureOf(
          store.applyWrites([commit("01"), commit("a/b")]),
        );
        expect(error.kind).toBe("request");
        expect(await store.getHead()).toBeNull();
      });

      test("does not mix with the one that another device sends at once", async () => {
        const { store, other } = await open();
        const cids = await Promise.all([
          store.applyWrites([pack("aa"), commit("01"), commit("02")]),
          other.applyWrites([pack("bb"), commit("03"), commit("04")]),
        ]);
        const { ops } = await followOps(store, null);
        const order = ops.map((op) => op.cid);
        expect([cids.flat(), [...cids].reverse().flat()]).toContainEqual(order);
      });

      test("holds 200 writes and not one more", async () => {
        const { store } = await open();
        const writes = keysUpTo(201).map((key) => commit(key));
        expect((await failureOf(store.applyWrites(writes))).kind).toBe(
          "request",
        );
        expect(await store.getHead()).toBeNull();
        const cids = await store.applyWrites(writes.slice(1));
        expect(new Set(cids).size).toBe(200);
      });

      test("fits a body of 950,000 bytes, and is refused over 1,000,000", async () => {
        const { store } = await open();
        const error = await failureOf(
          store.applyWrites([pack("aa", 400_000), pack("bb", 350_000)]),
        );
        expect(error.kind).toBe("too-large");
        expect(await store.getHead()).toBeNull();
        const writes = [pack("aa", 400_000), pack("bb", 312_000)] as const;
        await store.applyWrites([...writes]);
        expect(await store.getPack("bb")).toEqual(writes[1].data);
      });
    });

    describe("the operation log", () => {
      test("starts after the given revision, which is left out", async () => {
        const { store, other } = await open();
        await store.applyWrites([commit("01")]);
        const first = await headOf(other);
        await other.applyWrites([commit("02")]);
        const second = await headOf(other);
        await store.applyWrites([commit("03")]);
        const keys = async (since: string | null) =>
          (await followOps(other, since)).ops.map((op) => op.key);
        expect(await keys(null)).toEqual(["01", "02", "03"]);
        expect(await keys(first.rev)).toEqual(["02", "03"]);
        expect(await keys(second.rev)).toEqual(["03"]);
        expect(await keys((await headOf(other)).rev)).toEqual([]);
      });

      test("gives the current head even when nothing is new", async () => {
        const { store, other } = await open();
        await store.applyWrites([commit("01")]);
        const head = await headOf(other);
        const page = await other.listOps(head.rev);
        expect(page).toEqual({ ops: [], cursor: null, head });
      });

      test("keeps the order of the writes, which is not the one of the keys", async () => {
        const { store, other } = await open();
        await store.applyWrites([commit("05")]);
        const { rev } = await headOf(other);
        const writes = [
          commit("04"),
          pack("cc"),
          commit("02"),
          pack("aa"),
          commit("03"),
        ];
        const cids = await store.applyWrites(writes);
        const { ops } = await followOps(other, rev);
        expect(ops).toEqual(
          writes.map(({ collection, key }, at) => ({
            collection,
            key,
            cid: cids[at],
            prev: null,
          })),
        );
      });

      test("tells a deletion, and forgets it when the key is used again", async () => {
        const { store, other, owner } = await open();
        const cids = await store.applyWrites([commit("01"), pack("aa")]);
        const { rev } = await headOf(other);
        await owner.deleteRecord("commit", "01");
        await owner.deleteRecord("pack", "aa");
        expect(await other.getCommit("01")).toBeNull();
        expect(await other.getPack("aa")).toBeNull();
        expect((await other.listKeys("commit")).items).toEqual([]);
        expect((await other.listCommits()).items).toEqual([]);
        const again = await store.applyWrites([commit("01")]);
        const { ops, head } = await followOps(other, rev);
        expect(ops).toEqual([
          { collection: "commit", key: "01", cid: null, prev: cids[0] },
          { collection: "pack", key: "aa", cid: null, prev: cids[1] },
          { collection: "commit", key: "01", cid: again[0], prev: null },
        ]);
        const set = new RecordSetHash();
        set.add("commit", "01", again[0] ?? "");
        expect(head.data).toBe(set.digest());
      });

      test("has the digest of an empty set once everything is deleted", async () => {
        const { store, owner } = await open();
        await store.applyWrites([commit("01")]);
        await owner.deleteRecord("commit", "01");
        const head = await headOf(store);
        expect(head.data).toBe(new RecordSetHash().digest());
        expect((await followOps(store, null)).ops).toHaveLength(2);
      });

      test("refuses a revision or a position that has no meaning", async () => {
        const { store } = await open();
        await store.applyWrites([commit("01")]);
        for (const request of [
          () => store.listOps("not-a-revision"),
          () => store.listOps(null, "nonsense"),
          () => store.listKeys("commit", "nonsense"),
          () => store.listCommits("nonsense"),
        ]) {
          expect((await failureOf(request())).kind).toBe("request");
        }
      });

      test("accepts a revision that the server never gave", async () => {
        const { store } = await open();
        await store.applyWrites([commit("01")]);
        expect((await store.listOps("7zzzzzzzzzzzz")).ops).toEqual([]);
        expect((await store.listOps("2222222222222")).ops).toHaveLength(1);
      });
    });

    describe("long listings", () => {
      test("give every commit with its value, from the greatest key", async () => {
        const { store, other } = await open();
        const writes = keysUpTo(45).map((key) => commit(key));
        await store.applyWrites(writes);
        const { items, pages } = await follow((at) => other.listCommits(at));
        expect(pages).toBeGreaterThan(2);
        expect(items.map(({ key, body }) => ({ key, body }))).toEqual(
          writes.map(({ key, body }) => ({ key, body })).reverse(),
        );
      });

      test("go on after the last key of a page was deleted", async () => {
        const { store, other, owner } = await open();
        const keys = keysUpTo(25);
        await store.applyWrites(keys.map((key) => commit(key)));
        const page = await other.listCommits();
        const last = page.items[page.items.length - 1]?.key ?? "";
        await owner.deleteRecord("commit", last);
        const { items } = await follow((at) =>
          other.listCommits(at ?? page.cursor ?? undefined),
        );
        expect(items.map((item) => item.key)).toEqual(
          keys.filter((key) => key < last).reverse(),
        );
      });

      test("give every key and every operation once, across the pages", async () => {
        const { store, other } = await open();
        const keys = keysUpTo(1100);
        await sendAll(
          store,
          keys.map((key) => commit(key)),
        );
        const listed = await follow((at) => other.listKeys("commit", at));
        expect(listed.pages).toBeGreaterThan(1);
        expect(listed.items.map((item) => item.key)).toEqual(
          [...keys].reverse(),
        );
        const log = await followOps(other, null);
        expect(log.pages).toBeGreaterThan(1);
        expect(log.ops.map((op) => op.key)).toEqual(keys);
        expect(log.head).toEqual(await other.getHead());
        const cids = new Map(listed.items.map(({ key, cid }) => [key, cid]));
        expect(log.ops.every((op) => cids.get(op.key) === op.cid)).toBe(true);
        // A page ends in the middle of a batch, and what is written meanwhile
        // comes at the end, with the head that it gave.
        const first = await other.listOps(null);
        await store.applyWrites([commit("ff")]);
        const rest = await follow(async (at) => {
          const page = await other.listOps(null, at ?? first.cursor ?? "");
          expect(page.head).toEqual(await store.getHead());
          return { items: page.ops, cursor: page.cursor };
        });
        expect([...first.ops, ...rest.items].map((op) => op.key)).toEqual([
          ...keys,
          "ff",
        ]);
      });

      test("give every blob once, across the pages", async () => {
        const { store, other } = await open();
        const blobs: StoredBlob[] = [];
        for (let at = 0; at < 1050; at += 25) {
          const uploads = Array.from({ length: 25 }, () =>
            store.uploadBlob(random.bytes(16)),
          );
          blobs.push(...(await Promise.all(uploads)));
        }
        await store.applyWrites([
          commit("01", blobs.slice(0, 600)),
          commit("02", blobs.slice(500)),
        ]);
        const { items, pages } = await follow((at) => other.listBlobs(at));
        expect(pages).toBeGreaterThan(1);
        expect(items).toHaveLength(blobs.length);
        expect(new Set(items)).toEqual(new Set(blobs.map((blob) => blob.cid)));
      });
    });

    describe("a Space that was deleted", () => {
      test("has no head and no record, and refuses the writes", async () => {
        const { store, other, owner } = await open();
        const blob = await store.uploadBlob(random.bytes(10));
        await store.createKeyring(keyring());
        await store.applyWrites([pack("aa"), commit("01", [blob])]);
        const { rev } = await headOf(other);
        await owner.deleteSpace();
        expect(await other.getHead()).toBeNull();
        const page = await other.listOps(rev);
        expect(page).toMatchObject({ ops: [], cursor: null });
        expect((await other.listKeys("commit")).items).toEqual([]);
        expect(await other.getKeyring()).toBeNull();
        expect(await other.getCommit("01")).toBeNull();
        expect(await other.getPack("aa")).toBeNull();
        expect(await other.getBlob(blob)).toBeNull();
        expect((await other.listBlobs()).items).toEqual([]);
        for (const request of [
          () => other.applyWrites([commit("02")]),
          () => other.createKeyring(keyring()),
          () => other.replaceKeyring(keyring(), 1),
        ]) {
          expect(await failureOf(request())).toMatchObject({
            kind: "stopped",
            reason: "vault-missing",
          });
        }
      });
    });

    describe("the digest of the head", () => {
      test("equals the hash of the keys of the three collections", async () => {
        const { store, other } = await open();
        await store.createKeyring(keyring());
        await store.applyWrites([pack("aa"), commit("01")]);
        await store.replaceKeyring(keyring(), 1);
        await other.applyWrites([pack("bb"), commit("02")]);
        const set = new RecordSetHash();
        let count = 0;
        for (const collection of [
          "commit",
          "pack",
          "keyring",
        ] satisfies Collection[]) {
          const { items } = await follow((at) =>
            other.listKeys(collection, at),
          );
          for (const { key, cid } of items) {
            set.add(collection, key, cid);
            count += 1;
          }
        }
        expect(count).toBe(6);
        expect(set.digest()).toBe((await headOf(other)).data);
      });

      test("follows from the operations alone", async () => {
        const { store, other } = await open();
        await store.createKeyring(keyring());
        await store.replaceKeyring(keyring(), 1);
        await store.applyWrites([pack("aa"), commit("01")]);
        const { ops, head } = await followOps(other, null);
        const set = new RecordSetHash();
        for (const { collection, key, cid, prev } of ops) {
          if (prev !== null) {
            set.remove(collection, key, prev);
          }
          if (cid !== null) {
            set.add(collection, key, cid);
          }
        }
        expect(set.digest()).toBe(head.data);
      });
    });
  });
}
