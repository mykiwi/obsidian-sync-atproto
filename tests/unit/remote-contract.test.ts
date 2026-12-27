import { describe, expect, test } from "vitest";
import {
  RecordAlreadyExists,
  RecordNotFound,
  FakeRemoteStore,
} from "../../src/core/remote/store.js";
import { sampleKeyring, write } from "../../src/core/remote/contract.js";
import { COMMIT_NSID, PACK_NSID } from "../../src/core/format/nsid.js";

describe("FakeRemoteStore contract", () => {
  test("create on an existing key fails and batches are atomic", async () => {
    const store = new FakeRemoteStore();
    await store.applyWrites([write(COMMIT_NSID, "k1", new Uint8Array([1]))]);
    await expect(
      store.applyWrites([write(COMMIT_NSID, "k1", new Uint8Array([2]))]),
    ).rejects.toBeInstanceOf(RecordAlreadyExists);
    await expect(
      store.applyWrites([
        write(COMMIT_NSID, "k2", new Uint8Array([1])),
        write(COMMIT_NSID, "k1", new Uint8Array([2])),
      ]),
    ).rejects.toThrow();
    expect(store.records.has(`${COMMIT_NSID}/k2`)).toBe(false);
  });

  test("listOps returns only newer operations in order", async () => {
    const store = new FakeRemoteStore();
    await store.applyWrites([write(COMMIT_NSID, "k1", new Uint8Array([1]))]);
    const head = await store.getHead();
    await store.applyWrites([
      write(PACK_NSID, "p1", new Uint8Array([1])),
      write(COMMIT_NSID, "k2", new Uint8Array([1])),
    ]);
    expect((await store.listOps(head.rev)).map((op) => op.key)).toEqual([
      "p1",
      "k2",
    ]);
    await expect(store.getCommit("missing")).rejects.toBeInstanceOf(
      RecordNotFound,
    );
  });

  test("blobs upload and read back, keyring marker is conditional", async () => {
    const store = new FakeRemoteStore();
    const ref = await store.uploadBlob(new Uint8Array([9]));
    expect(await store.getBlobPack(ref)).toEqual(new Uint8Array([9]));
    await store.putKeyring(sampleKeyring(), "gen-1");
    await expect(
      store.putKeyring(sampleKeyring(), "gen-1"),
    ).rejects.toBeInstanceOf(RecordAlreadyExists);
    expect((await store.getKeyring())?.v).toBe(1);
  });
});
