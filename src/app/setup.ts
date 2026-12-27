import type { LocalStore, Preview, Progress } from "../core/contracts.js";
import { hex } from "../core/crypto/bytes.js";
import { newMasterKey, openVaultKeys } from "../core/crypto/keys.js";
import { commitKey, commitTime } from "../core/format/commit.js";
import {
  isAccepted,
  KeyringError,
  KeyringService,
  type UnlockedVault,
  type VerifiedKeyring,
} from "../core/keyring/service.js";
import type { SyncEngine } from "../core/sync/engine.js";
import { setMeta, SyncState } from "../core/sync/state.js";
import {
  type RemoteVault,
  type SetupModel,
  UserError,
  type WorkOptions,
} from "../ui/model.js";
import type { DeviceMemory, Link } from "./device.js";
import { explained } from "./errors.js";
import type { Platform, Session } from "./platform.js";

/**
 * The number of vaults that are looked at together.
 */
const PARALLEL_VAULTS = 4;

/**
 * The local state of a vault, open.
 */
export interface OpenState {
  /**
   * The name of the local state.
   */
  name: string;

  /**
   * The store that keeps it.
   */
  store: LocalStore;

  /**
   * The state, loaded in memory.
   */
  state: SyncState;
}

/**
 * What a setup needs from the application, and gives it at the end.
 */
export interface SetupHost {
  /**
   * What runs the plugin.
   */
  platform: Platform;

  /**
   * What this device remembers.
   */
  memory: DeviceMemory;

  /**
   * Get the current session.
   */
  session: () => Promise<Session>;

  /**
   * Build an engine that nothing runs by itself.
   */
  engine: (
    uri: string,
    local: OpenState,
    vault: UnlockedVault,
    onProgress: (progress: Progress) => void,
  ) => SyncEngine;

  /**
   * Keep the master key on this device.
   */
  saveKey: (masterKey: Uint8Array, keyId: Uint8Array) => void;

  /**
   * Erase a master key that opens nothing.
   */
  dropKey: (keyId: Uint8Array) => void;

  /**
   * Start to synchronize a vault.
   */
  link: (link: Link, local: OpenState, vault: UnlockedVault) => Promise<void>;
}

/**
 * The vault that the user chose, before anything is written.
 */
interface Choice {
  /**
   * The address of the vault, `null` until a new one is created.
   */
  uri: string | null;

  /**
   * The name of the vault.
   */
  name: string;

  /**
   * The keys of the vault, `null` until those of a new one are created.
   */
  vault: UnlockedVault | null;

  /**
   * The key record of an existing vault, or the secrets of a new one.
   */
  source:
    | { kind: "existing"; keyring: VerifiedKeyring }
    | {
        kind: "new";
        secrets: { recoveryKey?: string; passphrase?: string };
      };
}

/**
 * Get the date that the address of a vault holds.
 *
 * @param uri The address of the vault.
 * @returns The time in milliseconds, or `null` for an address made elsewhere.
 */
function creationOf(uri: string): number | null {
  try {
    return commitTime(uri.slice(uri.lastIndexOf("/") + 1));
  } catch {
    return null;
  }
}

/**
 * Determine if an account owns a vault.
 *
 * @param uri The address of the vault, which starts with its owner.
 * @param did The account.
 * @returns Whether this account can be linked to the vault.
 */
function isOwnedBy(uri: string, did: string): boolean {
  return uri.split("/").includes(did);
}

/**
 * The setup of a vault on this device.
 */
export class Setup implements SetupModel {
  /**
   * What the user chose so far.
   */
  private choice: Choice | null = null;

  /**
   * The local state prepared for the choice.
   */
  private local: OpenState | null = null;

  /**
   * The local states of the previous choices, to be closed.
   */
  private stale: OpenState[] = [];

  /**
   * Create a new setup instance.
   *
   * @param host What the setup works with.
   */
  constructor(private readonly host: SetupHost) {}

  /**
   * List the vaults of the account, the most recent first.
   *
   * @returns What the server lists, with whether each one can be joined.
   */
  listVaults(): Promise<RemoteVault[]> {
    return explained(() => this.list());
  }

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
    options: WorkOptions = {},
  ): Promise<string> {
    return explained(async () => {
      const service = await this.serviceOf(uri);
      const { check, ...vault } = await service.unlock(secret, options);
      if (!isAccepted(check)) {
        throw new KeyringError(
          check.kind === "unreachable" ? "absent" : check.kind,
        );
      }
      const { keyring, info } = check;
      this.choose({
        uri,
        name: info.name,
        vault,
        source: { kind: "existing", keyring: { keyring, info } },
      });
      return info.name;
    });
  }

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
  ): void {
    this.choose({
      uri: unfinished ?? null,
      name,
      vault: null,
      source: { kind: "new", secrets },
    });
  }

  /**
   * Compute what the first synchronization would do.
   *
   * @param onProgress The listener for the progress.
   * @returns The number of files on each side.
   *
   * @throws {DOMException} An `AbortError`, when the setup is cancelled.
   */
  preview(onProgress: (progress: Progress) => void): Promise<Preview> {
    return explained(async () => {
      const choice = this.chosen();
      const { uri, source } = choice;
      const check = (): void => {
        if (this.choice !== choice) {
          throw new DOMException("The setup was cancelled.", "AbortError");
        }
      };
      try {
        const vault = await this.keysOf(choice);
        const local = await this.open(choice);
        if (this.choice !== choice) {
          // Whoever cancelled did not see this state, and could not close it.
          this.stale.push(local);
          await this.release();
        }
        check();
        const engine = this.host.engine(uri ?? "", local, vault, (progress) => {
          // Progress is told between two files.
          check();
          onProgress(progress);
        });
        const preview = await engine.preview(source.kind === "existing");
        check();
        return preview;
      } catch (error) {
        // Cancelling closes the local state, which is no failure to explain.
        check();
        throw error;
      }
    });
  }

  /**
   * Create or join the chosen vault, and start to synchronize.
   *
   * @param deviceName The name of this device.
   * @param options The progress of the key derivation.
   */
  start(deviceName: string, options: WorkOptions = {}): Promise<void> {
    return explained(async () => {
      const { memory, platform } = this.host;
      const choice = this.chosen();
      const session = await this.host.session();
      if (choice.uri !== null && !isOwnedBy(choice.uri, session.did)) {
        throw new UserError(
          "This vault belongs to another account than the one signed in. Choose the vault again.",
        );
      }
      const vault = await this.keysOf(choice);
      const { id } = memory.identity();
      memory.set("device", {
        id,
        name: deviceName.trim() || platform.deviceName,
      });
      const uri = (choice.uri ??= await this.createSpace(session));
      const verified =
        choice.source.kind === "existing"
          ? choice.source.keyring
          : await this.createKeyring(uri, choice, vault.masterKey, options);
      const { masterKey, keys } = vault;
      this.host.saveKey(masterKey, keys.keyId);

      const local = await this.open(choice);
      await local.state.save([setMeta("keyring", verified.keyring)]);
      const link: Link = {
        did: session.did,
        handle: memory.get("account")?.handle ?? null,
        uri,
        keyId: hex(keys.keyId),
        name: verified.info.name,
        store: local.name,
      };
      this.choice = null;
      this.local = null;
      await this.host.link(link, local, vault);
      memory.set("draft", null);
    });
  }

  /**
   * Forget the choices, without any trace on the server.
   *
   * What was read of an existing vault stays on this device, for another try.
   */
  async cancel(): Promise<void> {
    this.choose(null);
    await this.release();
  }

  /**
   * Forget the choices, and what was read of a vault too.
   *
   * @returns Whether nothing is left on this device.
   */
  async forget(): Promise<boolean> {
    await this.cancel();
    const { memory } = this.host;
    const draft = memory.get("draft");
    memory.set("draft", null);
    return draft === null || memory.deleteStore(draft.store);
  }

  // --- Internals -------------------------------------------------------------

  /**
   * Replace the choice of the user.
   *
   * @param choice The new choice, or `null` for none.
   */
  private choose(choice: Choice | null): void {
    if (this.local) {
      this.stale.push(this.local);
      this.local = null;
    }
    this.choice = choice;
  }

  /**
   * Get the choice of the user.
   *
   * @returns The vault to preview or to start.
   *
   * @throws {UserError} When nothing was chosen.
   */
  private chosen(): Choice {
    if (!this.choice) {
      throw new UserError("Choose a vault first.");
    }
    return this.choice;
  }

  /**
   * Derive what opens the chosen vault, created once for a new one.
   *
   * @param choice The choice of the user.
   * @returns The same keys at each call.
   */
  private async keysOf(choice: Choice): Promise<UnlockedVault> {
    if (!choice.vault) {
      const masterKey = newMasterKey();
      const keys = await openVaultKeys(masterKey);
      choice.vault ??= { masterKey, keys };
    }
    return choice.vault;
  }

  /**
   * Open the key record of a vault.
   *
   * @param uri The address of the vault.
   * @returns The operations on it.
   */
  private async serviceOf(uri: string): Promise<KeyringService> {
    const session = await this.host.session();
    return new KeyringService({
      store: session.openVault(uri),
      handle: this.host.memory.get("account")?.handle ?? "",
      now: this.host.platform.now,
    });
  }

  /**
   * Look at each vault of the account.
   *
   * @returns The vaults, the most recent first.
   */
  private async list(): Promise<RemoteVault[]> {
    const uris = await (await this.host.session()).listVaults();
    const vaults: RemoteVault[] = [];
    for (let at = 0; at < uris.length; at += PARALLEL_VAULTS) {
      vaults.push(
        ...(await Promise.all(
          uris.slice(at, at + PARALLEL_VAULTS).map(async (uri) => ({
            uri,
            createdAt: creationOf(uri),
            state: await (await this.serviceOf(uri)).inspect(),
          })),
        )),
      );
    }
    return vaults.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  }

  /**
   * Get an empty Space for a new vault.
   *
   * An attempt that stopped in the middle, or whose answer was lost, left an
   * empty Space behind: it is used again.
   *
   * @param session The current session.
   * @returns The address of the Space.
   */
  private async createSpace(session: Session): Promise<string> {
    const { platform } = this.host;
    const unfinished = (await this.list()).find(
      ({ state }) => state === "unfinished",
    );
    return (
      unfinished?.uri ??
      session.createVault(commitKey(platform.now(), platform.random(8)))
    );
  }

  /**
   * Create the key record of a new vault.
   *
   * @param uri The address of its Space.
   * @param choice The name and the secrets.
   * @param masterKey The key that the secrets open.
   * @param options The progress of the check of the passphrase.
   * @returns The key record to remember.
   */
  private async createKeyring(
    uri: string,
    choice: Choice,
    masterKey: Uint8Array,
    options: WorkOptions,
  ): Promise<VerifiedKeyring> {
    const { source, name } = choice;
    const secrets = source.kind === "new" ? source.secrets : {};
    const service = await this.serviceOf(uri);
    const { keyring, info } = await service.create({
      name,
      passphrase: secrets.passphrase ?? null,
      recoveryKey: secrets.recoveryKey ?? null,
      masterKey,
      saveKey: async (key, keyId) => {
        this.host.saveKey(key, keyId);
      },
      dropKey: this.host.dropKey,
      onProgress: options.onProgress,
    });
    return { keyring, info };
  }

  /**
   * Open the local state of the chosen vault.
   *
   * @param choice The choice of the user.
   * @returns The state, with what an earlier attempt already read.
   */
  private async open(choice: Choice): Promise<OpenState> {
    await this.release();
    if (this.local) {
      return this.local;
    }
    const { memory, platform } = this.host;
    const { uri } = choice;
    const draft = memory.get("draft");
    const isSame = draft !== null && uri !== null && draft.uri === uri;
    if (draft && !isSame) {
      await memory.deleteStore(draft.store);
    }
    const name = isSame ? draft.store : memory.newName("state");
    // Without this trace, a state left by a crash could never be deleted.
    memory.set("draft", { uri, store: name });
    const store = await platform.openStore(name);
    const local = { name, store, state: await SyncState.load(store) };
    // Another choice must not work with the state of this one.
    if (this.choice === choice) {
      this.local = local;
    }
    return local;
  }

  /**
   * Close the local states of the previous choices.
   */
  private async release(): Promise<void> {
    const { memory } = this.host;
    for (const { name, store } of this.stale.splice(0)) {
      store.close();
      const draft = memory.get("draft");
      if (draft?.store === name && draft.uri !== null) {
        continue;
      }
      if (draft?.store === name) {
        memory.set("draft", null);
      }
      // Nobody can use this state again.
      await memory.deleteStore(name);
    }
  }
}
