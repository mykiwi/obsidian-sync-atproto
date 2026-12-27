/**
 * The sync state shown in the interface.
 */
export type SyncState =
  | "synced"
  | "syncing"
  | "waiting"
  | "expired"
  | "error"
  | "locked";

/**
 * The label of a sync state.
 *
 * @param state The state to label.
 * @returns The label shown.
 */
export function stateLabel(state: SyncState): string {
  return {
    synced: "Synced",
    syncing: "Syncing",
    waiting: "Waiting for the server",
    expired: "Session expired",
    error: "Sync error",
    locked: "Locked",
  }[state];
}

/**
 * One entry of the vault journal.
 */
export interface JournalEntry {
  /**
   * The commit key.
   */
  commit: string;

  /**
   * The device name.
   */
  device: string;

  /**
   * The time.
   */
  at: number;

  /**
   * The paths changed.
   */
  paths: string[];
}

/**
 * One conflict.
 */
export interface Conflict {
  /**
   * The file identifier.
   */
  file: string;

  /**
   * The path of the file.
   */
  path: string;

  /**
   * The losing commit key.
   */
  loser: string;

  /**
   * The conflict copy path.
   */
  copy: string;
}
