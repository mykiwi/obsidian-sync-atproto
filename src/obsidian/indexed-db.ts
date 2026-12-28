import type {
  LocalStore,
  LocalTables,
  LocalWrite,
  TableName,
} from "../core/contracts.js";

/**
 * The version of the database layout.
 */
const LAYOUT_VERSION = 1;

/**
 * The tables to create, as a record so that the compiler refuses a missing one.
 */
const TABLES: Record<TableName, true> = {
  commits: true,
  index: true,
  intents: true,
  requests: true,
  events: true,
  aside: true,
  problems: true,
  packs: true,
  ready: true,
  refusals: true,
  hashes: true,
  meta: true,
};

/**
 * The failure of a local store.
 */
export class StoreError extends Error {
  /**
   * The nature of the failure: the database cannot be opened, its connection
   * is closed, or an operation failed without any effect.
   */
  readonly kind: "unavailable" | "closed" | "failed";

  /**
   * The underlying error, when there is one.
   */
  readonly cause: unknown;

  /**
   * Create a new store error instance.
   *
   * @param kind The nature of the failure.
   * @param message The technical message.
   * @param cause The underlying error.
   */
  constructor(kind: StoreError["kind"], message: string, cause?: unknown) {
    super(message);
    this.name = "StoreError";
    this.kind = kind;
    this.cause = cause;
  }
}

/**
 * The local store kept in an IndexedDB database.
 */
class IndexedDbStore implements LocalStore {
  /**
   * The open connection.
   */
  private readonly database: IDBDatabase;

  /**
   * The reason the connection is closed, or `null` while it is usable.
   */
  private closed: string | null = null;

  /**
   * Create a new IndexedDB store instance.
   *
   * @param database The open connection.
   */
  constructor(database: IDBDatabase) {
    this.database = database;
    // Another window that deletes or upgrades the database waits for this
    // connection to close.
    database.onversionchange = () => {
      this.release("another window deleted or upgraded it");
    };
    // Reopening here could silently give an empty database, so the owner of
    // the store decides what to do.
    database.onclose = () => {
      this.release("the system closed it");
    };
  }

  /**
   * Read a whole table.
   *
   * @param table The table to read.
   * @returns The rows by key, in the order of the keys.
   *
   * @throws {StoreError} When the store is closed or the reading fails.
   */
  async readAll<T extends TableName>(
    table: T,
  ): Promise<Map<string, LocalTables[T]>> {
    const rows = new Map<string, LocalTables[T]>();
    await this.run([table], "readonly", (transaction) => {
      const store = transaction.objectStore(table);
      const keys = store.getAllKeys();
      const values = store.getAll();
      // Requests of one transaction succeed in order, so the keys are there.
      values.onsuccess = () => {
        keys.result.forEach((key, position) => {
          rows.set(key as string, values.result[position] as LocalTables[T]);
        });
      };
    });
    return rows;
  }

  /**
   * Apply writes in one transaction: all of them, or none.
   *
   * @param writes The writes to apply, in order.
   *
   * @throws {StoreError} When the store is closed or a write fails.
   */
  async write(writes: LocalWrite[]): Promise<void> {
    const tables = [...new Set(writes.map((write) => write.table))];
    await this.run(tables, "readwrite", (transaction) => {
      for (const { table, key, value } of writes) {
        const store = transaction.objectStore(table);
        if (value === undefined) {
          store.delete(key);
        } else {
          store.put(value, key);
        }
      }
    });
  }

  /**
   * Release the underlying database.
   */
  close(): void {
    this.release("it was released");
  }

  /**
   * Delete everything that the store holds.
   *
   * @throws {StoreError} When the database cannot be deleted.
   */
  async destroy(): Promise<void> {
    this.release("it was destroyed");
    const name = this.database.name;
    await new Promise<void>((resolve, reject) => {
      const fail = (cause: unknown) => {
        reject(
          new StoreError("failed", "Cannot delete the local database.", cause),
        );
      };
      try {
        // A blocked deletion goes on once the other connections are closed, so
        // that event is not a failure.
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => fail(request.error);
      } catch (error) {
        fail(error);
      }
    });
  }

  /**
   * Close the connection and refuse the next operations.
   *
   * @param reason The reason to give to the next callers.
   */
  private release(reason: string): void {
    // The first reason is the one that explains the failures.
    this.closed ??= reason;
    this.database.close();
  }

  /**
   * Run one transaction, and wait until it is committed.
   *
   * @param tables The tables that the transaction covers.
   * @param mode The transaction mode.
   * @param work The function that sends the requests.
   *
   * @throws {StoreError} When the store is closed or the transaction aborts.
   */
  private async run(
    tables: TableName[],
    mode: "readonly" | "readwrite",
    work: (transaction: IDBTransaction) => void,
  ): Promise<void> {
    if (this.closed !== null) {
      throw new StoreError(
        "closed",
        `The local database is closed: ${this.closed}.`,
      );
    }
    if (tables.length === 0) {
      // IndexedDB refuses a transaction without any table.
      return;
    }
    let transaction: IDBTransaction;
    try {
      // The state must survive a power loss, because the disk of the vault
      // does. Engines that do not know the option ignore it.
      transaction = this.database.transaction(tables, mode, {
        durability: "strict",
      });
    } catch (error) {
      // The connection can be lost before the event that announces it.
      const lost = (error as Error).name === "InvalidStateError";
      throw new StoreError(
        lost ? "closed" : "failed",
        "Cannot start a transaction of the local database.",
        error,
      );
    }
    await new Promise<void>((resolve, reject) => {
      let thrown: unknown;
      transaction.oncomplete = () => resolve();
      // A failed request aborts its transaction, and so does a full disk
      // during the commit, after every request succeeded.
      transaction.onabort = () => {
        reject(
          new StoreError(
            "failed",
            "A transaction of the local database failed.",
            thrown ?? transaction.error,
          ),
        );
      };
      try {
        work(transaction);
      } catch (error) {
        // A value that cannot be stored throws at once, and the requests
        // already sent would still be committed.
        thrown = error;
        transaction.abort();
      }
    });
  }
}

/**
 * Open a local store, and create its database when it does not exist.
 *
 * @param name The name of the database.
 * @returns The opened store.
 *
 * @throws {StoreError} When the database cannot be opened.
 */
export async function openIndexedDbStore(name: string): Promise<LocalStore> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const fail = (cause: unknown) => {
      reject(
        new StoreError("unavailable", "Cannot open the local database.", cause),
      );
    };
    try {
      const request = indexedDB.open(name, LAYOUT_VERSION);
      request.onupgradeneeded = () => {
        for (const table of Object.keys(TABLES)) {
          request.result.createObjectStore(table);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => fail(request.error);
    } catch (error) {
      fail(error);
    }
  });
  return new IndexedDbStore(database);
}
