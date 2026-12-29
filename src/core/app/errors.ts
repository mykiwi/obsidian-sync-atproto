import { SignInError, type SignInFailure } from "../auth/session.js";
import type { ProblemCode, StopReason } from "../contracts.js";
import {
  UnsupportedKeyringError,
  WrongSecretError,
} from "../crypto/keyring.js";
import type { PassphraseProblem } from "../crypto/passphrase.js";
import {
  KeyringError,
  type KeyringErrorCode,
  WeakPassphraseError,
} from "../keyring/service.js";
import { RemoteError, type RemoteErrorKind } from "../remote/errors.js";
import { StoreError } from "../errors.js";
import { CycleEnd } from "../sync/stop.js";
import { UserError, type UserErrorCode } from "./model.js";

/**
 * What to say when the server has another vault than the one of this device.
 */
const OTHER_KEY = "The server has another vault in the place of this one.";

/**
 * What to say of a vault that a device with its key can repair.
 */
const DAMAGED =
  "This vault is damaged on the server. Repair it from a device that is unlocked.";

/**
 * What to say of a sign-in, when its own message is not for everybody.
 */
const SIGN_IN_MESSAGES: Partial<Record<SignInFailure, string>> = {
  "no-spaces":
    "This server cannot keep a vault yet: it does not support private spaces.",
};

/**
 * What to say of a keyring that an operation cannot go on with.
 */
const KEYRING_MESSAGES: Record<KeyringErrorCode, string> = {
  absent:
    "What opens this vault is missing on the server. Repair it from a device that is unlocked.",
  "other-key": OTHER_KEY,
  "info-altered": DAMAGED,
  "slots-altered": DAMAGED,
  older:
    "The server gave back an old copy of this vault. Repair it from a device that is unlocked.",
  forked: DAMAGED,
  exists: "Another device already created this vault. Join it instead.",
  damaged:
    "This vault has notes, but what opens it is missing. Repair it from a device that is unlocked.",
  full: "This vault already has eight passphrases and recovery keys.",
  superseded:
    "Another device changed the passphrase or recovery key at the same time. Try again.",
  busy: "Other devices keep changing the passphrase or recovery key. Try again later.",
};

/**
 * What to say of a passphrase that is easy to guess.
 */
const PASSPHRASE_MESSAGES: Record<PassphraseProblem, string> = {
  "too-short": "The passphrase is too short.",
  "too-simple": "The passphrase does not have enough different characters.",
  sequence: "The passphrase is a sequence of keys.",
  repeated: "The passphrase repeats itself.",
  common: "The passphrase is too common.",
  personal: "The passphrase contains the name of your account or of the vault.",
};

/**
 * What to say of a request that failed.
 */
const REMOTE_MESSAGES: Record<RemoteErrorKind, string> = {
  session: "Sign in again to continue.",
  stopped: "The server does not give access to this vault.",
  waiting: "The server asks to wait. Try again later.",
  offline: "The server cannot be reached.",
  exists: "Another device was faster. Try again.",
  "blob-missing": "The server lost a file during the upload. Try again.",
  "too-large": "The server refuses a request of this size.",
  request: "The server refused the request.",
};

/**
 * What to say when the synchronization cannot go on.
 */
const STOP_MESSAGES: Record<StopReason, string> = {
  "vault-missing": "The vault is not on the server anymore.",
  "history-lost": "The server lost a part of the history.",
  "other-key": OTHER_KEY,
  "account-unavailable": "The account is suspended or deactivated.",
  "app-refused": "The server refuses this application.",
};

/**
 * What to say of a file that an order of the user cannot change.
 */
export const PROBLEM_MESSAGES: Record<ProblemCode, string> = {
  excluded: "Your settings exclude it.",
  hidden: "Hidden files and the Obsidian folder are not synchronized.",
  "path-invalid": "Its path cannot be used on every device.",
  "too-large": "It is larger than the maximum size.",
  "too-large-for-server": "It is too large for the server.",
  "name-impossible": "Its name is impossible on this device.",
  "case-clash":
    "Another file or folder has this name, or the same one with other capital letters.",
  "not-downloaded": "Your cloud storage did not download it.",
  "read-failed": "It could not be read.",
  "write-failed": "It could not be written.",
  "write-interrupted": "Obsidian closed while it was writing it.",
  "move-interrupted": "Obsidian closed while it was moving it.",
  "content-missing": "The server does not have its content.",
  "content-altered":
    "The content that the server gave is not the one that was sent.",
  "history-incomplete": "A part of its history is missing on the server.",
  "change-invalid": "One of its changes cannot be used.",
  "commit-unreadable": "A part of its history cannot be read.",
  "server-refused": "The server refused it.",
};

/**
 * Determine if a failure comes from a full disk.
 *
 * @param error The failure of the local database.
 * @returns Whether the system refused to keep more.
 */
export function isOutOfSpace(error: unknown): boolean {
  return (
    error instanceof StoreError &&
    (error.cause as { name?: unknown } | null | undefined)?.name ===
      "QuotaExceededError"
  );
}

/**
 * Get what a screen can offer after a failure.
 *
 * @param error The failure.
 * @returns The class of the failure.
 */
function codeOf(error: unknown): UserErrorCode {
  if (error instanceof WrongSecretError) {
    return "wrong-secret";
  }
  if (isOutOfSpace(error)) {
    return "no-space";
  }
  const kind =
    error instanceof CycleEnd
      ? error.outcome.kind
      : error instanceof RemoteError || error instanceof SignInError
        ? error.kind
        : null;
  switch (kind) {
    case "session":
      return "sign-in";
    case "offline":
    case "waiting":
      return "unreachable";
    default:
      return "other";
  }
}

/**
 * Get what to say of a failure.
 *
 * @param error The failure.
 * @returns The text, or `null` for a failure that nobody expected.
 */
function messageOf(error: unknown): string | null {
  if (error instanceof SignInError) {
    return SIGN_IN_MESSAGES[error.kind] ?? error.message;
  }
  if (error instanceof WrongSecretError) {
    // A damaged vault gives the same error, as nothing tells the two apart.
    return "This passphrase or recovery key does not open the vault. If you are sure of it, the vault may be damaged on the server: look at the sync status of a device that is unlocked.";
  }
  if (error instanceof UnsupportedKeyringError) {
    return "Update the plugin to open this vault.";
  }
  if (error instanceof WeakPassphraseError) {
    return PASSPHRASE_MESSAGES[error.problem];
  }
  if (error instanceof KeyringError) {
    return KEYRING_MESSAGES[error.code];
  }
  if (error instanceof RemoteError) {
    return error.reason
      ? STOP_MESSAGES[error.reason]
      : REMOTE_MESSAGES[error.kind];
  }
  if (error instanceof CycleEnd) {
    const { outcome } = error;
    switch (outcome.kind) {
      case "stopped":
        return STOP_MESSAGES[outcome.reason];
      case "update":
        return "Update the plugin to open this vault.";
      default:
        return REMOTE_MESSAGES[
          outcome.kind === "session" ? "session" : "offline"
        ];
    }
  }
  if (error instanceof StoreError) {
    return isOutOfSpace(error)
      ? "This device has no space left. Free some space, then try again."
      : "The local database cannot be used. Restart Obsidian.";
  }
  if (error instanceof RangeError) {
    return "This device does not have enough free memory to open the vault.";
  }
  return null;
}

/**
 * Run something for a screen, with errors that the user can read.
 *
 * @template T What the work gives.
 *
 * @param work The work to do.
 * @returns What the work gives.
 *
 * @throws {UserError} For each failure that has an explanation. A cancelled
 *   work and an unexpected failure pass through as they are.
 */
export async function explained<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const message = error instanceof UserError ? null : messageOf(error);
    throw message === null ? error : new UserError(message, codeOf(error));
  }
}
