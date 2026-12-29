import type {
  IndexEntry,
  MetaValues,
  RemoteStore,
  RemoteWrite,
} from "../../src/core/contracts.js";
import {
  metadataAad,
  pad,
  recordAad,
  seal,
} from "../../src/core/crypto/envelope.js";
import { openVaultKeys, type VaultKeys } from "../../src/core/crypto/keys.js";
import {
  commitKey,
  contentHash,
  type ReadBody,
  readCommit,
  type ReadChange,
} from "../../src/core/format/commit.js";
import { COMMIT_NSID, PACK_NSID } from "../../src/core/format/nsid.js";
import { sealPack } from "../../src/core/format/pack.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import type { Device } from "./device.js";
import { FakeServer } from "./fake-remote.js";
import type { Hook, HookPoint } from "./hook.js";
import { Random } from "./random.js";

/**
 * The source of the identifiers that the helpers invent.
 */
const random = new Random(4242);

/**
 * The keys that every simulated device has.
 */
let keys: Promise<VaultKeys> | undefined;

/**
 * Get the keys that every simulated device has.
 *
 * @returns The keys, derived once.
 */
export function vaultKeys(): Promise<VaultKeys> {
  return (keys ??= openVaultKeys(new Uint8Array(32).fill(7)));
}

/**
 * Invent an identifier of a file or of a pack.
 *
 * @returns The 32 hexadecimal characters.
 */
export function newId(): string {
  return random.hex(32);
}

/**
 * What a forged commit may have of its own.
 */
export interface ForgeOptions {
  /**
   * The fields of the body that replace the usual ones.
   */
  body?: Record<string, unknown>;

  /**
   * The whole plain text, in place of a body.
   */
  plain?: string;

  /**
   * The sealed bytes, in place of an authentic envelope.
   */
  sealed?: Uint8Array;

  /**
   * The key of the commit, when the test needs to know it before.
   */
  key?: string;
}

/**
 * Write a commit that our own code would never write.
 *
 * @param server The server to write on.
 * @param at The time of the commit.
 * @param changes The changes, valid or not.
 * @param options What is unusual in the commit.
 * @returns The commit key.
 */
export async function forgeCommit(
  server: FakeServer,
  at: number,
  changes: unknown[],
  options: ForgeOptions = {},
): Promise<string> {
  const key = options.key ?? commitKey(at, random.bytes(8));
  const body = {
    v: 1,
    device: { id: "forger0000000000", name: "Forger" },
    at,
    changes,
    ...options.body,
  };
  const plain = new TextEncoder().encode(options.plain ?? JSON.stringify(body));
  const { metaBits } = await vaultKeys();
  const sealed =
    options.sealed ??
    (await seal(metaBits, metadataAad(COMMIT_NSID, key), pad(plain)));
  await server
    .connect()
    .applyWrites([{ collection: "commit", key, body: sealed, blobs: [] }]);
  return key;
}

/**
 * Write a pack that holds one text, and describe the version that uses it.
 *
 * @param server The server to write on.
 * @param text What the file holds.
 * @param codec The codec byte, to write a pack of a future version.
 * @returns The fields of a change, and the pack identifier.
 */
export async function forgeContent(
  server: FakeServer,
  text: string,
  codec?: number,
): Promise<{
  packId: string;
  fields: { hash: string; size: number; chunks: [string, number, number][] };
}> {
  const bytes = new TextEncoder().encode(text);
  const packId = newId();
  const { contentBits } = await vaultKeys();
  const data =
    codec === undefined
      ? await sealPack(contentBits, packId, bytes, true, "record")
      : await seal(
          contentBits,
          recordAad(PACK_NSID, packId),
          Uint8Array.of(codec, ...bytes),
        );
  await server
    .connect()
    .applyWrites([{ collection: "pack", key: packId, data }]);
  return {
    packId,
    fields: {
      hash: await contentHash(bytes),
      size: bytes.length,
      chunks: [[packId, 0, bytes.length]],
    },
  };
}

/**
 * Lose the operation log of a server, without losing any record.
 *
 * @param server The server that forgets.
 */
export async function loseLog(server: FakeServer): Promise<void> {
  const { packId } = await forgeContent(server, "nobody reads this");
  server.dropRecord("pack", packId);
}

/**
 * A version as the server holds it.
 */
export interface ServerVersion extends ReadChange {
  /**
   * The commit that holds the version.
   */
  commit: string;

  /**
   * The name of the device that wrote it.
   */
  device: string;
}

/**
 * Open every commit of a server.
 *
 * @param server The server to read.
 * @returns The versions, in the order of the commit keys.
 *
 * @throws {Error} When a commit cannot be read.
 */
export async function versionsOn(server: FakeServer): Promise<ServerVersion[]> {
  const { metaBits } = await vaultKeys();
  const store = server.connect();
  const versions: ServerVersion[] = [];
  for (const { key } of await listCommitKeys(server)) {
    const record = await store.getCommit(key);
    const reading = await readCommit(metaBits, key, record!.body);
    if (reading.kind !== "commit") {
      throw new Error(`Commit ${key} is ${reading.kind}.`);
    }
    const { device, changes } = reading.body;
    versions.push(
      ...changes.map((change) => ({
        ...change,
        commit: key,
        device: device.name,
      })),
    );
  }
  return versions;
}

/**
 * A commit as the server holds it, opened.
 */
export interface ServerCommit {
  /**
   * What names the commit, and tells its time.
   */
  key: string;

  /**
   * What the commit says.
   */
  body: ReadBody;

  /**
   * The number of blobs that its record names.
   */
  blobs: number;
}

/**
 * Open every commit that holds a part of a large file.
 *
 * @param server The server to read.
 * @returns The commits, in the order of their keys.
 */
export async function partsOn(server: FakeServer): Promise<ServerCommit[]> {
  const { metaBits } = await vaultKeys();
  const store = server.connect();
  const commits: ServerCommit[] = [];
  for (const { key } of await listCommitKeys(server)) {
    const record = (await store.getCommit(key))!;
    const reading = await readCommit(metaBits, key, record.body);
    if (reading.kind === "commit" && reading.body.part) {
      commits.push({ key, body: reading.body, blobs: record.blobs.length });
    }
  }
  return commits;
}

/**
 * List the commits of a server.
 *
 * @param server The server to read.
 * @returns The keys and identifiers, in the order of the keys.
 */
export async function listCommitKeys(
  server: FakeServer,
): Promise<{ key: string; cid: string }[]> {
  return (await listRecords(server, "commit")).sort((a, b) =>
    a.key < b.key ? -1 : 1,
  );
}

/**
 * List the packs that a server stores as records.
 *
 * @param server The server to read.
 * @returns The pack identifiers.
 */
export async function listPacks(server: FakeServer): Promise<string[]> {
  return (await listRecords(server, "pack")).map(({ key }) => key).sort();
}

/**
 * List a whole collection.
 *
 * @param server The server to read.
 * @param collection The collection to list.
 * @returns The keys and identifiers.
 */
async function listRecords(
  server: FakeServer,
  collection: "commit" | "pack",
): Promise<{ key: string; cid: string }[]> {
  const items: { key: string; cid: string }[] = [];
  let cursor: string | undefined;
  do {
    const page = await server.connect().listKeys(collection, cursor);
    items.push(...page.items);
    cursor = page.cursor ?? undefined;
  } while (cursor !== undefined);
  return items;
}

/**
 * Get the revision of a server, which grows with every write.
 *
 * @param server The server to look at.
 * @returns A string to compare with another one.
 */
export async function revisionOf(server: FakeServer): Promise<string> {
  return (await server.connect().getHead())!.rev;
}

/**
 * Get what a device recorded about the file at a path.
 *
 * @param device The device to look at.
 * @param path The path on its disk.
 * @returns The stored entry, or `undefined` when no file has this path.
 */
export async function entryAt(
  device: Device,
  path: string,
): Promise<IndexEntry | undefined> {
  const rows = await device.store.readAll("index");
  return [...rows.values()].find((entry) => entry.localPath === path);
}

/**
 * Get a single value of the stored state of a device.
 *
 * @template K The name of the value.
 *
 * @param device The device to look at.
 * @param name Which value to look up.
 * @returns The stored value, or `undefined` when it was never set.
 */
export async function storedValue<K extends keyof MetaValues>(
  device: Device,
  name: K,
): Promise<MetaValues[K] | undefined> {
  const rows = await device.store.readAll("meta");
  return rows.get(name) as MetaValues[K] | undefined;
}

/**
 * Get the problems that a device shows.
 *
 * @param device The device to look at.
 * @returns The stored codes, by path, or by subject without a path.
 */
export async function problemsOf(
  device: Device,
): Promise<Record<string, string>> {
  const rows = await device.store.readAll("problems");
  return Object.fromEntries(
    [...rows.values()].map(({ path, subject, code }) => [
      path ?? subject,
      code,
    ]),
  );
}

/**
 * Get what a device shows of its problems besides their nature.
 *
 * @param device The device to look at.
 * @returns The stored details, by path, or by subject without a path.
 */
export async function detailsOf(
  device: Device,
): Promise<Record<string, string>> {
  const rows = await device.store.readAll("problems");
  return Object.fromEntries(
    [...rows.values()].map(({ path, subject, detail }) => [
      path ?? subject,
      detail,
    ]),
  );
}

/**
 * Get the paths that several tracked files share, which never happens.
 *
 * @param device The device to look at.
 * @returns The shared paths of the stored index.
 */
export async function sharedPaths(device: Device): Promise<string[]> {
  const paths = [...(await device.store.readAll("index")).values()].map(
    (entry) => entry.localPath,
  );
  return paths.filter((path, at) => paths.indexOf(path) !== at);
}

/**
 * The place where a test acts, once.
 */
export interface Place extends HookPoint {
  /**
   * The side that is called.
   */
  side: "remote" | "vault";

  /**
   * The number of times that the place is reached before the test acts.
   */
  skip?: number;
}

/**
 * Act once at a place of a cycle.
 *
 * @param device The device whose calls are watched.
 * @param place Where to act.
 * @param act What to do there. A throw goes up into the engine.
 * @returns A function that says whether the place was reached.
 */
export function actAt(
  device: Device,
  place: Place,
  act: () => Promise<void> | void,
): () => boolean {
  let left = (place.skip ?? 0) + 1;
  device.hook = async ({ method, when }, side) => {
    if (
      side === place.side &&
      method === place.method &&
      when === place.when &&
      left > 0
    ) {
      left -= 1;
      if (left === 0) {
        await act();
      }
    }
  };
  return () => left === 0;
}

/**
 * Kill the app at a place of a cycle, then open it again.
 *
 * @param device The device to kill.
 * @param place Where the app dies.
 * @returns Whether the place was reached. Without that, the cycle ended.
 *
 * @throws {Error} When the cycle fails for another reason.
 */
export async function killAt(device: Device, place: Place): Promise<boolean> {
  const death = new Error("The app was killed.");
  const { store } = device;
  const write = store.write.bind(store);
  const die = (): never => {
    // Nothing runs after that: every later call fails, and nothing is recorded.
    device.hook = die;
    store.write = () => Promise.reject(death);
    throw death;
  };
  const reached = actAt(device, place, die);
  try {
    await device.cycle();
  } catch (error) {
    if (error !== death) {
      throw error;
    }
  }
  device.hook = undefined;
  store.write = write;
  await device.restart();
  return reached();
}

/**
 * Build the error of a connection that fails.
 *
 * @returns The error to throw.
 */
export function offline(): RemoteError {
  return new RemoteError("offline", "NetworkError");
}

/**
 * Build the error of a server that asks to wait.
 *
 * @param until The end of the pause.
 * @param budget The kind of requests that has to wait.
 * @returns The error to throw.
 */
export function waiting(
  until: number,
  budget: "blobs" | "writes" | "other",
): RemoteError {
  return new RemoteError("waiting", "RateLimitExceeded", {
    status: 429,
    until,
    budget,
  });
}

/**
 * A server that refuses every batch where some version is.
 */
export class PickyServer extends FakeServer {
  /**
   * The rule that says which versions are refused.
   */
  refuses: (change: ReadChange) => boolean = () => false;

  /**
   * The number of batches that were refused.
   */
  refused = 0;

  /**
   * Connect a device, whose batches are looked at.
   *
   * @param hook The hook to call around every method of this device.
   * @returns The store, as this device sees it.
   */
  override connect(hook?: Hook): RemoteStore {
    const store = super.connect(hook);
    const accept = store.applyWrites.bind(store);
    store.applyWrites = async (writes: RemoteWrite[]) => {
      const { metaBits } = await vaultKeys();
      for (const write of writes) {
        if (write.collection !== "commit") {
          continue;
        }
        const reading = await readCommit(metaBits, write.key, write.body);
        if (
          reading.kind === "commit" &&
          reading.body.changes.some((change) => this.refuses(change))
        ) {
          this.refused += 1;
          throw new RemoteError("request", "InvalidRecord", { status: 400 });
        }
      }
      return accept(writes);
    };
    return store;
  }
}

/**
 * Change a disk while Obsidian does not run, which announces nothing.
 *
 * @param device The device whose files change.
 * @param change What happens to the files.
 */
export function whileClosed(
  device: Device,
  change: (vault: Device["vault"]) => void,
): void {
  const { onEvent } = device.vault;
  device.vault.onEvent = undefined;
  change(device.vault);
  device.vault.onEvent = onEvent;
}

/**
 * Kill the app at the nth place where a cycle waits, then open it again.
 *
 * @param device The device to kill.
 * @param rank The number of places to pass before the app dies.
 * @returns Whether the cycle was that long. Without that, it ended.
 *
 * @throws {Error} When the cycle fails for another reason.
 */
export async function killAfter(
  device: Device,
  rank: number,
): Promise<boolean> {
  const death = new Error("The app was killed.");
  let passed = 0;
  let killed = false;
  device.hook = () => {
    if (passed >= rank) {
      killed = true;
      throw death;
    }
    passed += 1;
  };
  try {
    await device.cycle();
  } catch (error) {
    if (error !== death) {
      throw error;
    }
  }
  device.hook = undefined;
  await device.restart();
  return killed;
}

/**
 * Act at the nth place where a cycle waits.
 *
 * @param device The device whose cycle runs.
 * @param rank The number of places to pass before the test acts.
 * @param act What to do there. A `RemoteError` stands for a failed request.
 * @param side The only side to count, or both when absent.
 * @returns Whether the cycle was that long.
 */
export async function actAfter(
  device: Device,
  rank: number,
  act: () => void,
  side?: "remote" | "vault",
): Promise<boolean> {
  let passed = 0;
  let acted = false;
  device.hook = (_point, from) => {
    if (acted || (side !== undefined && from !== side)) {
      return;
    }
    if (passed >= rank) {
      acted = true;
      act();
    }
    passed += 1;
  };
  await device.cycle();
  device.hook = undefined;
  return acted;
}

/**
 * Get the connection of a device, to make its requests go wrong.
 *
 * @param device The device that asks.
 * @returns The store that its engine uses, whose methods can be replaced.
 */
export function remoteOf(device: Device): RemoteStore {
  const { context } = device.engine as unknown as {
    context: { remote: RemoteStore };
  };
  return context.remote;
}
