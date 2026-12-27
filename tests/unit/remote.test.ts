import { describe, expect, test } from "vitest";
import { classifyError } from "../../src/core/remote/errors.js";
import {
  FakeRemoteStore,
  RecordAlreadyExists,
  type RemoteWrite,
} from "../../src/core/remote/store.js";
import {
  IndexedDbLocalStore,
  MemoryLocalStore,
} from "../../src/core/store/local.js";
import "fake-indexeddb/auto";

/**
 * Build a write.
 */
function write(
  collection: string,
  key: string,
  bytes: Uint8Array,
  create = true,
): RemoteWrite {
  return { collection, key, bytes, create };
}

describe("FakeRemoteStore", () => {
  test("create on an existing key fails", async () => {
    const store = new FakeRemoteStore();
    await store.applyWrites([
      write("dev.mykiwi.vault.commit", "k1", new Uint8Array([1])),
    ]);
    await expect(
      store.applyWrites([
        write("dev.mykiwi.vault.commit", "k1", new Uint8Array([2])),
      ]),
    ).rejects.toBeInstanceOf(RecordAlreadyExists);
  });

  test("a batch is atomic", async () => {
    const store = new FakeRemoteStore();
    await store.applyWrites([
      write("dev.mykiwi.vault.commit", "k1", new Uint8Array([1])),
    ]);
    await expect(
      store.applyWrites([
        write("dev.mykiwi.vault.commit", "k2", new Uint8Array([1])),
        write("dev.mykiwi.vault.commit", "k1", new Uint8Array([2])),
      ]),
    ).rejects.toThrow();
    expect(store.records.has("dev.mykiwi.vault.commit/k2")).toBe(false);
  });

  test("listOps returns only newer operations", async () => {
    const store = new FakeRemoteStore();
    await store.applyWrites([
      write("dev.mykiwi.vault.commit", "k1", new Uint8Array([1])),
    ]);
    const head = await store.getHead();
    await store.applyWrites([
      write("dev.mykiwi.vault.commit", "k2", new Uint8Array([1])),
    ]);
    expect((await store.listOps(head.rev)).map((op) => op.key)).toEqual(["k2"]);
  });

  test("keyring marker is a conditional write", async () => {
    const store = new FakeRemoteStore();
    const record = {
      v: 1,
      keyId: new Uint8Array(16),
      slots: [],
      info: new Uint8Array(1),
    };
    await store.putKeyring(record as never, "gen-1");
    await expect(
      store.putKeyring(record as never, "gen-1"),
    ).rejects.toBeInstanceOf(RecordAlreadyExists);
  });
});

describe("classifyError", () => {
  test("classifies session, wait and file errors", () => {
    expect(classifyError({ status: 401 })).toBe("session");
    expect(classifyError({ status: 429 })).toBe("wait");
    expect(classifyError({ status: 413 })).toBe("batch");
    expect(classifyError({ status: 500 })).toBe("retry");
    expect(classifyError({ status: 404 }, true)).toBe("file");
    expect(classifyError({ status: 404 })).toBe("retry");
  });
});

describe("MemoryLocalStore", () => {
  test("round-trips values and the mirror", async () => {
    const store = new MemoryLocalStore();
    await store.set("k", "v");
    expect(await store.get("k")).toBe("v");
    await store.saveMirror(new Map([["c1", new Uint8Array([1])]]));
    expect((await store.loadMirror()).get("c1")).toEqual(new Uint8Array([1]));
  });
});

describe("IndexedDbLocalStore", () => {
  test("round-trips values and the mirror", async () => {
    const store = new IndexedDbLocalStore("test-store");
    await store.set("k", "v");
    expect(await store.get("k")).toBe("v");
    await store.saveMirror(new Map([["c1", new Uint8Array([1])]]));
    expect((await store.loadMirror()).get("c1")).toEqual(new Uint8Array([1]));
  });
});
