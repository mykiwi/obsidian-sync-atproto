import {
  type InternalStateData,
  type Key,
  type Session,
  type SessionStore,
  type StateStore,
  WebcryptoKey,
} from "@atproto/oauth-client-browser";
import type { AuthDatabase } from "../core/auth/database.js";
import { StoreError } from "../core/errors.js";

/**
 * The version of the database layout.
 */
const LAYOUT_VERSION = 1;

/**
 * The time during which a started sign-in can be finished, in milliseconds.
 *
 * The server gives up long before, so this only bounds the life of a secret.
 */
const SIGN_IN_LIFE = 3_600_000;

/**
 * The time after which a started sign-in is forgotten, in milliseconds.
 *
 * Until then, a late return can be told from one that belongs to another vault.
 */
const SIGN_IN_TRACE = 86_400_000;

/**
 * The tables of the database.
 */
type AuthTable = "state" | "session";

/**
 * A stored value, whose key pair is kept as the browser made it.
 *
 * The private key cannot be exported, so no text can hold it: only the browser
 * knows how to copy the pair into its database.
 */
interface AuthRow {
  /**
   * The time of the writing, in milliseconds.
   */
  at: number;

  /**
   * The name of the key pair.
   */
  keyId: string | undefined;

  /**
   * The key pair that proves that the tokens are ours.
   */
  keyPair: CryptoKeyPair;

  /**
   * The other fields of the value.
   */
  fields: Record<string, unknown>;
}

/**
 * The sign-ins and sessions of one vault, in a database of their own.
 *
 * The database of the library has a fixed name: two vaults of one account would
 * end the session of each other.
 *
 * Each operation opens the database, because the system closes the connections
 * of an application that stays in the background.
 */
export class IndexedDbAuthDatabase implements AuthDatabase {
  /**
   * The sign-ins that wait for the return of the user.
   */
  readonly states: StateStore;

  /**
   * The sessions, by account.
   */
  readonly sessions: SessionStore;

  /**
   * The name of the database, unique for this vault on this device.
   */
  readonly name: string;

  /**
   * The clock, in milliseconds.
   */
  readonly #now: () => number;

  /**
   * How far the database is from its first use to its deletion.
   */
  #life: "open" | "ending" | "deleted" = "open";

  /**
   * Create a new sign-in database instance.
   *
   * @param name The name of the database, unique for this vault.
   * @param now The clock, in milliseconds.
   */
  constructor(name: string, now: () => number = Date.now) {
    this.name = name;
    this.#now = now;
    this.sessions = this.#storeOf<Session>("session");
    const states = this.#storeOf<InternalStateData>("state");
    this.states = {
      ...states,
      get: async (key) =>
        (await this.statusOf(key)) === "pending" ? states.get(key) : undefined,
      set: async (key, value) => {
        await this.#forgetOldSignIns();
        await states.set(key, value);
      },
    };
  }

  /**
   * Get what became of a sign-in.
   *
   * @param state The value that names the sign-in.
   * @returns Whether it waits, came too late, or did not start here.
   *
   * @throws {StoreError} When the database cannot be read.
   */
  async statusOf(state: string): Promise<"pending" | "expired" | "unknown"> {
    const row = await this.#row("state", state);
    if (!row) {
      return "unknown";
    }
    return this.#now() - row.at < SIGN_IN_LIFE ? "pending" : "expired";
  }

  /**
   * List the accounts that have a session.
   *
   * @returns The identifiers of the accounts.
   *
   * @throws {StoreError} When the database cannot be read.
   */
  async accounts(): Promise<string[]> {
    return (await this.#run("session", "readonly", (table) =>
      table.getAllKeys(),
    )) as string[];
  }

  /**
   * Refuse every new value from now on, before the deletion.
   *
   * A request that is still running would otherwise create the database again,
   * under a name that nobody knows anymore.
   */
  end(): void {
    this.#life = "ending";
  }

  /**
   * Delete everything that the database holds. It stays empty afterwards.
   *
   * @throws {StoreError} When the database cannot be deleted.
   */
  async destroy(): Promise<void> {
    this.#life = "deleted";
    await settled(() => indexedDB.deleteDatabase(this.name));
  }

  /**
   * Build the store of a table, in the form that the library wants.
   *
   * @template V The stored values.
   *
   * @param table Where the values are.
   * @returns The three operations of the library.
   */
  #storeOf<V extends { dpopKey: Key }>(table: AuthTable) {
    return {
      get: async (key: string): Promise<V | undefined> => {
        const row = await this.#row(table, key);
        if (!row) {
          return undefined;
        }
        const dpopKey = await WebcryptoKey.fromKeypair(row.keyPair, row.keyId);
        return { ...row.fields, dpopKey } as unknown as V;
      },
      set: async (key: string, value: V): Promise<void> => {
        if (this.#life !== "open") {
          throw new StoreError("failed", "The user signed out.");
        }
        const { dpopKey, ...fields } = value;
        const row: AuthRow = {
          at: this.#now(),
          keyId: dpopKey.kid,
          keyPair: (dpopKey as WebcryptoKey).cryptoKeyPair,
          fields,
        };
        await this.#run(table, "readwrite", (store) => store.put(row, key));
      },
      del: async (key: string): Promise<void> => {
        if (this.#life === "deleted") {
          return;
        }
        await this.#run(table, "readwrite", (store) => store.delete(key));
      },
    };
  }

  /**
   * Read one stored value.
   *
   * @param table Where the value is.
   * @param key The name of the value.
   * @returns The row, or `undefined` when there is none.
   *
   * @throws {StoreError} When the database cannot be read.
   */
  async #row(table: AuthTable, key: string): Promise<AuthRow | undefined> {
    if (this.#life === "deleted") {
      return undefined;
    }
    return this.#run(
      table,
      "readonly",
      (store) => store.get(key) as IDBRequest<AuthRow | undefined>,
    );
  }

  /**
   * Remove the sign-ins that nobody will finish.
   *
   * @throws {StoreError} When the database cannot be written.
   */
  async #forgetOldSignIns(): Promise<void> {
    if (this.#life !== "open") {
      return;
    }
    const limit = this.#now() - SIGN_IN_TRACE;
    await this.#run("state", "readwrite", (table) => {
      const request = table.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) {
          if ((cursor.value as AuthRow).at < limit) {
            cursor.delete();
          }
          cursor.continue();
        }
      };
      return request;
    });
  }

  /**
   * Run one transaction, and wait until it is committed.
   *
   * @template T The result of the request.
   *
   * @param table The table to use.
   * @param mode The transaction mode.
   * @param work The function that sends the request.
   * @returns The result of the request.
   *
   * @throws {StoreError} When the database fails.
   */
  async #run<T>(
    table: AuthTable,
    mode: "readonly" | "readwrite",
    work: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const database = await settled(() => {
      const request = indexedDB.open(this.name, LAYOUT_VERSION);
      request.onupgradeneeded = () => {
        for (const name of ["state", "session"] satisfies AuthTable[]) {
          request.result.createObjectStore(name);
        }
      };
      return request;
    });
    try {
      return await new Promise<T>((resolve, reject) => {
        // A refresh token works once: a lost write is a lost session.
        const transaction = database.transaction(table, mode, {
          durability: "strict",
        });
        const request = work(transaction.objectStore(table));
        transaction.oncomplete = () => resolve(request.result);
        transaction.onabort = () => reject(failure(transaction.error));
      });
    } catch (error) {
      // The library deletes a session on a `TypeError`: none may leave here.
      throw error instanceof StoreError ? error : failure(error);
    } finally {
      database.close();
    }
  }
}

/**
 * Create the error of a database that does not work.
 *
 * @param cause The underlying error.
 * @returns The error.
 */
function failure(cause: unknown): StoreError {
  return new StoreError("failed", "The sign-in database failed.", cause);
}

/**
 * Wait for a request on a whole database.
 *
 * @template T The result of the request.
 *
 * @param send The function that sends the request.
 * @returns The result of the request.
 *
 * @throws {StoreError} When the request fails.
 */
async function settled<T>(send: () => IDBRequest<T>): Promise<T> {
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = send();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(failure(request.error));
    });
  } catch (error) {
    throw error instanceof StoreError ? error : failure(error);
  }
}
