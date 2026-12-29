import { describe, expect, test } from "vitest";
import type {
  LocalStore,
  LocalTables,
  LocalWrite,
  MetaValues,
  PendingBatch,
  TableName,
} from "../../src/core/contracts.js";

/**
 * Get bytes that are not at the start of their buffer.
 *
 * @param first The value of the first byte.
 * @returns A view of three bytes.
 */
function bytes(first: number): Uint8Array {
  return new Uint8Array([99, first, first + 1, 0, 99]).subarray(1, 4);
}

/**
 * The hash used where any one will do.
 */
const HASH = "ab".repeat(32);

/**
 * A blob reference used where any one will do.
 */
const BLOB = {
  cid: "bafkreih4h56vos3wvaemwap6h27adbjmura6yt7wz7yweh46foqa5cxl2y",
  mimeType: "application/octet-stream",
  size: 12,
};

/**
 * Get a value for each name of the `meta` table.
 *
 * @returns The values, new at each call.
 */
function metaRows(): MetaValues {
  return {
    cursor: "3n5myowedbf2j",
    setHash: new Uint8Array(2048).fill(7),
    firstRead: { rev: "3n5myowedbf2j", cursor: null },
    lastTime: 1_700_000_000_000,
    lastCheck: 0,
    lastRehash: 1,
    packTarget: 4_194_304,
    pending: {
      writes: [
        { collection: "pack", key: "aa", data: bytes(1) },
        { collection: "commit", key: "01", body: bytes(4), blobs: [BLOB] },
      ],
      items: [
        { commit: "01", file: "f1", entry: indexRow("a.md") },
        { commit: "01", file: "f2", entry: null },
        { commit: "01", file: "f3" },
      ],
      requests: ["r1"],
    },
    keyring: {
      record: {
        v: 1,
        keyId: bytes(1),
        slots: [
          { kdf: { name: "hkdf-sha256", salt: bytes(2) }, wrapped: bytes(3) },
        ],
        info: new Uint8Array(0),
      },
      cid: null,
      gen: 2,
    },
    held: [{ file: "f1", base: "01", path: "a.md", side: "local" }],
    approved: [],
    firstDone: false,
    keepLocal: true,
    receiving: true,
  };
}

/**
 * Create an index entry.
 *
 * @param path Where the file is, in the vault and on the disk.
 * @returns A new row at each call.
 */
function indexRow(path: string): LocalTables["index"] {
  return {
    file: "f1",
    path,
    localPath: path,
    base: null,
    hash: HASH,
    size: 3,
    mtime: -1,
    frozen: true,
  };
}

/**
 * Get a row for each of the other tables.
 *
 * @returns The rows, new at each call.
 */
function rows(): Omit<LocalTables, "meta"> {
  return {
    commits: {
      key: "01",
      cid: BLOB.cid,
      body: {
        v: 1,
        at: 1_700_000_000_000,
        device: { id: "d1", name: "Téléphone 📱" },
        changes: [{ file: "f1", parents: ["00"], path: "é/a.md" }],
      } as unknown as LocalTables["commits"]["body"],
      blobs: [BLOB],
    },
    index: indexRow("é/a.md"),
    intents: {
      file: "f1",
      kind: "move",
      from: "a.md",
      temp: "a.tmp",
      to: "b.md",
      expected: HASH,
      target: "01",
      hash: HASH,
      tries: 1,
    },
    requests: {
      id: "r1",
      kind: "resolve",
      copy: "f2",
      action: "keep-both",
      seen: "019bc0fe9f19",
    },
    events: { kind: "rename", from: "a.md", to: "b.md" },
    aside: {
      key: "02",
      cid: BLOB.cid,
      reason: "Cannot open.",
      newer: false,
      reader: "0.1.0",
    },
    problems: {
      subject: "f1",
      path: "a.md",
      code: "read-failed",
      detail: "",
      since: 1,
      lastTry: 2,
      tries: 3,
    },
    packs: { cid: null, available: false },
    ready: {
      packId: "aa",
      blob: BLOB,
      spans: [{ hash: HASH, at: 0, offset: 8, length: 3 }],
    },
    refusals: { code: "too-large", detail: "413" },
    hashes: { size: 3, mtime: 4, hash: HASH },
  };
}

/**
 * Prepare a write in the `hashes` table.
 *
 * @param key The path of the file.
 * @param size The number that tells the rows apart.
 * @returns One item for a list of writes.
 */
function hashWrite(key: string, size: number): LocalWrite {
  return { table: "hashes", key, value: { size, mtime: 0, hash: HASH } };
}

/**
 * Get the content of a table, by key.
 *
 * @template T The name of the table.
 *
 * @param store The store to read.
 * @param table The name of the table.
 * @returns The keys and rows, in the order of the store.
 */
async function entries<T extends TableName>(
  store: LocalStore,
  table: T,
): Promise<[string, LocalTables[T]][]> {
  return [...(await store.readAll(table))];
}

/**
 * Change a batch at every depth, as a careless caller could.
 *
 * @param batch The batch to change.
 */
function spoil(batch: PendingBatch): void {
  for (const write of batch.writes) {
    (write.collection === "pack" ? write.data : write.body).fill(9);
  }
  batch.writes.pop();
  for (const item of batch.items) {
    item.file = "changed";
    if (item.entry) {
      item.entry.path = "changed.md";
    }
  }
  batch.requests.push("changed");
}

/**
 * Check a local store against the rules that the engine relies on.
 *
 * @param name The store to announce in the report.
 * @param open Opens the store of an identifier, the same one at each call.
 */
export function describeLocalStore(
  name: string,
  open: (id: string) => Promise<LocalStore>,
): void {
  describe(`local store contract: ${name}`, () => {
    let count = 0;
    const newId = () => `contract-${name}-${count++}`;

    for (const table of Object.keys(rows()) as (keyof ReturnType<
      typeof rows
    >)[]) {
      test(`gives back a row of the ${table} table as it was written`, async () => {
        const store = await open(newId());
        expect(await entries(store, table)).toEqual([]);
        await store.write([
          { table, key: "k", value: rows()[table] } as LocalWrite,
        ]);
        expect(await entries(store, table)).toStrictEqual([
          ["k", rows()[table]],
        ]);
        store.close();
      });
    }

    test("gives back every single value as it was written", async () => {
      const store = await open(newId());
      const values = Object.entries<MetaValues[keyof MetaValues]>({
        ...metaRows(),
      });
      await store.write(
        values.map(([key, value]) => ({ table: "meta", key, value })),
      );
      expect(Object.fromEntries(await store.readAll("meta"))).toStrictEqual(
        metaRows(),
      );
      store.close();
    });

    test("gives the rows in the order of their keys", async () => {
      const store = await open(newId());
      const keys = [
        "b",
        "a/b",
        "é",
        "B",
        "a",
        "\u{1F600}",
        "\uFF21",
        "10",
        "9",
      ];
      await store.write(keys.map((key, at) => hashWrite(key, at)));
      await store.write([hashWrite("a.md", 100)]);
      const read = await entries(store, "hashes");
      expect(read.map(([key]) => key)).toEqual([...keys, "a.md"].sort());
      store.close();
    });

    test("applies the writes of a list in order", async () => {
      const store = await open(newId());
      const gone = { table: "hashes", key: "b", value: undefined } as const;
      await store.write([
        hashWrite("a", 1),
        hashWrite("b", 1),
        hashWrite("a", 2),
        gone,
        { table: "hashes", key: "never", value: undefined },
      ]);
      const read = await entries(store, "hashes");
      expect(read.map(([key, row]) => [key, row.size])).toEqual([["a", 2]]);
      store.close();
    });

    test("keeps the order of writes that were not awaited", async () => {
      const store = await open(newId());
      await Promise.all([
        store.write([hashWrite("a", 1), hashWrite("b", 1)]),
        store.write([hashWrite("a", 2)]),
        store.write([]),
      ]);
      const read = await entries(store, "hashes");
      expect(read.map(([key, row]) => [key, row.size])).toEqual([
        ["a", 2],
        ["b", 1],
      ]);
      store.close();
    });

    test("writes nothing at all when one value cannot be stored", async () => {
      const store = await open(newId());
      await store.write([hashWrite("old", 1), hashWrite("same", 1)]);
      const broken = {
        table: "requests",
        key: "r1",
        value: { id: "r1", kind: "continue", file: () => "f1" },
      } as unknown as LocalWrite;
      await expect(
        store.write([
          hashWrite("same", 2),
          { table: "hashes", key: "old", value: undefined },
          { table: "meta", key: "cursor", value: "3n5myowedbf2j" },
          broken,
          hashWrite("new", 1),
        ]),
      ).rejects.toMatchObject({ name: "StoreError", kind: "failed" });
      const read = await entries(store, "hashes");
      expect(read.map(([key, row]) => [key, row.size])).toEqual([
        ["old", 1],
        ["same", 1],
      ]);
      expect(await entries(store, "meta")).toEqual([]);
      expect(await entries(store, "requests")).toEqual([]);
      await store.write([hashWrite("new", 1)]);
      expect((await store.readAll("hashes")).size).toBe(3);
      store.close();
    });

    test("keeps what a row was when it was written, whatever its caller does", async () => {
      const store = await open(newId());
      const setHash = new Uint8Array([1, 2, 3]);
      const { pending } = metaRows();
      const writing = store.write([
        { table: "meta", key: "setHash", value: setHash },
        { table: "meta", key: "pending", value: pending },
      ]);
      // The caller does not have to wait before it goes on with its objects.
      setHash[0] = 9;
      spoil(pending);
      await writing;
      const read = await store.readAll("meta");
      expect(read.get("setHash")).toEqual(new Uint8Array([1, 2, 3]));
      expect(read.get("pending")).toStrictEqual(metaRows().pending);
      store.close();
    });

    test("keeps its rows when a caller changes what it read", async () => {
      const store = await open(newId());
      await store.write([
        { table: "meta", key: "setHash", value: new Uint8Array([1, 2, 3]) },
        { table: "meta", key: "pending", value: metaRows().pending },
      ]);
      const [first, twin] = await Promise.all([
        store.readAll("meta"),
        store.readAll("meta"),
      ]);
      (first.get("setHash") as Uint8Array).fill(9);
      spoil(first.get("pending") as MetaValues["pending"]);
      first.delete("setHash");
      for (const read of [twin, await store.readAll("meta")]) {
        expect(read.get("setHash")).toEqual(new Uint8Array([1, 2, 3]));
        expect(read.get("pending")).toStrictEqual(metaRows().pending);
      }
      store.close();
    });

    test("keeps everything after it was closed and opened again", async () => {
      const id = newId();
      const store = await open(id);
      const all = rows();
      const tables = Object.keys(all) as (keyof typeof all)[];
      await store.write([
        ...tables.map(
          (table) => ({ table, key: "k", value: all[table] }) as LocalWrite,
        ),
        // The two values that nothing can rebuild.
        { table: "meta", key: "cursor", value: metaRows().cursor },
        { table: "meta", key: "pending", value: metaRows().pending },
      ]);
      store.close();
      const reopened = await open(id);
      for (const table of tables) {
        expect(await entries(reopened, table)).toStrictEqual([
          ["k", rows()[table]],
        ]);
      }
      expect(await entries(reopened, "meta")).toStrictEqual([
        ["cursor", metaRows().cursor],
        ["pending", metaRows().pending],
      ]);
      reopened.close();
    });

    test("is empty when it is opened again after its destruction", async () => {
      const id = newId();
      const store = await open(id);
      await store.write([
        hashWrite("a", 1),
        { table: "index", key: "f1", value: indexRow("a.md") },
      ]);
      await store.destroy();
      const reopened = await open(id);
      expect(await entries(reopened, "hashes")).toEqual([]);
      expect(await entries(reopened, "index")).toEqual([]);
      await reopened.write([hashWrite("b", 1)]);
      expect((await reopened.readAll("hashes")).size).toBe(1);
      reopened.close();
    });

    test("is destroyed after it was closed, and even twice", async () => {
      const id = newId();
      const store = await open(id);
      await store.write([hashWrite("a", 1)]);
      store.close();
      await store.destroy();
      await store.destroy();
      const reopened = await open(id);
      expect(await entries(reopened, "hashes")).toEqual([]);
      reopened.close();
    });

    test("does not mix two identifiers", async () => {
      const [a, b] = [await open(newId()), await open(newId())];
      await a.write([hashWrite("a", 1)]);
      expect((await b.readAll("hashes")).size).toBe(0);
      await b.destroy();
      expect((await a.readAll("hashes")).size).toBe(1);
      a.close();
    });
  });
}
