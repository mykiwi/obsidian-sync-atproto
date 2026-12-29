import type {
  Progress,
  RemoteStore,
  SyncSettings,
  VaultIO,
} from "../contracts.js";
import type { VaultKeys } from "../crypto/keys.js";
import type { SyncState } from "./state.js";

/**
 * What every step of a cycle works with.
 */
export interface SyncContext {
  /**
   * The journal on the server.
   */
  remote: RemoteStore;

  /**
   * The files on the disk.
   */
  vault: VaultIO;

  /**
   * The local state.
   */
  state: SyncState;

  /**
   * The keys of the vault.
   */
  keys: VaultKeys;

  /**
   * The identity that this device writes in its commits.
   */
  device: { id: string; name: string };

  /**
   * The current settings.
   */
  settings: SyncSettings;

  /**
   * The name of the Obsidian configuration folder.
   */
  configDir: string;

  /**
   * The version of the plugin.
   */
  version: string;

  /**
   * Indicates if the device has the small memory budgets of a phone.
   */
  mobile: boolean;

  /**
   * The largest file that is held as a whole in memory. The larger ones are
   * read, sent, received and written piece by piece.
   */
  wholeLimit: number;

  /**
   * The clock, in milliseconds.
   */
  now: () => number;

  /**
   * The source of random bytes, given a length.
   */
  random: (length: number) => Uint8Array;

  /**
   * The listener for the progress of the cycle.
   */
  onProgress: (progress: Progress) => void;

  /**
   * The place where a cycle may end early, on demand. It is called between
   * two requests or two files, never when something is half done.
   */
  check: () => void;
}
