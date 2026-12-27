import type { LocalStore, RemoteStore, VaultIO } from "../core/contracts.js";

/**
 * A signed-in account, with its vaults.
 */
export interface Session {
  /**
   * The permanent identifier of the account.
   */
  did: string;

  /**
   * Look for the public name of the account.
   *
   * @returns The handle, or `null` when nothing proves one.
   */
  handle(): Promise<string | null>;

  /**
   * List the vaults that the account owns.
   *
   * @returns Their addresses.
   */
  listVaults(): Promise<string[]>;

  /**
   * Create a private and empty vault.
   *
   * @param key The key of its Space, unique for this account.
   * @returns Its address.
   */
  createVault(key: string): Promise<string>;

  /**
   * Open the journal of a vault.
   *
   * @param uri The address of the vault.
   * @returns The journal.
   */
  openVault(uri: string): RemoteStore;
}

/**
 * The way in and out of an account.
 */
export interface Gateway {
  /**
   * Prepare a sign-in.
   *
   * @param account The handle, the DID, or the address of the server.
   * @returns The address of the page to open.
   */
  begin(account: string): Promise<string>;

  /**
   * Finish a sign-in.
   *
   * @param answer What the last page hands over.
   * @param linked The account of the linked vault, if any.
   * @returns The session.
   */
  finish(
    answer: string | Record<string, string>,
    linked: string | null,
  ): Promise<Session>;

  /**
   * Open the session kept on this device.
   *
   * @param did The account.
   * @returns The session, or `null` when the user has to sign in again.
   */
  restore(did: string): Promise<Session | null>;

  /**
   * End the session, and forget it. A sign-in that is still finishing leaves
   * no session behind.
   */
  signOut(): Promise<void>;
}

/**
 * What the plugin needs from the application that runs it.
 */
export interface Platform {
  /**
   * The files of the vault.
   */
  vault: VaultIO;

  /**
   * The name of the configuration folder.
   */
  configDir: string;

  /**
   * Indicates if this is a phone or a tablet.
   */
  mobile: boolean;

  /**
   * The version of the plugin.
   */
  version: string;

  /**
   * The system and the application, for a bug report.
   */
  system: string;

  /**
   * The first name to propose for this device.
   */
  deviceName: string;

  /**
   * Read a value that stays on this device.
   */
  loadLocal: (key: string) => unknown;

  /**
   * Keep a value on this device, or forget it with `null`.
   */
  saveLocal: (key: string, value: unknown) => void;

  /**
   * Read a secret of this device, empty when it was erased.
   */
  loadSecret: (id: string) => string | null;

  /**
   * Keep a secret on this device.
   */
  saveSecret: (id: string, value: string) => void;

  /**
   * Keep the settings, which may travel with the vault.
   */
  saveSettings: (settings: unknown) => Promise<void>;

  /**
   * Open the local state that has a name.
   */
  openStore: (name: string) => Promise<LocalStore>;

  /**
   * Open the way to sign in that keeps its sessions under a name.
   */
  openGateway: (name: string) => Gateway;

  /**
   * Tell something to the user, wherever they are.
   */
  notify: (message: string) => void;

  /**
   * The clock, in milliseconds.
   */
  now: () => number;

  /**
   * The source of random bytes, given a length.
   */
  random: (length: number) => Uint8Array;

  /**
   * Call a function later, and return how to cancel it.
   */
  later: (work: () => void, ms: number) => () => void;
}
