import { describe, expect, test } from "vitest";
import type { RemoteStore, RemoteWrite } from "../../src/core/contracts.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import { RecordSetHash } from "../../src/core/remote/record-set.js";
import { FakeServer } from "../helpers/fake-remote.js";
import {
  describeRemoteStore,
  failureOf,
  type RemoteDevices,
} from "../helpers/remote-contract.js";

/**
 * Connect two devices, and an owner, to a fake server.
 *
 * @param server The server to connect to.
 * @returns What the contract asks for.
 */
function devicesOf(server: FakeServer): RemoteDevices {
  return {
    store: server.connect(),
    other: server.connect(),
    owner: {
      deleteRecord: async (collection, key) =>
        server.deleteRecord(collection, key),
      loseBlob: async (cid) => server.dropBlob(cid),
      alterBlob: async (cid) => server.alterBlob(cid),
      deleteSpace: async () => server.deleteSpace(),
    },
  };
}

describeRemoteStore("fake server", async () => devicesOf(new FakeServer()));

describeRemoteStore("fake server with pages of 3", async () =>
  devicesOf(new FakeServer({ pageSize: 3 })),
);

/**
 * Create a commit whose body is one byte.
 *
 * @param key The key that names the commit.
 * @param value The byte.
 * @returns The write.
 */
function commit(key: string, value = 1): RemoteWrite {
  return {
    collection: "commit",
    key,
    body: new Uint8Array([value]),
    blobs: [],
  };
}

/**
 * Compute the digest of the records that a device can list.
 *
 * @param store The device that reads.
 * @returns The digest, to compare with the one of the head.
 */
async function listedDigest(store: RemoteStore): Promise<string> {
  const set = new RecordSetHash();
  for (const collection of ["commit", "pack", "keyring"] as const) {
    for (const { key, cid } of (await store.listKeys(collection)).items) {
      set.add(collection, key, cid);
    }
  }
  return set.digest();
}

describe("fake server", () => {
  test("ends a page of operations in the middle of a batch", async () => {
    const server = new FakeServer({ pageSize: 2 });
    const store = server.connect();
    await store.applyWrites([commit("01"), commit("02"), commit("03")]);
    const page = await store.listOps(null);
    expect(page.ops.map((op) => op.key)).toEqual(["01", "02"]);
    const next = await store.listOps(null, page.cursor ?? "");
    expect(next.ops.map((op) => op.key)).toEqual(["03"]);
    expect(next.cursor).toBeNull();
  });

  test("announces another page after a full one, even when it is empty", async () => {
    const store = new FakeServer({ pageSize: 2 }).connect();
    await store.applyWrites([commit("01"), commit("02")]);
    const page = await store.listKeys("commit");
    expect(page.cursor).not.toBeNull();
    expect(await store.listKeys("commit", page.cursor ?? "")).toEqual({
      items: [],
      cursor: null,
    });
  });

  test("gives growing revisions while the clock goes back", async () => {
    let now = 5000;
    const store = new FakeServer({ now: () => now }).connect();
    const revs: string[] = [];
    for (const key of ["01", "02", "03"]) {
      await store.applyWrites([commit(key)]);
      revs.push((await store.getHead())?.rev ?? "");
      now -= 1000;
    }
    expect([...new Set(revs)].sort()).toEqual(revs);
    expect(revs.every((rev) => /^[2-7a-z]{13}$/.test(rev))).toBe(true);
  });

  test("counts the bytes of a pack as base64, in a body of 1,000,000 bytes", async () => {
    const store = new FakeServer().connect();
    // The names and the JSON around one pack take about 220 bytes, and the
    // pack itself 4/3 of its size.
    const pack = (size: number): RemoteWrite => ({
      collection: "pack",
      key: "aa",
      data: new Uint8Array(size),
    });
    expect((await failureOf(store.applyWrites([pack(749_900)]))).kind).toBe(
      "too-large",
    );
    await store.applyWrites([pack(749_700)]);
  });

  test("shares no byte with the devices", async () => {
    const store = new FakeServer().connect();
    const write = commit("01") as RemoteWrite & { collection: "commit" };
    const sending = store.applyWrites([write]);
    write.body[0] = 9;
    await sending;
    const read = await store.getCommit("01");
    expect(read?.body).toEqual(new Uint8Array([1]));
    read?.body.fill(9);
    expect((await store.getCommit("01"))?.body).toEqual(new Uint8Array([1]));
  });

  test("loses the answer of a write that took effect", async () => {
    const server = new FakeServer();
    const store = server.connect(({ method, when }) => {
      if (method === "applyWrites" && when === "after") {
        throw new RemoteError("offline", "NetworkError");
      }
    });
    const error = await failureOf(store.applyWrites([commit("01")]));
    expect(error.kind).toBe("offline");
    expect(await store.getCommit("01")).not.toBeNull();
    expect(server.writes).toBe(1);
  });

  test("lets another device write just before a request", async () => {
    const server = new FakeServer();
    const other = server.connect();
    const store = server.connect(async ({ method, when }) => {
      if (method === "applyWrites" && when === "before") {
        await other.applyWrites([commit("01", 2)]);
      }
    });
    const error = await failureOf(store.applyWrites([commit("01")]));
    expect(error.kind).toBe("exists");
    expect((await store.getCommit("01"))?.body).toEqual(new Uint8Array([2]));
  });

  test("fails the requests that a test chooses, without any effect", async () => {
    const server = new FakeServer();
    const store = server.connect();
    server.failNext(new RemoteError("waiting", "RateLimitExceeded"));
    server.failNext(new RemoteError("offline", "NetworkError"), "getPack");
    const error = await failureOf(store.applyWrites([commit("01")]));
    expect(error.kind).toBe("waiting");
    expect(await store.getHead()).toBeNull();
    expect((await failureOf(store.getPack("aa"))).kind).toBe("offline");
    expect(await store.getPack("aa")).toBeNull();
    expect(server.requests).toEqual([
      "applyWrites",
      "getHead",
      "getPack",
      "getPack",
    ]);
    expect(server.writes).toBe(0);
  });

  test("loses or alters a record without any operation to tell it", async () => {
    const server = new FakeServer();
    const store = server.connect();
    await store.applyWrites([commit("01"), commit("02")]);
    const before = await store.getHead();
    server.dropRecord("commit", "01");
    const dropped = await store.getHead();
    server.alterRecord("commit", "02", new Uint8Array([7]));
    const altered = await store.getHead();
    expect((before?.rev ?? "") < (dropped?.rev ?? "")).toBe(true);
    expect((dropped?.rev ?? "") < (altered?.rev ?? "")).toBe(true);
    expect((await store.listOps(before?.rev ?? null)).ops).toEqual([]);
    expect(await store.getCommit("01")).toBeNull();
    expect((await store.getCommit("02"))?.body).toEqual(new Uint8Array([7]));
    expect(await listedDigest(store)).toBe(altered?.data);
  });

  test("loses the content of a blob, and lists it unless told not to", async () => {
    const server = new FakeServer();
    const store = server.connect();
    const blob = await store.uploadBlob(new Uint8Array([1, 2]));
    server.dropBlob(blob.cid);
    const write = { ...commit("01"), blobs: [blob] } as RemoteWrite;
    expect((await failureOf(store.applyWrites([write]))).kind).toBe(
      "blob-missing",
    );
    await store.uploadBlob(new Uint8Array([1, 2]));
    await store.applyWrites([write]);
    server.dropBlob(blob.cid);
    expect(await store.getBlob(blob)).toBeNull();
    expect((await store.listBlobs()).items).toEqual([blob.cid]);
    server.dropBlob(blob.cid, false);
    expect((await store.listBlobs()).items).toEqual([]);
  });

  test("goes back to an old revision when a backup is put back", async () => {
    const server = new FakeServer();
    const store = server.connect();
    await store.applyWrites([commit("01")]);
    const head = await store.getHead();
    const restore = server.backup();
    await store.applyWrites([commit("02")]);
    restore();
    expect(await store.getHead()).toEqual(head);
    expect(await store.getCommit("02")).toBeNull();
    expect((await store.listOps(null)).ops).toHaveLength(1);
    expect(await listedDigest(store)).toBe(head?.data);
  });
});
