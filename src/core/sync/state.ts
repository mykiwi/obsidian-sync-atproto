import type {
  AsideCommit,
  DiskEvent,
  IndexEntry,
  Intent,
  KnownPack,
  LocalStore,
  LocalTables,
  LocalWrite,
  MetaValues,
  Problem,
  ReadyBlob,
  TableName,
  UserRequest,
} from "../contracts.js";
import { Journal } from "../history/journal.js";

/**
 * The tables that are kept in memory as they are in the store.
 */
type LoadedTables = {
  [T in Exclude<TableName, "commits" | "meta">]: Map<string, LocalTables[T]>;
};

/**
 * The local state, loaded once and written through.
 *
 * Everything is written to the store first. When that fails, the memory still
 * says what the store says.
 */
export class SyncState implements LoadedTables {
  /**
   * The tracked files, by file identifier.
   */
  index = new Map<string, IndexEntry>();

  /**
   * The operations started on the disk, by file identifier.
   */
  intents = new Map<string, Intent>();

  /**
   * The user requests, by request identifier.
   */
  requests = new Map<string, UserRequest>();

  /**
   * The renames and deletions seen in Obsidian, by order of arrival.
   */
  events = new Map<string, DiskEvent>();

  /**
   * The unreadable commits, by commit key.
   */
  aside = new Map<string, AsideCommit>();

  /**
   * The problems of the last cycle, by subject.
   */
  problems = new Map<string, Problem>();

  /**
   * The packs of the server, by pack identifier.
   */
  packs = new Map<string, KnownPack>();

  /**
   * The uploaded blobs that no commit references, by pack identifier.
   */
  ready = new Map<string, ReadyBlob>();

  /**
   * The refusals that last until the content changes, by `file:hash`.
   */
  refusals = new Map<string, LocalTables["refusals"]>();

  /**
   * The hashes computed for untracked files, and for the large ones whose
   * content is not the one of the index, by path.
   */
  hashes = new Map<string, LocalTables["hashes"]>();

  /**
   * The single values, by name.
   */
  private readonly meta = new Map<string, unknown>();

  /**
   * The number of the next event.
   */
  private nextEvent = 0;

  /**
   * Create a new sync state instance. Use `load` to get one that is filled.
   *
   * @param store The store that keeps the state.
   * @param journal The received commits.
   */
  private constructor(
    private readonly store: Pick<LocalStore, "write">,
    readonly journal = new Journal(),
  ) {}

  /**
   * Load the state of a vault.
   *
   * @param store The store that keeps the state.
   * @returns The loaded state.
   */
  static async load(store: LocalStore): Promise<SyncState> {
    const state = new SyncState(store);
    for (const commit of (await store.readAll("commits")).values()) {
      state.journal.add(commit);
    }
    for (const [name, value] of await store.readAll("meta")) {
      state.meta.set(name, value);
    }
    state.index = await store.readAll("index");
    state.intents = await store.readAll("intents");
    state.requests = await store.readAll("requests");
    state.events = await store.readAll("events");
    state.aside = await store.readAll("aside");
    state.problems = await store.readAll("problems");
    state.packs = await store.readAll("packs");
    state.ready = await store.readAll("ready");
    for (const [key, refusal] of await store.readAll("refusals")) {
      // The version 0.1.0 gave the code of the settings to what the server has
      // no room for. The settings never write anything here.
      const isOld = refusal.code === "too-large";
      state.refusals.set(
        key,
        isOld ? { ...refusal, code: "too-large-for-server" } : refusal,
      );
    }
    state.hashes = await store.readAll("hashes");
    for (const key of state.events.keys()) {
      state.nextEvent = Math.max(state.nextEvent, Number(key) + 1);
    }
    return state;
  }

  /**
   * Copy the state, to look at the vault without leaving any trace.
   *
   * What the copy records is lost with it. The journal is shared: a copy is
   * not made to receive commits.
   *
   * @returns The state, whose writes stay in memory.
   */
  fork(): SyncState {
    const copy = new SyncState(
      { write: () => Promise.resolve() },
      this.journal,
    );
    copy.index = new Map(this.index);
    copy.intents = new Map(this.intents);
    copy.requests = new Map(this.requests);
    copy.events = new Map(this.events);
    copy.aside = new Map(this.aside);
    copy.problems = new Map(this.problems);
    copy.packs = new Map(this.packs);
    copy.ready = new Map(this.ready);
    copy.refusals = new Map(this.refusals);
    copy.hashes = new Map(this.hashes);
    for (const [name, value] of this.meta) {
      copy.meta.set(name, value);
    }
    copy.nextEvent = this.nextEvent;
    return copy;
  }

  /**
   * Get a single value.
   *
   * @param name The name of the value.
   * @returns The value, or `undefined` when it was never set.
   */
  get<K extends keyof MetaValues>(name: K): MetaValues[K] | undefined {
    return this.meta.get(name) as MetaValues[K] | undefined;
  }

  /**
   * Apply writes in one transaction.
   *
   * @param writes The writes to apply, in order.
   */
  async save(writes: LocalWrite[]): Promise<void> {
    if (writes.length === 0) {
      return;
    }
    await this.store.write(writes);
    for (const { table, key, value } of writes) {
      if (table === "commits") {
        // The journal only grows: a lost commit empties the whole state.
        if (value !== undefined) {
          this.journal.add(value);
        }
        continue;
      }
      const rows = this[table === "meta" ? "meta" : table] as Map<
        string,
        unknown
      >;
      if (value === undefined) {
        rows.delete(key);
      } else {
        rows.set(key, value);
      }
    }
  }

  /**
   * Record something that the user did in Obsidian.
   *
   * @param event The rename or deletion.
   */
  async note(event: DiskEvent): Promise<void> {
    const key = String(this.nextEvent++).padStart(12, "0");
    await this.save([{ table: "events", key, value: event }]);
  }

  /**
   * Determine if a pack can be read.
   *
   * @param packId The pack identifier.
   * @returns Whether nothing says that it is lost.
   */
  readonly isUsable = (packId: string): boolean =>
    this.packs.get(packId)?.available !== false;
}

/**
 * Build the write of a single value.
 *
 * @param name The name of the value.
 * @param value The new value, or `undefined` to forget it.
 * @returns The write, to put in a transaction.
 */
export function setMeta<K extends keyof MetaValues>(
  name: K,
  value: MetaValues[K] | undefined,
): LocalWrite {
  return { table: "meta", key: name, value };
}
