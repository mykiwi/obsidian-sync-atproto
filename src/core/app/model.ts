import type {
  ConflictAction,
  HeldDeletion,
  OpenConflict,
  Preview,
  Problem,
  Progress,
  Settings,
  StopReason,
  VersionInfo,
} from "../contracts.js";
import type { PassphraseProblem } from "../crypto/passphrase.js";
import type { StorageReport } from "../history/storage.js";
import type { CommitInfo } from "../history/view.js";

/**
 * What the plugin is doing, as the user should see it.
 *
 * `synced` without a date means that no cycle ended yet, and `pending` that
 * changes wait because nothing leaves by itself.
 */
export type Activity =
  | { kind: "not-set-up" }
  | { kind: "starting" }
  | { kind: "synced"; at: number | null; pending: boolean }
  | { kind: "syncing"; progress: Progress | null }
  | { kind: "offline" }
  | { kind: "waiting"; until: number }
  | { kind: "signed-out" }
  | { kind: "locked" }
  | { kind: "update-needed" }
  | { kind: "stopped"; reason: StopReason }
  | { kind: "failed"; detail: string }
  | { kind: "keyring-damaged" };

/**
 * What a file becomes if the user takes the other version of a conflict.
 */
export interface OtherVersion {
  /**
   * The content.
   */
  bytes: Uint8Array;

  /**
   * Indicates if the content is the one that the file will have. Otherwise it
   * is the whole copy, for lack of the versions to merge.
   */
  isExact: boolean;
}

/**
 * The state of the plugin, for every screen.
 */
export interface Status {
  /**
   * What the plugin is doing.
   */
  activity: Activity;

  /**
   * The deletions that wait for a decision.
   */
  deletions: number;

  /**
   * The conflicts that wait for a decision.
   */
  conflicts: number;

  /**
   * The files with a problem.
   */
  problems: number;

  /**
   * The answers and the restorations that wait for a cycle.
   */
  requests: number;

  /**
   * Indicates if the user has to sign in again, which a locked device needs
   * before it can be unlocked.
   */
  signInNeeded: boolean;
}

/**
 * A vault that the account has on its server.
 */
export interface RemoteVault {
  /**
   * The address of the vault.
   */
  uri: string;

  /**
   * When it was created, in milliseconds, when it is known.
   */
  createdAt: number | null;

  /**
   * Whether it can be joined, was never finished, or lost its key record.
   */
  state: "ready" | "unfinished" | "damaged";
}

/**
 * A secret that the user can type to unlock the vault.
 */
export interface KeyInfo {
  /**
   * The nature of the secret.
   */
  kind: "passphrase" | "recovery-key" | "unknown";

  /**
   * The label given at its creation.
   */
  label: string;

  /**
   * When it was created, in milliseconds.
   */
  createdAt: number;
}

/**
 * What a slow key derivation needs from its screen.
 */
export interface WorkOptions {
  /**
   * Handle the progress, from 0 to 1.
   */
  onProgress?: (fraction: number) => void;

  /**
   * The signal that cancels the work.
   */
  signal?: AbortSignal;

  /**
   * Handle the moment from which the work cannot be cancelled anymore.
   */
  onFinal?: () => void;
}

/**
 * How far an order of the user went.
 *
 * It is `later` when it is kept for the next cycle that can carry it out, for
 * instance without network.
 */
export type Outcome = "done" | "later";

/**
 * What a screen can offer after an error, beyond its message.
 */
export type UserErrorCode =
  | "wrong-secret"
  | "sign-in"
  | "unreachable"
  | "no-space"
  | "other";

/**
 * An error whose message is written for the user.
 *
 * The screens show it as is, and anything else as an unexpected error.
 */
export class UserError extends Error {
  /**
   * Create a new user error instance.
   *
   * @param message The text to show.
   * @param code What the screen can offer.
   */
  constructor(
    message: string,
    readonly code: UserErrorCode = "other",
  ) {
    super(message);
    this.name = "UserError";
  }
}

/**
 * The setup of a vault on this device.
 *
 * Nothing is written on the server before `start`.
 */
export interface SetupModel {
  /**
   * List the vaults of the account, the most recent first.
   *
   * @returns What the server lists, with whether each one can be joined.
   */
  listVaults(): Promise<RemoteVault[]>;

  /**
   * Choose an existing vault, and open it with a secret.
   *
   * @param uri The address of the vault.
   * @param secret The passphrase or the recovery key.
   * @param options The progress and the cancellation.
   * @returns The name of the vault.
   */
  chooseVault(
    uri: string,
    secret: string,
    options?: WorkOptions,
  ): Promise<string>;

  /**
   * Choose to create a vault.
   *
   * @param name The name of the vault.
   * @param secrets The recovery key, the passphrase, or both.
   * @param unfinished The address of an unfinished vault to use.
   */
  chooseNew(
    name: string,
    secrets: { recoveryKey?: string; passphrase?: string },
    unfinished?: string,
  ): void;

  /**
   * Compute what the first synchronization would do.
   *
   * @param onProgress The listener for the progress.
   * @returns The number of files on each side.
   */
  preview(onProgress: (progress: Progress) => void): Promise<Preview>;

  /**
   * Create or join the chosen vault, and start to synchronize.
   *
   * @param deviceName The name of this device.
   * @param options The progress of the key derivation.
   */
  start(deviceName: string, options?: WorkOptions): Promise<void>;

  /**
   * Forget the choices, without any trace on the server.
   */
  cancel(): Promise<void>;
}

/**
 * Everything the interface can show and ask.
 *
 * The screens know nothing else: no engine, no session, no key.
 */
export interface AppModel {
  /**
   * The setup of a vault.
   */
  readonly setup: SetupModel;

  /**
   * Get the current state.
   *
   * @returns The state of the plugin.
   */
  status(): Status;

  /**
   * Call a function each time something to show changes.
   *
   * @param listener The function to call.
   * @returns The function that stops it.
   */
  subscribe(listener: () => void): () => void;

  /**
   * Get the account that is signed in.
   *
   * @returns The handle or DID, or `null` when nobody is.
   */
  account(): string | null;

  /**
   * Get the account that the linked vault belongs to, even when nobody is
   * signed in.
   *
   * @returns The handle or DID, or `null` without a linked vault.
   */
  linkedAccount(): string | null;

  /**
   * Get the name of the linked vault.
   *
   * @returns The name, or `null` when no vault is linked. A locked vault has
   *   an empty name when this device does not know it.
   */
  vaultName(): string | null;

  /**
   * Prepare a sign-in.
   *
   * @param account The handle, the DID or the server address, ignored when a
   *   vault is already linked to an account.
   * @returns The address of the page that the user has to open.
   */
  signIn(account: string): Promise<string>;

  /**
   * Finish a sign-in with the address of the page the user ended on.
   *
   * @param link The pasted link.
   */
  finishSignIn(link: string): Promise<void>;

  /**
   * End the session on this device. The key and the notes stay.
   */
  signOut(): Promise<void>;

  /**
   * Generate a recovery key, without recording it.
   *
   * @returns The key, in groups of four characters.
   */
  generateRecoveryKey(): string;

  /**
   * Explain why a new passphrase is refused.
   *
   * @param passphrase The passphrase that the user typed.
   * @param vaultName The name of the vault, which it must not contain.
   * @returns The reason, or `null` when it is accepted.
   */
  checkPassphrase(
    passphrase: string,
    vaultName: string,
  ): PassphraseProblem | null;

  /**
   * List the secrets that open the vault.
   *
   * @returns The secrets, or an empty list while the vault is locked.
   */
  keys(): Promise<KeyInfo[]>;

  /**
   * Unlock the vault on this device.
   *
   * @param secret The passphrase or the recovery key.
   * @param options The progress and the cancellation.
   */
  unlock(secret: string, options?: WorkOptions): Promise<void>;

  /**
   * Remove the key from this device.
   *
   * @param secret A secret that proves that the vault can be opened again, or
   *   `null` to lock without this proof.
   * @param options The progress and the cancellation.
   */
  lock(secret: string | null, options?: WorkOptions): Promise<void>;

  /**
   * Replace the passphrase.
   *
   * @param passphrase The new passphrase.
   * @param options The progress and the cancellation.
   */
  changePassphrase(passphrase: string, options?: WorkOptions): Promise<void>;

  /**
   * Replace the recovery key.
   *
   * @param recoveryKey The generated key, once the user wrote it down.
   */
  changeRecoveryKey(recoveryKey: string): Promise<void>;

  /**
   * Write the key record of the vault again from the copy of this device.
   */
  repairKeyring(): Promise<void>;

  /**
   * Synchronize now.
   */
  syncNow(): Promise<void>;

  /**
   * Forget the local state, and compare the disk with the server again.
   */
  resync(): Promise<void>;

  /**
   * Count the local files whose last content is not on the server.
   *
   * @returns The number of files, or `null` when it cannot be known, for
   *   instance while the vault is locked.
   */
  unsent(): Promise<number | null>;

  /**
   * Remove everything the plugin keeps on this device, except the notes.
   *
   * @throws {UserError} When a part resisted. The key is erased first.
   */
  disconnect(): Promise<void>;

  /**
   * Measure what each file and each version takes on the server.
   *
   * Nothing is measured again until the history changes.
   *
   * @returns The measure, or `null` while the history cannot be read.
   */
  storage(): StorageReport | null;

  /**
   * Describe the plugin for a bug report, without any personal data.
   *
   * @returns The text to copy.
   */
  debugInfo(): string;

  /**
   * Get the settings.
   *
   * @returns A copy of the settings.
   */
  settings(): Settings;

  /**
   * Change some settings.
   *
   * @param patch The settings that change.
   */
  updateSettings(patch: Partial<Settings>): Promise<void>;

  /**
   * Get the name of this device.
   *
   * @returns The name that its commits carry.
   */
  deviceName(): string;

  /**
   * Change the name of this device.
   *
   * @param name The new name.
   */
  renameDevice(name: string): Promise<void>;

  /**
   * Get the versions of the file at a path, the most recent first.
   *
   * @param path The path in the vault.
   * @returns The versions, or an empty list for a file never synchronized.
   */
  fileHistory(path: string): VersionInfo[];

  /**
   * Get the commits of the vault, the most recent first.
   *
   * @param limit The largest number of commits.
   * @param before The last commit of the previous page.
   * @returns The commits.
   */
  vaultHistory(limit: number, before?: string): CommitInfo[];

  /**
   * Get the deleted files, the last deleted first.
   *
   * @returns The last living version of each one.
   */
  deletedFiles(): VersionInfo[];

  /**
   * Get the open conflicts.
   *
   * @returns The conflicts, by path.
   */
  conflicts(): OpenConflict[];

  /**
   * Read what the file of a conflict becomes if the user takes the other
   * version.
   *
   * @param conflict The conflict to settle.
   * @returns The content, or `null` when the copy cannot be read.
   *
   * @throws {UserError} When the copy cannot be read now.
   */
  otherVersion(conflict: OpenConflict): Promise<OtherVersion | null>;

  /**
   * Get a version of a file.
   *
   * @param file The file identifier.
   * @param commit Which of its versions to get.
   * @returns The version, or `null` when it is unknown.
   */
  version(file: string, commit: string): VersionInfo | null;

  /**
   * Read the content of a version.
   *
   * @param version The version to read.
   * @returns The bytes, or `null` when the server lost them.
   *
   * @throws {UserError} When the content cannot be read now, for instance
   *   without network.
   */
  read(version: VersionInfo): Promise<Uint8Array | null>;

  /**
   * Read the content that a file has on this disk.
   *
   * @param path The path in the vault.
   * @returns The bytes, or `null` when there is no such file.
   */
  readDisk(path: string): Promise<Uint8Array | null>;

  /**
   * Get the size that a file has on this disk.
   *
   * @param path The path in the vault.
   * @returns The size in bytes, or `null` when there is no such file.
   */
  sizeOnDisk(path: string): Promise<number | null>;

  /**
   * Bring back versions, and synchronize.
   *
   * @param versions The versions to bring back.
   * @returns Whether every version is back.
   */
  restore(versions: VersionInfo[]): Promise<Outcome>;

  /**
   * Write a version next to its file.
   *
   * @param version The version to copy.
   * @returns The path of the copy.
   */
  saveCopy(version: VersionInfo): Promise<string>;

  /**
   * Settle conflicts, and synchronize.
   *
   * @param copies The file identifiers of the copies.
   * @param action What to keep. It replaces an earlier answer.
   * @returns Whether every conflict is settled.
   */
  resolve(copies: string[], action: ConflictAction): Promise<Outcome>;

  /**
   * Get the deletions that wait for a decision.
   *
   * @returns The deletions, by path.
   */
  heldDeletions(): HeldDeletion[];

  /**
   * Answer the question about these deletions, and synchronize.
   *
   * @param answer Whether to delete the files, or to bring them back.
   * @returns Whether it is carried out.
   */
  decideDeletions(answer: "delete" | "restore"): Promise<Outcome>;

  /**
   * Get the problems of the last cycle.
   *
   * @returns The problems, by path.
   */
  problems(): Problem[];

  /**
   * Try a file again.
   *
   * @param subject The subject of its problem.
   * @returns Whether a cycle tried it.
   */
  retry(subject: string): Promise<Outcome>;

  /**
   * Go on with a file whose history is incomplete.
   *
   * @param file The file identifier.
   * @returns Whether it is carried out.
   */
  continueFile(file: string): Promise<Outcome>;

  /**
   * Delete a file that cannot be used anymore from the vault, for every device.
   *
   * @param file The file identifier.
   * @returns Whether it is carried out.
   */
  removeFile(file: string): Promise<Outcome>;
}
