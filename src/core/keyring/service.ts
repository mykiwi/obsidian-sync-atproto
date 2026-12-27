import type { MetaValues, RemoteStore } from "../contracts.js";
import { hex } from "../crypto/bytes.js";
import { metadataAad, open } from "../crypto/envelope.js";
import {
  isSlotUsable,
  type Kdf,
  MAX_SLOTS,
  newKdf,
  type Slot,
  unlock,
  type UnlockOptions,
  UnsupportedKeyringError,
  wrapMasterKey,
  WrongSecretError,
} from "../crypto/keyring.js";
import { newMasterKey, openVaultKeys, type VaultKeys } from "../crypto/keys.js";
import {
  newSeed,
  type PassphraseProblem,
  passphraseProblem,
  seedToText,
} from "../crypto/passphrase.js";
import {
  type KeyringInfo,
  type KeyringRecord,
  openKeyring,
  sealKeyring,
  slotsHashOf,
} from "../format/keyring.js";
import { KEYRING_NSID } from "../format/nsid.js";
import { RemoteError } from "../remote/errors.js";

/**
 * The last keyring that a device accepted, as its local state keeps it.
 */
export type AcceptedKeyring = MetaValues["keyring"];

/**
 * A keyring that our master key authenticated.
 */
export interface VerifiedKeyring {
  /**
   * The keyring to remember on this device.
   */
  keyring: AcceptedKeyring;

  /**
   * The name of the vault, and the labels of the slots.
   */
  info: KeyringInfo;
}

/**
 * The reasons for which the keyring of the server is not accepted.
 *
 * - `absent`: the server has none.
 * - `other-key`: it belongs to another vault.
 * - `info-altered`: nobody who has our master key wrote its metadata.
 * - `slots-altered`: its metadata is ours, and describes other slots.
 * - `older`: it is authentic, and was already replaced.
 * - `forked`: it has the generation of ours, and other slots.
 */
export type KeyringAnomaly =
  | "absent"
  | "other-key"
  | "info-altered"
  | "slots-altered"
  | "older"
  | "forked";

/**
 * What a device finds when it compares the server with what it knows.
 */
export type KeyringCheck =
  | ({ kind: "same" | "newer" } & VerifiedKeyring)
  | { kind: KeyringAnomaly };

/**
 * What an unlock finds, `unreachable` when only the copy of this device could
 * be opened.
 */
export type UnlockCheck = KeyringCheck | { kind: "unreachable" };

/**
 * The reasons for which an operation on the keyring stops.
 *
 * - `exists`: another device created the keyring of this vault first.
 * - `damaged`: the vault has records and no keyring.
 * - `full`: no slot is left for a new secret.
 * - `superseded`: another device replaced the new secret right away.
 * - `busy`: other devices kept changing the keyring.
 */
export type KeyringErrorCode =
  | KeyringAnomaly
  | "exists"
  | "damaged"
  | "full"
  | "superseded"
  | "busy";

/**
 * The error for a keyring that an operation cannot go on with.
 */
export class KeyringError extends Error {
  /**
   * Create a new keyring error instance.
   *
   * @param code The reason, for the message to show.
   */
  constructor(readonly code: KeyringErrorCode) {
    super(`The keyring operation stopped: ${code}.`);
  }
}

/**
 * The error for a new passphrase that is too easy to guess.
 */
export class WeakPassphraseError extends Error {
  /**
   * Create a new weak passphrase error instance.
   *
   * @param problem The first problem found.
   */
  constructor(readonly problem: PassphraseProblem) {
    super(`The passphrase is refused: ${problem}.`);
  }
}

/**
 * The state of a vault, as someone who does not have its key sees it.
 */
export type VaultState = "ready" | "unfinished" | "damaged";

/**
 * What a passphrase or a generated key gives access to.
 */
export interface UnlockedVault {
  /**
   * The 32-byte master key.
   */
  masterKey: Uint8Array;

  /**
   * The keys derived from the master key.
   */
  keys: VaultKeys;
}

/**
 * What an unlock gives, whatever the state of the server.
 */
export interface UnlockResult extends UnlockedVault {
  /**
   * What the server has. The right secret does not prove that its keyring is
   * the current one, nor that nobody altered it.
   */
  check: UnlockCheck;
}

/**
 * The controls of an unlock, and what this device remembers of the vault.
 */
export interface UnlockVaultOptions extends UnlockOptions {
  /**
   * The key identifier of the vault that this device is linked to.
   */
  keyId?: Uint8Array;

  /**
   * The last keyring that this device accepted.
   */
  known?: AcceptedKeyring | null;
}

/**
 * What the creation of a vault needs.
 */
export interface NewVault {
  /**
   * The name to show on every device, which the server cannot read.
   */
  name: string;

  /**
   * The passphrase, or `null` to rely on the recovery key only.
   */
  passphrase: string | null;

  /**
   * The generated key that the user wrote down, or `null` when the user
   * refused to have one.
   */
  recoveryKey: string | null;

  /**
   * The master key given to `saveKey` by an attempt that did not end.
   */
  masterKey?: Uint8Array;

  /**
   * Store the master key on this device, before the keyring exists.
   *
   * When it rejects, nothing is created.
   *
   * @param masterKey The key to store.
   * @param keyId The identifier to store it under.
   */
  saveKey(masterKey: Uint8Array, keyId: Uint8Array): Promise<void>;

  /**
   * Erase the stored master key, because the server certainly has no keyring
   * that it opens. After a lost answer, it is kept.
   *
   * @param keyId The identifier it was stored under.
   */
  dropKey?(keyId: Uint8Array): void;

  /**
   * Receive the progress of the last check, which opens the new keyring.
   *
   * @param fraction The part done, from 0 to 1.
   */
  onProgress?(fraction: number): void;
}

/**
 * The result of a creation.
 */
export interface CreatedVault extends UnlockedVault, VerifiedKeyring {}

/**
 * A way to open the vault, for the settings.
 */
export interface KeySlot {
  /**
   * The label given at its creation.
   */
  label: string;

  /**
   * The time of its creation, in milliseconds.
   */
  createdAt: number;

  /**
   * The nature of the secret, `unsupported` when this version cannot use it.
   */
  kind: "passphrase" | "generated-key" | "unsupported";
}

/**
 * The settings of a keyring service.
 */
export interface KeyringServiceOptions {
  /**
   * The journal of the vault.
   */
  store: RemoteStore;

  /**
   * The public name of the account, which a passphrase must not contain.
   */
  handle?: string;

  /**
   * The clock that dates the slots.
   */
  now?: () => number;
}

/**
 * The label of the slot that each derivation gives.
 */
const LABELS: Record<Kdf["name"], string> = {
  argon2id: "Passphrase",
  "hkdf-sha256": "Recovery key",
};

/**
 * The number of times that a change starts over after another device's change.
 */
const MAX_ATTEMPTS = 5;

/**
 * The shape of a marker key.
 *
 * A server can invent markers. Fifteen digits leave room under the largest
 * safe integer, so that an invented one cannot end the generations.
 */
const MARKER = /^gen-(\d{1,15})$/;

/**
 * Create a new generated key, for the user to write down.
 *
 * @returns The key, in 8 groups of 4 characters.
 */
export function newRecoveryKey(): string {
  return seedToText(newSeed());
}

/**
 * Open the metadata of a keyring, and tell what is wrong with it.
 *
 * @param keys The keys of our vault.
 * @param record The keyring, not verified.
 * @returns The metadata, or what was altered.
 */
async function authenticate(
  keys: VaultKeys,
  record: KeyringRecord,
): Promise<KeyringInfo | "info-altered" | "slots-altered"> {
  const info = await openKeyring(keys.metaBits, record);
  if (info) {
    return info;
  }
  try {
    await open(keys.metaBits, metadataAad(KEYRING_NSID, "self"), record.info);
    return "slots-altered";
  } catch {
    return "info-altered";
  }
}

/**
 * Open the keyring that this device kept.
 *
 * @param keys The keys of our vault.
 * @param keyring The last accepted keyring.
 * @returns The keyring with its metadata.
 *
 * @throws {KeyringError} When the local copy itself is damaged.
 */
async function openCopy(
  keys: VaultKeys,
  keyring: AcceptedKeyring,
): Promise<VerifiedKeyring> {
  const info = await authenticate(keys, keyring.record);
  if (typeof info === "string") {
    throw new KeyringError(info);
  }
  return { keyring, info };
}

/**
 * List the ways to open a vault, from the copy that this device kept.
 *
 * @param keys The keys of our vault.
 * @param keyring The last accepted keyring.
 * @returns The slots, in the order of the keyring.
 *
 * @throws {KeyringError} When the local copy is damaged.
 */
export async function listSlots(
  keys: VaultKeys,
  keyring: AcceptedKeyring,
): Promise<KeySlot[]> {
  const { info } = await openCopy(keys, keyring);
  return keyring.record.slots.map((slot, at) => {
    const { label, createdAt } = info.slots[at]!;
    if (!isSlotUsable(slot)) {
      return { label, createdAt, kind: "unsupported" };
    }
    const kind = slot.kdf.name === "argon2id" ? "passphrase" : "generated-key";
    return { label, createdAt, kind };
  });
}

/**
 * Compare a keyring of the server with what this device knows.
 *
 * @param keys The keys of our vault.
 * @param remote The keyring read from the server, or `null` for an absence.
 * @param known The last accepted keyring, or `null` for a new device.
 * @returns Either a keyring to remember, or what is wrong.
 */
async function compare(
  keys: VaultKeys,
  remote: { cid: string; record: KeyringRecord } | null,
  known: AcceptedKeyring | null,
): Promise<KeyringCheck> {
  if (remote === null) {
    return { kind: "absent" };
  }
  const { cid, record } = remote;
  if (hex(record.keyId) !== hex(keys.keyId)) {
    return { kind: "other-key" };
  }
  const info = await authenticate(keys, record);
  if (typeof info === "string") {
    return { kind: info };
  }
  const verified = { keyring: { record, cid, gen: info.gen }, info };
  if (known === null || info.gen > known.gen) {
    return { kind: "newer", ...verified };
  }
  if (info.gen < known.gen) {
    return { kind: "older" };
  }
  return info.slotsHash === (await slotsHashOf(known.record.slots))
    ? { kind: "same", ...verified }
    : { kind: "forked" };
}

/**
 * Determine if a check found a keyring to go on with.
 *
 * @param check The result of the check.
 * @returns Whether the keyring is authentic and up to date.
 */
export function isAccepted(
  check: UnlockCheck,
): check is Extract<KeyringCheck, VerifiedKeyring> {
  return check.kind === "same" || check.kind === "newer";
}

/**
 * Send a write whose effect the caller reads back in every case.
 *
 * @param write The request.
 * @returns The error when the write lost a race or when its answer was lost,
 *   or `null`.
 *
 * @throws {RemoteError} When the server refused the write for another reason.
 */
async function send(write: Promise<void>): Promise<RemoteError | null> {
  try {
    await write;
    return null;
  } catch (error) {
    if (
      error instanceof RemoteError &&
      (error.kind === "exists" || error.kind === "offline")
    ) {
      return error;
    }
    throw error;
  }
}

/**
 * Check that a secret opens the slot made for it.
 *
 * @param record The keyring, as read from the server.
 * @param name The derivation of the slot. A passphrase can have the shape of a
 *   generated key, and must open its own slot.
 * @param secret The secret as typed.
 * @param onProgress The function that receives the part done, from 0 to 1.
 *
 * @throws {WrongSecretError} When it does not open.
 * @throws {UnsupportedKeyringError} When there is no such slot.
 * @throws {RangeError} When the device lacks the memory for Argon2id.
 */
async function assertOpens(
  record: KeyringRecord,
  name: Kdf["name"],
  secret: string,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  const slots = record.slots.filter(({ kdf }) => kdf.name === name);
  const masterKey = await unlock(record.keyId, slots, secret, {
    ...(onProgress && { onProgress }),
  });
  masterKey.fill(0);
}

/**
 * The operations on the keyring of one vault.
 *
 * Nothing is kept between two calls: the caller stores the keyring that a
 * method returns, and gives it back as `known`.
 *
 * When a write rejects with an `offline` error, it may have arrived all the
 * same. Starting it again with the same secret is always safe.
 */
export class KeyringService {
  /**
   * The journal of the vault.
   */
  private readonly store: RemoteStore;

  /**
   * The public name of the account.
   */
  private readonly handle: string;

  /**
   * The clock that dates the slots.
   */
  private readonly now: () => number;

  /**
   * Create a new keyring service instance.
   *
   * @param options The vault and the account.
   */
  constructor({ store, handle = "", now = Date.now }: KeyringServiceOptions) {
    this.store = store;
    this.handle = handle;
    this.now = now;
  }

  /**
   * Determine what can be done with a vault, without its key.
   *
   * @returns The state: `ready` to unlock, `unfinished` when its creation can
   *   be completed, or `damaged` when its keyring is lost.
   *
   * @throws {RemoteError} When a request fails.
   */
  async inspect(): Promise<VaultState> {
    if (await this.store.getKeyring()) {
      return "ready";
    }
    for (const collection of ["keyring", "commit", "pack"] as const) {
      const { items } = await this.store.listKeys(collection);
      if (items.length > 0) {
        // Another device may have created the vault between the two requests.
        return (await this.store.getKeyring()) ? "ready" : "damaged";
      }
    }
    return "unfinished";
  }

  /**
   * Create the keyring of an empty vault.
   *
   * @param vault The name, the secrets, and where to store the master key.
   * @returns The keys, and the keyring to remember.
   *
   * @throws {RangeError} When there is no secret at all, when the recovery key
   *   is malformed, or when the device lacks the memory for Argon2id.
   * @throws {WeakPassphraseError} When the passphrase is easy to guess.
   * @throws {KeyringError} When the vault is not empty (`exists`, `damaged`),
   *   or when the server gives back another keyring than the one sent.
   * @throws {WrongSecretError} When the keyring of an earlier attempt exists,
   *   with other secrets than these ones.
   * @throws {RemoteError} When a request fails.
   */
  async create(vault: NewVault): Promise<CreatedVault> {
    const { name, passphrase, recoveryKey } = vault;
    const secrets: [Kdf["name"], string][] = [];
    if (passphrase !== null) {
      this.assertStrong(passphrase, name);
      secrets.push(["argon2id", passphrase]);
    }
    if (recoveryKey !== null) {
      secrets.push(["hkdf-sha256", recoveryKey]);
    }
    if (secrets.length === 0) {
      throw new RangeError("A vault needs a passphrase or a recovery key.");
    }
    const state = await this.inspect();
    if (state === "damaged") {
      throw new KeyringError("damaged");
    }

    const masterKey = vault.masterKey ?? newMasterKey();
    const keys = await openVaultKeys(masterKey);
    let failure: RemoteError | null = null;
    if (state === "unfinished") {
      const slots: Slot[] = [];
      for (const [kdf, secret] of secrets) {
        slots.push(
          await wrapMasterKey(masterKey, keys.keyId, newKdf(kdf), secret),
        );
      }
      const createdAt = this.now();
      const record = await sealKeyring(
        keys.metaBits,
        { v: 1, keyId: keys.keyId, slots },
        {
          name,
          gen: 1,
          slots: secrets.map(([kdf]) => ({ label: LABELS[kdf], createdAt })),
        },
      );
      // The app may stop right after the creation: without this copy, only the
      // secrets would open a vault that the user believes unfinished.
      await vault.saveKey(masterKey, keys.keyId);
      try {
        failure = await send(this.store.createKeyring(record));
      } catch (error) {
        vault.dropKey?.(keys.keyId);
        throw error;
      }
    }

    const check = await this.check(keys, null);
    if (check.kind === "absent" && failure) {
      throw failure;
    }
    if (check.kind === "other-key") {
      vault.dropKey?.(keys.keyId);
      throw new KeyringError("exists");
    }
    if (!isAccepted(check)) {
      throw new KeyringError(check.kind);
    }
    for (const [kdf, secret] of secrets) {
      await assertOpens(
        check.keyring.record,
        kdf,
        secret,
        kdf === "argon2id"
          ? (fraction) => vault.onProgress?.(fraction)
          : undefined,
      );
    }
    return { masterKey, keys, keyring: check.keyring, info: check.info };
  }

  /**
   * Unlock the vault with a passphrase or a generated key.
   *
   * When the secret does not open the keyring of the server, the copy of this
   * device is tried too, and the progress starts again: a server that went
   * back in time must not lock out the person who has the current secret. This
   * copy is also enough when the server cannot be reached.
   *
   * @param secret The text as typed.
   * @param options The progress, the cancellation, and what is known.
   * @returns The keys, and how the server compares with what is known.
   *
   * @throws {KeyringError} When there is no keyring (`absent`), or when it is
   *   the one of another vault (`other-key`).
   * @throws {WrongSecretError} When the secret opens no slot, or when it only
   *   opens a copy that another device has replaced since.
   * @throws {UnsupportedKeyringError} When no slot can be used.
   * @throws {RangeError} When the device lacks the memory for Argon2id.
   * @throws {DOMException} When the signal stopped the unlock (`AbortError`).
   * @throws {RemoteError} When the server refuses the request, or when it
   *   cannot be reached and nothing is known.
   */
  async unlock(
    secret: string,
    options: UnlockVaultOptions = {},
  ): Promise<UnlockResult> {
    const { known = null, keyId = known?.record.keyId } = options;
    let remote: Awaited<ReturnType<RemoteStore["getKeyring"]>> = null;
    let isReached = true;
    try {
      remote = await this.store.getKeyring();
    } catch (error) {
      if (
        known === null ||
        !(error instanceof RemoteError) ||
        (error.kind !== "offline" && error.kind !== "waiting")
      ) {
        throw error;
      }
      isReached = false;
    }
    if (remote && keyId && hex(remote.record.keyId) !== hex(keyId)) {
      throw new KeyringError("other-key");
    }
    const records = remote ? [remote.record] : [];
    if (
      known &&
      (!remote ||
        (await slotsHashOf(remote.record.slots)) !==
          (await slotsHashOf(known.record.slots)))
    ) {
      records.push(known.record);
    }

    let failure: Error = new KeyringError("absent");
    for (const [at, record] of records.entries()) {
      let masterKey: Uint8Array;
      try {
        masterKey = await unlock(record.keyId, record.slots, secret, options);
      } catch (error) {
        if (
          !(error instanceof WrongSecretError) &&
          !(error instanceof UnsupportedKeyringError)
        ) {
          throw error;
        }
        failure = at === 0 ? error : failure;
        continue;
      }
      const keys = await openVaultKeys(masterKey);
      const check: UnlockCheck = isReached
        ? await compare(keys, remote, known)
        : { kind: "unreachable" };
      // An authentic change replaced the secret that opens our old copy.
      const isOutdated = record === known?.record && check.kind === "newer";
      if (!isOutdated) {
        return { masterKey, keys, check };
      }
      masterKey.fill(0);
    }
    throw failure;
  }

  /**
   * Compare the keyring of the server with the last accepted one.
   *
   * @param keys The keys of our vault.
   * @param known The last accepted keyring, or `null` when there is none.
   * @returns Either a keyring to remember, or what is wrong.
   *
   * @throws {RemoteError} When the request fails.
   */
  async check(
    keys: VaultKeys,
    known: AcceptedKeyring | null,
  ): Promise<KeyringCheck> {
    return compare(keys, await this.store.getKeyring(), known);
  }

  /**
   * Check that a secret opens the current keyring, before the key is erased.
   *
   * @param keys The keys of our vault.
   * @param known The last accepted keyring, or `null` when there is none.
   * @param secret The text as typed.
   * @param options The progress and the cancellation.
   * @returns The keyring to remember.
   *
   * @throws {KeyringError} When the keyring of the server is not acceptable:
   *   the secret may not open the one that comes back later.
   * @throws {WrongSecretError} When the secret opens no slot.
   * @throws {UnsupportedKeyringError} When no slot can be used.
   * @throws {RangeError} When the device lacks the memory for Argon2id.
   * @throws {DOMException} When the signal stopped the check (`AbortError`).
   * @throws {RemoteError} When the request fails.
   */
  async verifySecret(
    keys: VaultKeys,
    known: AcceptedKeyring | null,
    secret: string,
    options: UnlockOptions = {},
  ): Promise<VerifiedKeyring> {
    const current = await this.demand(keys, known);
    const { keyId, slots } = current.keyring.record;
    const masterKey = await unlock(keyId, slots, secret, options);
    masterKey.fill(0);
    return current;
  }

  /**
   * Replace every passphrase with a new one, or add the first one.
   *
   * @param vault The keys of the vault.
   * @param known The last accepted keyring, or `null` when there is none.
   * @param passphrase The new passphrase.
   * @param onProgress The function that receives the progress of the last
   *   check, which opens the new slot.
   * @param onWrite The function called once the slot is ready, right before
   *   the server changes. It throws to give up.
   * @returns The keyring to remember.
   *
   * @throws {WeakPassphraseError} When the passphrase is easy to guess.
   * @throws {KeyringError} When the keyring cannot be changed.
   * @throws {WrongSecretError} When the stored slot does not open.
   * @throws {RangeError} When the device lacks the memory for Argon2id.
   * @throws {RemoteError} When a request fails.
   */
  async changePassphrase(
    vault: UnlockedVault,
    known: AcceptedKeyring | null,
    passphrase: string,
    onProgress?: (fraction: number) => void,
    onWrite?: () => void,
  ): Promise<VerifiedKeyring> {
    const current = await this.demand(vault.keys, known);
    this.assertStrong(passphrase, current.info.name);
    return this.replaceSlots(
      vault,
      current,
      "argon2id",
      passphrase,
      onProgress,
      onWrite,
    );
  }

  /**
   * Replace every generated key with a new one, or add the first one.
   *
   * @param vault The keys of the vault.
   * @param known The last accepted keyring, or `null` when there is none.
   * @param recoveryKey The new key, that the user already wrote down.
   * @returns The keyring to remember.
   *
   * @throws {KeyringError} When the keyring cannot be changed.
   * @throws {WrongSecretError} When the stored slot does not open.
   * @throws {RangeError} When the new key is malformed.
   * @throws {RemoteError} When a request fails.
   */
  async changeRecoveryKey(
    vault: UnlockedVault,
    known: AcceptedKeyring | null,
    recoveryKey: string,
  ): Promise<VerifiedKeyring> {
    const current = await this.demand(vault.keys, known);
    return this.replaceSlots(vault, current, "hkdf-sha256", recoveryKey);
  }

  /**
   * Write the local copy again, when the server lost or altered the keyring.
   *
   * Nothing is written when the server has an acceptable keyring after all.
   *
   * @param keys The keys of our vault.
   * @param known The last accepted keyring.
   * @returns The keyring to remember.
   *
   * @throws {KeyringError} When the server has the keyring of another vault
   *   (`other-key`), when the local copy is damaged, or when the server keeps
   *   refusing the repair (`busy`).
   * @throws {RemoteError} When a request fails.
   */
  async repair(
    keys: VaultKeys,
    known: AcceptedKeyring,
  ): Promise<VerifiedKeyring> {
    let copy = await openCopy(keys, known);
    let failure: RemoteError | null = null;
    // The writes stop at the last turn, which only reads back.
    for (let attempt = 0; attempt <= MAX_ATTEMPTS; attempt++) {
      const check = await this.check(keys, copy.keyring);
      if (check.kind === "other-key") {
        throw new KeyringError("other-key");
      }
      const reached = await this.lastGeneration();
      if (isAccepted(check)) {
        copy = { keyring: check.keyring, info: check.info };
        if (copy.keyring.gen >= reached) {
          return copy;
        }
      }
      if (failure?.kind === "offline") {
        throw failure;
      }
      if (attempt < MAX_ATTEMPTS) {
        const { record, gen } = copy.keyring;
        // A device may have accepted the generation that followed the last
        // marker: ours has to be greater for that device to accept it.
        const leaving = Math.max(gen, reached);
        const next = await sealKeyring(keys.metaBits, record, {
          ...copy.info,
          gen: leaving + 1,
        });
        failure = await send(
          check.kind === "absent"
            ? this.store.createKeyring(next, leaving)
            : this.store.replaceKeyring(next, leaving),
        );
      }
    }
    throw new KeyringError("busy");
  }

  // --- Internals -------------------------------------------------------------

  /**
   * Refuse a new passphrase that is easy to guess.
   *
   * @param passphrase The passphrase as typed.
   * @param vaultName The name that it must not contain.
   *
   * @throws {WeakPassphraseError} When it is.
   */
  private assertStrong(passphrase: string, vaultName: string): void {
    const problem = passphraseProblem(passphrase, {
      handle: this.handle,
      vaultName,
    });
    if (problem) {
      throw new WeakPassphraseError(problem);
    }
  }

  /**
   * Read the keyring, and refuse to go on with one that is not acceptable.
   *
   * @param keys The keys of our vault.
   * @param known The last accepted keyring, or `null` when there is none.
   * @returns The keyring with its metadata.
   *
   * @throws {KeyringError} When something is wrong with it.
   * @throws {RemoteError} When the request fails.
   */
  private async demand(
    keys: VaultKeys,
    known: AcceptedKeyring | null,
  ): Promise<VerifiedKeyring> {
    const check = await this.check(keys, known);
    if (!isAccepted(check)) {
      throw new KeyringError(check.kind);
    }
    return { keyring: check.keyring, info: check.info };
  }

  /**
   * Get the last generation that the markers prove.
   *
   * @returns The generation that followed the last one left behind, 1 when
   *   there is no marker.
   *
   * @throws {RemoteError} When a request fails.
   */
  private async lastGeneration(): Promise<number> {
    let last = 0;
    let cursor: string | null = null;
    do {
      const page = await this.store.listKeys("keyring", cursor ?? undefined);
      for (const { key } of page.items) {
        last = Math.max(last, Number(MARKER.exec(key)?.[1] ?? 0));
      }
      cursor = page.cursor;
    } while (cursor !== null);
    return last + 1;
  }

  /**
   * Replace the slots of one derivation with a new slot, and open it.
   *
   * The change is built again from the server when another device was faster,
   * so that the change of the other device stays.
   *
   * @param vault The keys of the vault.
   * @param start The keyring to start from.
   * @param name The derivation whose slots are replaced.
   * @param secret The secret as typed.
   * @param onProgress The function that receives the progress of the opening.
   * @param onWrite The function called before the first write.
   * @returns The keyring to remember.
   *
   * @throws {KeyringError} When the keyring cannot be changed.
   * @throws {WrongSecretError} When the stored slot does not open.
   * @throws {RangeError} When the secret is malformed, or when the device
   *   lacks the memory for Argon2id.
   * @throws {RemoteError} When a request fails.
   */
  private async replaceSlots(
    { masterKey, keys }: UnlockedVault,
    start: VerifiedKeyring,
    name: Kdf["name"],
    secret: string,
    onProgress?: (fraction: number) => void,
    onWrite?: () => void,
  ): Promise<VerifiedKeyring> {
    const slot = await wrapMasterKey(
      masterKey,
      keys.keyId,
      newKdf(name),
      secret,
    );
    onWrite?.();
    const label = { label: LABELS[name], createdAt: this.now() };
    let current = start;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const { record, gen } = current.keyring;
      // An old passphrase must not stay valid, so the slots that this version
      // cannot open go too, as long as they hold the same kind of secret.
      const isKept = (_: unknown, at: number) =>
        record.slots[at]?.kdf.name !== name;
      const slots = [...record.slots.filter(isKept), slot];
      if (slots.length > MAX_SLOTS) {
        throw new KeyringError("full");
      }
      const next = await sealKeyring(
        keys.metaBits,
        { ...record, slots },
        {
          ...current.info,
          gen: gen + 1,
          slots: [...current.info.slots.filter(isKept), label],
        },
      );
      const failure = await send(this.store.replaceKeyring(next, gen));

      const stored = await this.demand(keys, current.keyring);
      const isStored = stored.keyring.record.slots.some(
        ({ wrapped }) => hex(wrapped) === hex(slot.wrapped),
      );
      if (isStored) {
        await assertOpens(stored.keyring.record, name, secret, onProgress);
        return stored;
      }
      if (stored.keyring.gen === gen) {
        // The generation was already left, and the server still shows it.
        throw failure?.kind === "offline" ? failure : new KeyringError("older");
      }
      if (failure === null) {
        throw new KeyringError("superseded");
      }
      current = stored;
    }
    throw new KeyringError("busy");
  }
}
