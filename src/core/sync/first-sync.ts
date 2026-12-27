import { hex } from "../crypto/bytes.js";
import { sha256 } from "../crypto/envelope.js";
import type { Change } from "../format/commit.js";
import type { EngineVault } from "./engine.js";

/**
 * The batch size of a first sync.
 */
export const FIRST_SYNC_BATCH = 100;

/**
 * A first-sync batch.
 */
export interface FirstSyncBatch {
  /**
   * The changes held by the batch.
   */
  changes: Change[];

  /**
   * The total size of the batch.
   */
  size: number;
}

/**
 * Plan a first sync: one batch per 100 files.
 *
 * @param vault The vault files.
 * @returns The batches.
 */
export async function planFirstSync(
  vault: EngineVault,
): Promise<FirstSyncBatch[]> {
  const paths = await vault.list();
  const batches: FirstSyncBatch[] = [];
  for (let start = 0; start < paths.length; start += FIRST_SYNC_BATCH) {
    const slice = paths.slice(start, start + FIRST_SYNC_BATCH);
    const changes: Change[] = [];
    let size = 0;
    for (const path of slice) {
      const bytes = await vault.read(path);
      size += bytes.length;
      changes.push({
        file: hex(await sha256(new TextEncoder().encode(path))),
        parents: [],
        path,
        hash: hex(await sha256(bytes)),
        size: bytes.length,
        chunks: [],
        origin: "edit",
      });
    }
    batches.push({ changes, size });
  }
  return batches;
}

/**
 * A commit set aside.
 */
export interface SetAside {
  /**
   * The commit key.
   */
  key: string;

  /**
   * The reason the commit was set aside.
   */
  reason: string;

  /**
   * The reader version.
   */
  reader: number;
}

/**
 * The safeguard: never delete a local file because it is missing remotely.
 *
 * @param localPaths The paths on disk.
 * @param remotePaths The paths in the journal.
 * @returns The paths to keep.
 */
export function safeguard(
  localPaths: string[],
  remotePaths: Set<string>,
): string[] {
  return localPaths.filter((path) => !remotePaths.has(path));
}
