/**
 * The local persistent state of one vault.
 */
export interface LocalStore {
  /**
   * Load the mirror of the journal.
   *
   * @returns The commits loaded from the mirror.
   */
  loadMirror(): Promise<Map<string, Uint8Array>>;

  /**
   * Save the mirror of the journal.
   *
   * @param mirror The commits, keyed by commit key.
   */
  saveMirror(mirror: Map<string, Uint8Array>): Promise<void>;

  /**
   * Load a value.
   *
   * @param key The storage key.
   * @returns The value found, or `null`.
   */
  get(key: string): Promise<string | null>;

  /**
   * Save a value.
   *
   * @param key The storage key.
   * @param value The value to store.
   */
  set(key: string, value: string): Promise<void>;

  /**
   * Delete a value.
   *
   * @param key The storage key.
   */
  remove(key: string): Promise<void>;

  /**
   * Load the file index.
   *
   * @returns The index loaded from storage.
   */
  loadIndex(): Promise<Map<string, string>>;

  /**
   * Save the file index.
   *
   * @param index The index to store.
   */
  saveIndex(index: Map<string, string>): Promise<void>;

  /**
   * Load the pending batch stored.
   *
   * @returns The pending batch found, or `null`.
   */
  loadPending(): Promise<string | null>;

  /**
   * Save the pending batch stored.
   *
   * @param pending The pending batch JSON to store, or `null` to clear.
   */
  savePending(pending: string | null): Promise<void>;

  /**
   * Load the reception cursor.
   *
   * @returns The cursor found, or `""`.
   */
  loadCursor(): Promise<string>;

  /**
   * Save the reception cursor.
   *
   * @param cursor The cursor to store.
   */
  saveCursor(cursor: string): Promise<void>;
}

/**
 * The in-memory implementation of the local store.
 */
export class MemoryLocalStore implements LocalStore {
  /**
   * The in-memory values stored.
   */
  values = new Map<string, string>();

  /**
   * The in-memory mirror of the journal.
   */
  mirror = new Map<string, Uint8Array>();

  /**
   * Load the mirror of the journal.
   *
   * @returns The commits loaded from the mirror.
   */
  async loadMirror(): Promise<Map<string, Uint8Array>> {
    return new Map(this.mirror);
  }

  /**
   * Save the mirror of the journal.
   *
   * @param mirror The commits, keyed by commit key.
   */
  async saveMirror(mirror: Map<string, Uint8Array>): Promise<void> {
    this.mirror = new Map(mirror);
  }

  /**
   * Load a value.
   *
   * @param key The storage key.
   * @returns The value found, or `null`.
   */
  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  /**
   * Save a value.
   *
   * @param key The storage key.
   * @param value The value to store.
   */
  async set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  /**
   * Delete a value.
   *
   * @param key The storage key.
   */
  async remove(key: string): Promise<void> {
    this.values.delete(key);
  }

  /**
   * Load the file index.
   *
   * @returns The index loaded from storage.
   */
  async loadIndex(): Promise<Map<string, string>> {
    const raw = this.values.get("index");
    return raw ? new Map(JSON.parse(raw) as [string, string][]) : new Map();
  }

  /**
   * Save the file index.
   *
   * @param index The index to store.
   */
  async saveIndex(index: Map<string, string>): Promise<void> {
    this.values.set("index", JSON.stringify([...index]));
  }

  /**
   * Load the pending batch stored.
   *
   * @returns The pending batch found, or `null`.
   */
  async loadPending(): Promise<string | null> {
    return this.values.get("pending") ?? null;
  }

  /**
   * Save the pending batch stored.
   *
   * @param pending The pending batch JSON to store, or `null` to clear.
   */
  async savePending(pending: string | null): Promise<void> {
    if (pending === null) {
      this.values.delete("pending");
    } else {
      this.values.set("pending", pending);
    }
  }

  /**
   * Load the reception cursor.
   *
   * @returns The cursor found, or `""`.
   */
  async loadCursor(): Promise<string> {
    return this.values.get("cursor") ?? "";
  }

  /**
   * Save the reception cursor.
   *
   * @param cursor The cursor to store.
   */
  async saveCursor(cursor: string): Promise<void> {
    this.values.set("cursor", cursor);
  }
}

/**
 * The IndexedDB implementation of the local store.
 */
export class IndexedDbLocalStore implements LocalStore {
  /**
   * The database name used.
   */
  readonly name: string;

  /**
   * The database handle, opened lazily.
   */
  private db: IDBDatabase | null = null;

  /**
   * Create a new IndexedDB local store instance.
   *
   * @param name The database name.
   */
  constructor(name: string) {
    this.name = name;
  }

  /**
   * Open the database.
   *
   * @returns The opened database handle.
   */
  private async open(): Promise<IDBDatabase> {
    if (this.db) {
      return this.db;
    }
    this.db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.name, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        database.createObjectStore("kv");
        database.createObjectStore("mirror", { keyPath: "key" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(request.error ?? new Error("IndexedDB request failed."));
    });
    return this.db;
  }

  /**
   * Run a transaction.
   *
   * @param store The object store name.
   * @param mode The transaction mode.
   * @param run The transaction work.
   * @returns The transaction result.
   */
  private async run<T>(
    store: string,
    mode: IDBTransactionMode,
    run: (objectStore: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const database = await this.open();
    return new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(store, mode);
      const request = run(transaction.objectStore(store));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(request.error ?? new Error("IndexedDB request failed."));
    });
  }

  /**
   * Load the mirror of the journal.
   *
   * @returns The commits loaded from the mirror.
   */
  async loadMirror(): Promise<Map<string, Uint8Array>> {
    const rows = await this.run<{ key: string; bytes: Uint8Array }[]>(
      "mirror",
      "readonly",
      (store) =>
        store.getAll() as IDBRequest<{ key: string; bytes: Uint8Array }[]>,
    );
    return new Map(rows.map((row) => [row.key, row.bytes]));
  }

  /**
   * Save the mirror of the journal.
   *
   * @param mirror The commits, keyed by commit key.
   */
  async saveMirror(mirror: Map<string, Uint8Array>): Promise<void> {
    const database = await this.open();
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction("mirror", "readwrite");
      const store = transaction.objectStore("mirror");
      store.clear();
      for (const [key, bytes] of mirror) {
        store.put({ key, bytes });
      }
      transaction.oncomplete = () => resolve();
      transaction.onerror = () =>
        reject(transaction.error ?? new Error("IndexedDB transaction failed."));
    });
  }

  /**
   * Load a value.
   *
   * @param key The storage key.
   * @returns The value found, or `null`.
   */
  async get(key: string): Promise<string | null> {
    const value = await this.run<string | undefined>(
      "kv",
      "readonly",
      (store) => store.get(key) as IDBRequest<string | undefined>,
    );
    return value ?? null;
  }

  /**
   * Save a value.
   *
   * @param key The storage key.
   * @param value The value to store.
   */
  async set(key: string, value: string): Promise<void> {
    await this.run("kv", "readwrite", (store) => store.put(value, key));
  }

  /**
   * Delete a value.
   *
   * @param key The storage key.
   */
  async remove(key: string): Promise<void> {
    await this.run("kv", "readwrite", (store) => store.delete(key));
  }

  /**
   * Load the file index.
   *
   * @returns The index loaded from storage.
   */
  async loadIndex(): Promise<Map<string, string>> {
    const raw = await this.get("index");
    return raw ? new Map(JSON.parse(raw) as [string, string][]) : new Map();
  }

  /**
   * Save the file index.
   *
   * @param index The index to store.
   */
  async saveIndex(index: Map<string, string>): Promise<void> {
    await this.set("index", JSON.stringify([...index]));
  }

  /**
   * Load the pending batch stored.
   *
   * @returns The pending batch found, or `null`.
   */
  async loadPending(): Promise<string | null> {
    return this.get("pending");
  }

  /**
   * Save the pending batch stored.
   *
   * @param pending The pending batch JSON to store, or `null` to clear.
   */
  async savePending(pending: string | null): Promise<void> {
    if (pending === null) {
      await this.remove("pending");
    } else {
      await this.set("pending", pending);
    }
  }

  /**
   * Load the reception cursor.
   *
   * @returns The cursor found, or `""`.
   */
  async loadCursor(): Promise<string> {
    return (await this.get("cursor")) ?? "";
  }

  /**
   * Save the reception cursor.
   *
   * @param cursor The cursor to store.
   */
  async saveCursor(cursor: string): Promise<void> {
    await this.set("cursor", cursor);
  }
}
