import "fake-indexeddb/auto";
import { forceCloseDatabase } from "fake-indexeddb";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { LocalWrite } from "../../src/core/contracts.js";
import { openIndexedDbStore } from "../../src/core/store/indexed-db.js";
import { MemoryLocalStore } from "../../src/core/store/memory.js";
import { describeLocalStore } from "../helpers/local-contract.js";

/**
 * The stores in memory: the instance itself stands for the database.
 */
const memory = new Map<string, MemoryLocalStore>();

describeLocalStore("memory", async (id) => {
  const store = memory.get(id) ?? new MemoryLocalStore();
  memory.set(id, store);
  return store;
});

describeLocalStore("IndexedDB", openIndexedDbStore);

/**
 * A write like any other one.
 */
const WRITE: LocalWrite = { table: "meta", key: "cursor", value: "a" };

describe("IndexedDB store", () => {
  /**
   * The connections opened during a test, to act on them as the system does.
   */
  const connections: IDBDatabase[] = [];

  /**
   * Open a store, and note its connection.
   *
   * @param name The name of the database.
   * @returns The opened store.
   */
  async function openNoted(name: string) {
    const original = indexedDB.open.bind(indexedDB);
    const spy = vi.spyOn(indexedDB, "open").mockImplementation((...given) => {
      const request = original(...given);
      request.addEventListener("success", () =>
        connections.push(request.result),
      );
      return request;
    });
    try {
      return await openIndexedDbStore(name);
    } finally {
      spy.mockRestore();
    }
  }

  /**
   * Get the last connection that was opened.
   *
   * @returns The one that the newest store uses.
   *
   * @throws {Error} When there is none.
   */
  function lastConnection(): IDBDatabase {
    const connection = connections[connections.length - 1];
    if (!connection) {
      throw new Error("Nothing was opened.");
    }
    return connection;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test("refuses to work once it is closed, and says so", async () => {
    const closed = { name: "StoreError", kind: "closed" };
    const store = await openIndexedDbStore("closed");
    store.close();
    await expect(store.readAll("meta")).rejects.toMatchObject(closed);
    await expect(store.write([WRITE])).rejects.toMatchObject(closed);
    await expect(store.write([])).rejects.toMatchObject(closed);
  });

  test("ends a write that was started before it was closed", async () => {
    const store = await openIndexedDbStore("closing");
    const writing = store.write([WRITE]);
    store.close();
    await writing;
    const reopened = await openIndexedDbStore("closing");
    expect(await reopened.readAll("meta")).toEqual(new Map([["cursor", "a"]]));
    reopened.close();
  });

  test("stays closed after the system closed its connection", async () => {
    const store = await openNoted("system");
    await store.write([WRITE]);
    // The types of this function name the class in place of an instance.
    const connection = lastConnection() as unknown as typeof IDBDatabase;
    forceCloseDatabase(connection);
    await expect(store.readAll("meta")).rejects.toMatchObject({
      kind: "closed",
      message: "The local database is closed: the system closed it.",
    });
    const reopened = await openIndexedDbStore("system");
    expect((await reopened.readAll("meta")).size).toBe(1);
    reopened.close();
  });

  test("is closed too when the connection is lost without any event", async () => {
    const store = await openNoted("lost");
    lastConnection().close();
    await expect(store.write([WRITE])).rejects.toMatchObject({
      kind: "closed",
      cause: { name: "InvalidStateError" },
    });
  });

  test("lets another window destroy the database", async () => {
    const [mine, theirs] = [
      await openIndexedDbStore("shared"),
      await openIndexedDbStore("shared"),
    ];
    await mine.write([WRITE]);
    await theirs.destroy();
    await expect(mine.readAll("meta")).rejects.toMatchObject({
      kind: "closed",
    });
    const reopened = await openIndexedDbStore("shared");
    expect((await reopened.readAll("meta")).size).toBe(0);
    reopened.close();
  });

  test("fails, and keeps nothing, when the disk is full at the very end", async () => {
    const store = await openNoted("full");
    const connection = lastConnection();
    const start = connection.transaction.bind(connection);
    vi.spyOn(connection, "transaction").mockImplementationOnce((...given) => {
      const transaction = start(...given);
      const table = transaction.objectStore("meta");
      // This request succeeds after the ones of the store, and then the whole
      // transaction is refused.
      queueMicrotask(() => {
        table.count().onsuccess = () => transaction.abort();
      });
      return transaction;
    });
    await expect(store.write([WRITE])).rejects.toMatchObject({
      kind: "failed",
    });
    expect((await store.readAll("meta")).size).toBe(0);
    await store.write([WRITE]);
    expect((await store.readAll("meta")).size).toBe(1);
    store.close();
  });

  test("asks the system to write on the disk before it answers", async () => {
    const store = await openNoted("strict");
    const durabilities: (string | undefined)[] = [];
    const connection = lastConnection();
    const start = connection.transaction.bind(connection);
    vi.spyOn(connection, "transaction").mockImplementation(
      (tables, mode, options) => {
        durabilities.push(options?.durability);
        return start(tables, mode, options);
      },
    );
    await store.write([WRITE]);
    expect(durabilities).toEqual(["strict"]);
    store.close();
  });

  test("tells why the database cannot be opened", async () => {
    const newer = indexedDB.open("newer", 99);
    await new Promise((resolve) => {
      newer.onsuccess = resolve;
    });
    newer.result.close();
    await expect(openIndexedDbStore("newer")).rejects.toMatchObject({
      name: "StoreError",
      kind: "unavailable",
      cause: { name: "VersionError" },
    });
    vi.stubGlobal("indexedDB", undefined);
    await expect(openIndexedDbStore("none")).rejects.toMatchObject({
      kind: "unavailable",
    });
  });
});
