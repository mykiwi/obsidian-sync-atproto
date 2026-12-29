import type { LocalWrite, PendingBatch, RemoteCommit } from "../contracts.js";
import { commitTime, readCommit } from "../format/commit.js";
import { RemoteError } from "../remote/errors.js";
import type { SyncContext } from "./context.js";
import { setMeta } from "./state.js";
import { stop } from "./stop.js";

/**
 * What became of a batch.
 *
 * - `arrived`: the server has it, and so does the local state.
 * - `dropped`: it will never arrive, everything is planned again.
 * - `refused`: the server does not want it as it is.
 */
export type Delivery = "arrived" | "dropped" | "refused";

/**
 * Get the keys of the commits of a batch.
 *
 * @param batch The pending batch.
 * @returns The commit keys, in order.
 */
function commitKeys(batch: PendingBatch): string[] {
  return batch.writes
    .filter((write) => write.collection === "commit")
    .map((write) => write.key);
}

/**
 * Record that a batch arrived, in a single transaction.
 *
 * Only the versions read from this disk move the index. The computed ones are
 * in the journal, and the disk gets them like any other received version.
 *
 * @param context The context of the cycle.
 * @param batch The batch that arrived.
 * @param records Its commits, as the server has them.
 *
 * @throws {CycleEnd} When a commit that this device wrote cannot be read.
 */
async function settle(
  context: SyncContext,
  batch: PendingBatch,
  records: RemoteCommit[],
): Promise<void> {
  const { state, keys } = context;
  const writes: LocalWrite[] = [];
  for (const { key, cid, body, blobs } of records) {
    const reading = await readCommit(keys.metaBits, key, body);
    if (reading.kind !== "commit") {
      throw stop("history-lost", "The server changed a commit just sent.");
    }
    writes.push({
      table: "commits",
      key,
      value: { key, cid, body: reading.body, blobs },
    });
    for (const packId of Object.keys(reading.body.blobPacks ?? {})) {
      writes.push({ table: "ready", key: packId, value: undefined });
    }
  }
  for (const { file, entry } of batch.items) {
    if (entry !== undefined) {
      writes.push({ table: "index", key: file, value: entry ?? undefined });
      if (entry) {
        writes.push({
          table: "hashes",
          key: entry.localPath,
          value: undefined,
        });
      }
    }
  }
  for (const id of batch.requests) {
    writes.push({ table: "requests", key: id, value: undefined });
  }
  await state.save([...writes, setMeta("pending", undefined)]);
}

/**
 * Read back the commits of a batch.
 *
 * @param context The context of the cycle.
 * @param batch The pending batch.
 * @returns The commits, or `null` when the server does not have them.
 */
async function lookFor(
  context: SyncContext,
  batch: PendingBatch,
): Promise<RemoteCommit[] | null> {
  const records: RemoteCommit[] = [];
  for (const key of commitKeys(batch)) {
    const record = await context.remote.getCommit(key);
    if (!record) {
      // The batch is atomic: one absent commit means that nothing arrived.
      return null;
    }
    records.push(record);
  }
  return records;
}

/**
 * Send the pending batch, with exactly the bytes that were recorded.
 *
 * @param context The context of the cycle.
 * @param batch The pending batch.
 * @returns What became of it.
 *
 * @throws {RemoteError} When it is not known if the batch arrived. It stays
 *   pending, and the next cycle settles it first.
 */
async function deliver(
  context: SyncContext,
  batch: PendingBatch,
): Promise<Delivery> {
  const { remote, state } = context;
  let cids: string[];
  try {
    cids = await remote.applyWrites(batch.writes);
  } catch (error) {
    if (
      !(error instanceof RemoteError) ||
      error.kind === "waiting" ||
      error.kind === "session" ||
      error.kind === "stopped"
    ) {
      throw error;
    }
    const records = await lookFor(context, batch);
    if (records) {
      await settle(context, batch, records);
      return "arrived";
    }
    if (error.kind === "offline") {
      throw error;
    }
    const writes: LocalWrite[] = [setMeta("pending", undefined)];
    if (error.kind === "blob-missing") {
      for (const key of state.ready.keys()) {
        writes.push({ table: "ready", key, value: undefined });
      }
    }
    await state.save(writes);
    return error.kind === "too-large" || error.kind === "request"
      ? "refused"
      : "dropped";
  }
  const records = batch.writes.flatMap((write, index): RemoteCommit[] =>
    write.collection === "commit"
      ? [
          {
            key: write.key,
            cid: cids[index]!,
            body: write.body,
            blobs: write.blobs,
          },
        ]
      : [],
  );
  await state.save(
    batch.writes.flatMap(({ collection, key }, index): LocalWrite[] =>
      collection === "pack"
        ? [
            {
              table: "packs",
              key,
              value: { cid: cids[index]!, available: true },
            },
          ]
        : [],
    ),
  );
  await settle(context, batch, records);
  return "arrived";
}

/**
 * Record a new batch, then send it.
 *
 * @param context The context of the cycle.
 * @param batch The sealed batch.
 * @returns What became of it.
 *
 * @throws {RemoteError} When it is not known if the batch arrived.
 */
export async function send(
  context: SyncContext,
  batch: PendingBatch,
): Promise<Delivery> {
  const last = Math.max(...commitKeys(batch).map(commitTime));
  await context.state.save([
    setMeta("pending", batch),
    setMeta("lastTime", last),
  ]);
  return deliver(context, batch);
}

/**
 * Settle the batch that an earlier cycle left pending, if any.
 *
 * @param context The context of the cycle.
 * @returns What became of it, or `null` without any.
 *
 * @throws {RemoteError} When it is still not known if the batch arrived.
 */
export async function settlePending(
  context: SyncContext,
): Promise<Delivery | null> {
  const batch = context.state.get("pending");
  if (!batch) {
    return null;
  }
  const records = await lookFor(context, batch);
  if (records) {
    await settle(context, batch, records);
    return "arrived";
  }
  return deliver(context, batch);
}
