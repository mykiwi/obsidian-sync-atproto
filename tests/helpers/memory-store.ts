import type {
  LocalStore,
  LocalTables,
  LocalWrite,
  TableName,
} from "../../src/core/contracts.js";
import { StoreError } from "../../src/core/store/indexed-db.js";

/**
 * Copy a row, so that the copy shares nothing with the original.
 *
 * @param value The plain data to copy.
 * @returns The deep copy.
 *
 * @throws {StoreError} When the row holds anything else than plain data.
 */
function copyRow<T>(value: T): T;
function copyRow(value: unknown): unknown {
  if (typeof value === "function" || typeof value === "symbol") {
    throw new StoreError("failed", `Cannot store a ${typeof value}.`);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (value instanceof Uint8Array) {
    return new Uint8Array(value);
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => copyRow(item));
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    // A database would drop the class of the object without a word.
    throw new StoreError("failed", "Cannot store an instance of a class.");
  }
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, copyRow(item)]),
  );
}

/**
 * The local store kept in memory, which copies values in and out like a
 * database does.
 */
export class MemoryLocalStore implements LocalStore {
  /**
   * The rows of each table that was written, by key.
   */
  private readonly tables = new Map<TableName, Map<string, unknown>>();

  /**
   * Read a whole table.
   *
   * @param table The table to read.
   * @returns The rows by key, in the order of the keys.
   */
  async readAll<T extends TableName>(
    table: T,
  ): Promise<Map<string, LocalTables[T]>> {
    const rows = this.tables.get(table) ?? new Map<string, unknown>();
    // The default order compares UTF-16 code units, as IndexedDB does.
    return new Map(
      [...rows.keys()]
        .sort()
        .map((key) => [key, copyRow(rows.get(key)) as LocalTables[T]]),
    );
  }

  /**
   * Apply writes in one transaction: all of them, or none.
   *
   * @param writes The writes to apply, in order.
   *
   * @throws {StoreError} When a value is not plain data.
   */
  async write(writes: LocalWrite[]): Promise<void> {
    // Copying is the only step that can fail, so it comes before any change.
    const copies = writes.map((write) => copyRow(write));
    for (const { table, key, value } of copies) {
      const rows = this.tables.get(table) ?? new Map<string, unknown>();
      this.tables.set(table, rows);
      if (value === undefined) {
        rows.delete(key);
      } else {
        rows.set(key, value);
      }
    }
  }

  /**
   * Keep the rows, since there is no database to release and the same instance
   * stands for the reopened store.
   */
  close(): void {}

  /**
   * Delete everything that the store holds.
   */
  async destroy(): Promise<void> {
    this.tables.clear();
  }
}
