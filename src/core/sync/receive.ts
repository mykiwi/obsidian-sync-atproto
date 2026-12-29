import type {
  Collection,
  LocalWrite,
  MirrorCommit,
  RemoteCommit,
  RemoteHead,
  RemoteOp,
} from "../contracts.js";
import { readCommit } from "../format/commit.js";
import { RecordSetHash } from "../remote/record-set.js";
import type { SyncContext } from "./context.js";
import { setMeta } from "./state.js";
import { CycleEnd, stop } from "./stop.js";

/**
 * The number of unknown commits above which pages are cheaper than reads.
 */
const LIST_ABOVE = 50;

/**
 * The number of commits read at the same time.
 */
const PARALLEL_READS = 4;

/**
 * The number of times the lists are taken again when the server moved in a way
 * that its log does not tell.
 */
const VERIFY_TRIES = 5;

/**
 * What a reception changed.
 */
export interface Reception {
  /**
   * Indicates if the server has another keyring than before.
   */
  keyringMoved: boolean;
}

/**
 * Open a received commit.
 *
 * @param context The context of the cycle.
 * @param record The record, as the server returned it.
 * @returns The writes that put it in the mirror, or set it aside.
 */
async function open(
  context: SyncContext,
  record: RemoteCommit,
): Promise<LocalWrite[]> {
  const { key, cid } = record;
  const reading = await readCommit(context.keys.metaBits, key, record.body);
  if (reading.kind === "commit") {
    const value: MirrorCommit = {
      key,
      cid,
      body: reading.body,
      blobs: record.blobs,
    };
    return [
      { table: "commits", key, value },
      { table: "aside", key, value: undefined },
    ];
  }
  const newer = reading.kind === "newer";
  return [
    {
      table: "aside",
      key,
      value: {
        key,
        cid,
        newer,
        reason: newer ? `version ${reading.version}` : reading.reason,
        reader: context.version,
      },
    },
  ];
}

/**
 * Get the identifier of a commit that this device already received.
 *
 * @param context The context of the cycle.
 * @param key The commit key.
 * @returns The content identifier, or `undefined` for an unknown commit.
 */
function knownCid(context: SyncContext, key: string): string | undefined {
  const { journal, aside } = context.state;
  return (journal.commits.get(key) ?? aside.get(key))?.cid;
}

/**
 * Read commits by their keys, a few at a time.
 *
 * @param context The context of the cycle.
 * @param keys The commit keys.
 * @returns The writes, and the keys that the server does not have.
 */
async function readCommits(
  context: SyncContext,
  keys: string[],
): Promise<{ writes: LocalWrite[]; absent: string[] }> {
  const writes: LocalWrite[] = [];
  const absent: string[] = [];
  for (let at = 0; at < keys.length; at += PARALLEL_READS) {
    context.check();
    const batch = keys.slice(at, at + PARALLEL_READS);
    const records = await Promise.all(
      batch.map((key) => context.remote.getCommit(key)),
    );
    for (const [index, record] of records.entries()) {
      if (record) {
        writes.push(...(await open(context, record)));
      } else {
        absent.push(batch[index]!);
      }
    }
  }
  return { writes, absent };
}

/**
 * Bring the mirror up to a list of commits.
 *
 * Every page is saved as it comes: the commits are only added, and an
 * interrupted reading does not start again.
 *
 * @param context The context of the cycle.
 * @param wanted The content identifiers of the unknown commits, by key.
 */
async function fetchCommits(
  context: SyncContext,
  wanted: ReadonlyMap<string, string>,
): Promise<void> {
  if (wanted.size <= LIST_ABOVE) {
    const { writes } = await readCommits(context, [...wanted.keys()]);
    await context.state.save(writes);
  } else {
    await fetchPages(context, new Set(wanted.keys()));
  }
  // The server says that it has these commits, and does not give them. This
  // device must not forget it: every cycle asks for them again.
  await context.state.save(
    [...wanted]
      .filter(([key]) => knownCid(context, key) === undefined)
      .map(([key, cid]) => ({
        table: "aside",
        key,
        value: {
          key,
          cid,
          newer: false,
          reason: "The server lists this entry but does not give it.",
          reader: "",
        },
      })),
  );
}

/**
 * Read many commits, page by page.
 *
 * @param context The context of the cycle.
 * @param missing The keys to look for, emptied on the way.
 */
async function fetchPages(
  context: SyncContext,
  missing: Set<string>,
): Promise<void> {
  const total = missing.size;
  let cursor: string | undefined;
  do {
    context.check();
    const page = await context.remote.listCommits(cursor);
    const writes: LocalWrite[] = [];
    for (const record of page.items) {
      if (missing.delete(record.key)) {
        writes.push(...(await open(context, record)));
      }
    }
    await context.state.save(writes);
    context.onProgress({
      phase: "reading-history",
      done: total - missing.size,
      total,
    });
    cursor = page.cursor ?? undefined;
  } while (cursor !== undefined && missing.size > 0);
}

/**
 * List every key of a collection.
 *
 * @param context The context of the cycle.
 * @param collection The collection to list.
 * @returns The content identifiers, by key.
 */
async function listAll(
  context: SyncContext,
  collection: Collection,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  let cursor: string | undefined;
  do {
    context.check();
    const page = await context.remote.listKeys(collection, cursor);
    for (const { key, cid } of page.items) {
      found.set(key, cid);
    }
    cursor = page.cursor ?? undefined;
  } while (cursor !== undefined);
  return found;
}

/**
 * List the operations that follow a revision.
 *
 * @param context The context of the cycle.
 * @param since The revision to start after.
 * @returns The operations, oldest first, and the head they lead to.
 */
async function listLog(
  context: SyncContext,
  since: string,
): Promise<{ ops: RemoteOp[]; head: RemoteHead }> {
  const ops: RemoteOp[] = [];
  let head: RemoteHead;
  let cursor: string | undefined;
  do {
    context.check();
    const page = await context.remote.listOps(since, cursor);
    ops.push(...page.ops);
    head = page.head;
    cursor = page.cursor ?? undefined;
  } while (cursor !== undefined);
  return { ops, head };
}

/**
 * Compare everything the server has with the local state.
 *
 * @param context The context of the cycle.
 * @returns Whether the server has another keyring than the accepted one.
 *
 * @throws {CycleEnd} When commits disappeared or changed on the server.
 */
export async function verify(context: SyncContext): Promise<boolean> {
  const { state, remote } = context;
  for (let attempt = 0; ; attempt++) {
    const head = await headOrStop(context);
    const commits = await listAll(context, "commit");
    const packs = await listAll(context, "pack");
    const keyrings = await listAll(context, "keyring");
    const lists = { commit: commits, pack: packs, keyring: keyrings };
    // The lists are not a snapshot: undoing what was written meanwhile gives
    // the records of the head.
    const { ops } = await listLog(context, head.rev);
    for (const { collection, key, prev } of ops.reverse()) {
      if (prev === null) {
        lists[collection].delete(key);
      } else {
        lists[collection].set(key, prev);
      }
    }
    const hash = new RecordSetHash();
    for (const collection of ["commit", "pack", "keyring"] as const) {
      for (const [key, cid] of lists[collection]) {
        hash.add(collection, key, cid);
      }
    }
    if (hash.digest() !== head.data) {
      if ((await headOrStop(context)).rev === head.rev) {
        throw stop(
          "history-lost",
          "The server lists other records than it has.",
        );
      }
      if (attempt < VERIFY_TRIES) {
        continue;
      }
      throw new CycleEnd({
        kind: "offline",
        detail: "The server changes too fast.",
      });
    }
    for (const key of [
      ...state.journal.commits.keys(),
      ...state.aside.keys(),
    ]) {
      if (commits.get(key) !== knownCid(context, key)) {
        throw stop("history-lost", `Commit ${key.slice(0, 12)} is not there.`);
      }
    }
    await fetchCommits(
      context,
      new Map(
        [...commits].filter(([key]) => knownCid(context, key) === undefined),
      ),
    );
    if (state.get("cursor") !== undefined) {
      // A first reading just read them.
      const again = await readCommits(context, [...state.aside.keys()]);
      await state.save(again.writes);
    }
    const writes: LocalWrite[] = [];
    for (const [key, cid] of packs) {
      const known = state.packs.get(key);
      if (known?.cid !== cid) {
        // A pack that changed after it was written is not the one we want.
        const available = known?.cid === undefined || known.cid === null;
        writes.push({ table: "packs", key, value: { cid, available } });
      }
    }
    for (const key of citedPacks(context)) {
      if (!packs.has(key) && state.isUsable(key)) {
        writes.push({
          table: "packs",
          key,
          value: { cid: null, available: false },
        });
      }
    }
    writes.push(...(await checkBlobs(context)));
    await state.save([
      ...writes,
      setMeta("setHash", hash.state()),
      setMeta("cursor", head.rev),
      setMeta("firstRead", undefined),
      setMeta("lastCheck", context.now()),
    ]);
    const accepted = state.get("keyring");
    let keyringMoved =
      accepted !== undefined && keyrings.get("self") !== accepted.cid;
    if ((await remote.getHead())?.rev !== head.rev) {
      // What landed since is a normal reception.
      keyringMoved = (await receiveOps(context, head.rev)) || keyringMoved;
    }
    return keyringMoved;
  }
}

/**
 * List the packs that must be records of their own.
 *
 * @param context The context of the cycle.
 * @returns The packs that a version cites and that no blob holds.
 */
function citedPacks(context: SyncContext): Set<string> {
  const { journal } = context.state;
  const packs = new Set<string>();
  for (const { body } of journal.commits.values()) {
    for (const { chunks = [] } of [...body.changes, body.part ?? {}]) {
      for (const [packId] of chunks) {
        if (!journal.blobOf(packId)) {
          packs.add(packId);
        }
      }
    }
  }
  return packs;
}

/**
 * Find the blobs that commits cite and that the server lost.
 *
 * @param context The context of the cycle.
 * @returns The writes that mark their packs.
 */
async function checkBlobs(context: SyncContext): Promise<LocalWrite[]> {
  const { state, remote } = context;
  const cited = new Map<string, string>();
  for (const commit of state.journal.commits.values()) {
    for (const [packId, position] of Object.entries(
      commit.body.blobPacks ?? {},
    )) {
      const blob = commit.blobs[position];
      if (blob) {
        cited.set(packId, blob.cid);
      }
    }
  }
  if (cited.size === 0) {
    return [];
  }
  const present = new Set<string>();
  let cursor: string | undefined;
  do {
    context.check();
    const page = await remote.listBlobs(cursor);
    for (const cid of page.items) {
      present.add(cid);
    }
    cursor = page.cursor ?? undefined;
  } while (cursor !== undefined);
  const writes: LocalWrite[] = [];
  for (const [packId, cid] of cited) {
    const available = present.has(cid);
    if (available !== state.isUsable(packId)) {
      writes.push({
        table: "packs",
        key: packId,
        value: { cid: null, available },
      });
    }
  }
  return writes;
}

/**
 * Get the head of the linked vault.
 *
 * @param context The context of the cycle.
 * @returns The last revision and its digest.
 *
 * @throws {CycleEnd} When the server has nothing at all: a vault always has a
 *   keyring.
 */
async function headOrStop(context: SyncContext): Promise<RemoteHead> {
  const head = await context.remote.getHead();
  if (!head) {
    throw stop("vault-missing", "The server has no record of this vault.");
  }
  return head;
}

/**
 * Read the journal for the first time.
 *
 * @param context The context of the cycle.
 * @returns Whether the server has another keyring than the accepted one.
 */
async function readFirst(context: SyncContext): Promise<boolean> {
  const { state, remote } = context;
  let reading = state.get("firstRead");
  if (!reading) {
    const head = await headOrStop(context);
    reading = { rev: head.rev, cursor: null };
  }
  let done = state.journal.commits.size;
  for (;;) {
    context.check();
    const page = await remote.listCommits(reading.cursor ?? undefined);
    const writes: LocalWrite[] = [];
    for (const record of page.items) {
      if (knownCid(context, record.key) === undefined) {
        writes.push(...(await open(context, record)));
        done += 1;
      }
    }
    if (page.cursor === null) {
      await state.save(writes);
      break;
    }
    reading = { rev: reading.rev, cursor: page.cursor };
    await state.save([...writes, setMeta("firstRead", reading)]);
    context.onProgress({ phase: "reading-history", done, total: null });
  }
  // The full comparison also finds what was written during the reading.
  return verify(context);
}

/**
 * Receive the operations that follow a revision.
 *
 * @param context The context of the cycle.
 * @param since The last revision received.
 * @returns Whether the keyring changed.
 *
 * @throws {CycleEnd} When a commit was deleted or replaced.
 */
async function receiveOps(
  context: SyncContext,
  since: string,
): Promise<boolean> {
  const { state } = context;
  const { ops, head } = await listLog(context, since);
  const hash = new RecordSetHash(state.get("setHash"));
  const wanted = new Map<string, string>();
  const packs = new Map<string, LocalWrite>();
  let keyringMoved = false;
  for (const op of ops) {
    if (op.prev !== null) {
      hash.remove(op.collection, op.key, op.prev);
    }
    if (op.cid !== null) {
      hash.add(op.collection, op.key, op.cid);
    }
    if (op.collection === "keyring") {
      keyringMoved ||= op.key === "self";
    } else if (op.collection === "pack") {
      packs.set(op.key, {
        table: "packs",
        key: op.key,
        // A pack is written once: any later operation spoils it.
        value: { cid: op.cid, available: op.cid !== null && op.prev === null },
      });
    } else {
      const known = knownCid(context, op.key);
      if (op.cid === null || op.prev !== null) {
        throw stop(
          "history-lost",
          `Commit ${op.key.slice(0, 12)} was changed on the server.`,
        );
      }
      if (known === undefined) {
        wanted.set(op.key, op.cid);
      } else if (known !== op.cid) {
        throw stop(
          "history-lost",
          `Commit ${op.key.slice(0, 12)} is not the same on the server.`,
        );
      }
    }
  }
  if (
    hash.digest() !== head.data ||
    // The account came from another server, which may have lost blobs.
    (ops.length === 0 && head.rev !== since)
  ) {
    return (await verify(context)) || keyringMoved;
  }
  await fetchCommits(context, wanted);
  await state.save([
    ...packs.values(),
    setMeta("setHash", hash.state()),
    setMeta("cursor", head.rev),
  ]);
  return keyringMoved;
}

/**
 * Read again the commits that another version of the plugin set aside, and the
 * ones that the server did not give.
 *
 * @param context The context of the cycle.
 *
 * @throws {CycleEnd} When a commit still needs a newer plugin.
 */
async function rereadAside(context: SyncContext): Promise<void> {
  const { state } = context;
  const old = [...state.aside.values()].filter(
    (commit) => commit.reader !== context.version,
  );
  if (old.length > 0) {
    const { writes } = await readCommits(
      context,
      old.map((commit) => commit.key),
    );
    await state.save(writes);
  }
  if ([...state.aside.values()].some((commit) => commit.newer)) {
    throw new CycleEnd({ kind: "update" });
  }
}

/**
 * Look for the parents, and the parts of large files, that no reception
 * brought.
 *
 * @param context The context of the cycle.
 * @returns Whether it found out that the keyring changed.
 */
async function findParents(context: SyncContext): Promise<boolean> {
  const { state } = context;
  const unknown = (): string[] => {
    const keys = new Set(state.journal.missingParts());
    for (const file of state.journal.fileIds()) {
      for (const key of state.journal.graph(file)!.gaps()) {
        keys.add(key);
      }
    }
    return [...keys].filter((key) => knownCid(context, key) === undefined);
  };
  const keys = unknown();
  if (keys.length === 0) {
    return false;
  }
  const { writes, absent } = await readCommits(context, keys);
  await state.save(writes);
  if (absent.length > 0 && writes.length > 0) {
    // The server had a commit that its log did not give.
    return verify(context);
  }
  return false;
}

/**
 * Bring the mirror up to date with the server.
 *
 * The cursor only moves with what the server returned, once all of it is in
 * the mirror.
 *
 * @param context The context of the cycle.
 * @returns What changed besides the commits.
 *
 * @throws {CycleEnd} When the synchronization cannot go on.
 */
export async function receive(context: SyncContext): Promise<Reception> {
  const { state } = context;
  let keyringMoved = false;
  const cursor = state.get("cursor");
  const before = state.journal.commits.size + state.aside.size;
  if (cursor === undefined) {
    keyringMoved = await readFirst(context);
  } else {
    const head = await headOrStop(context);
    if (head.rev < cursor) {
      keyringMoved = await verify(context);
    } else if (head.rev !== cursor) {
      keyringMoved = await receiveOps(context, cursor);
    }
  }
  await rereadAside(context);
  if (state.journal.commits.size + state.aside.size !== before) {
    keyringMoved = (await findParents(context)) || keyringMoved;
  }
  return { keyringMoved };
}
