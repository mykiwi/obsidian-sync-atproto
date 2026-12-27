import type { RemoteStore } from "../core/contracts.js";

/**
 * The requests that a journal answers.
 */
const METHODS = [
  "getHead",
  "listOps",
  "listKeys",
  "listCommits",
  "getCommit",
  "getPack",
  "getBlob",
  "listBlobs",
  "uploadBlob",
  "applyWrites",
  "getKeyring",
  "createKeyring",
  "replaceKeyring",
  "getBlobLimit",
] as const satisfies readonly (keyof RemoteStore)[];

/**
 * Create a journal that finds its session at each request.
 *
 * The engine lives longer than a session: it can start without network, and
 * the user may sign in again meanwhile.
 *
 * @param connect The way to get the journal of the current session. It rejects
 *   with a `RemoteError` when there is none.
 * @returns The journal.
 */
export function lazyRemote(connect: () => Promise<RemoteStore>): RemoteStore {
  const remote = {} as Record<string, unknown>;
  for (const name of METHODS) {
    remote[name] = async (...input: unknown[]): Promise<unknown> => {
      const store = (await connect()) as unknown as Record<
        string,
        (...input: unknown[]) => Promise<unknown>
      >;
      return store[name]!(...input);
    };
  }
  return remote as unknown as RemoteStore;
}
