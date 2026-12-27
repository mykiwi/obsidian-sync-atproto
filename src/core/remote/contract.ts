import type { KeyringRecord } from "../format/keyring.js";
import type { RemoteStore, RemoteWrite } from "./store.js";
import { RecordAlreadyExists } from "./store.js";

/**
 * The factory of a fresh store.
 */
export type StoreFactory = () => Promise<RemoteStore>;

/**
 * Build a write.
 *
 * @param collection The collection of the record.
 * @param key The record key.
 * @param bytes The record bytes to write.
 * @param create Whether to create or update.
 * @returns The write built.
 */
export function write(
  collection: string,
  key: string,
  bytes: Uint8Array,
  create = true,
): RemoteWrite {
  return { collection, key, bytes, create };
}

/**
 * Build a keyring record.
 *
 * @param keyId The key identifier bytes.
 * @returns The record.
 */
export function sampleKeyring(
  keyId: Uint8Array = new Uint8Array(16),
): KeyringRecord {
  return { v: 1, keyId, slots: [], info: new Uint8Array([1]) };
}

/**
 * Run the RemoteStore contract.
 *
 * @param make The factory of a fresh store.
 * @param expect The assertion function.
 */
export async function runRemoteContract(
  make: StoreFactory,
  expect: (
    condition: unknown,
    message?: string,
  ) => { toBe: (v: unknown) => void; toEqual: (v: unknown) => void },
): Promise<void> {
  const store = await make();
  await store.applyWrites([
    write("dev.mykiwi.vault.commit", "k1", new Uint8Array([1])),
  ]);
  let failed = false;
  try {
    await store.applyWrites([
      write("dev.mykiwi.vault.commit", "k1", new Uint8Array([2])),
    ]);
  } catch (error) {
    failed = error instanceof RecordAlreadyExists;
  }
  expect(failed, "create on an existing key must fail").toBe(true);
  const head = await store.getHead();
  await store.applyWrites([
    write("dev.mykiwi.vault.commit", "k2", new Uint8Array([1])),
  ]);
  expect((await store.listOps(head.rev)).map((op) => op.key)).toEqual(["k2"]);
}
