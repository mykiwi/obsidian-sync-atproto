import { sha256 } from "@noble/hashes/sha2.js";
import type {
  ConflictAction,
  CycleOutcome,
  CycleReport,
  DiskEvent,
  DiskResult,
  HeldDeletion,
  OpenConflict,
  Problem,
  Progress,
  Settings,
  VersionInfo,
} from "../contracts.js";
import { base64, hex, unbase64, unhex, utf8 } from "../crypto/bytes.js";
import { openVaultKeys } from "../crypto/keys.js";
import {
  type PassphraseProblem,
  passphraseProblem,
} from "../crypto/passphrase.js";
import { restoredPath } from "../format/paths.js";
import { takeOther } from "../history/answer.js";
import type { Journal } from "../history/journal.js";
import { NeedsContent } from "../history/merge.js";
import { measureStorage, type StorageReport } from "../history/storage.js";
import {
  type CommitInfo,
  deletedFiles,
  fileAt,
  fileHistory,
  openConflicts,
  vaultHistory,
} from "../history/view.js";
import {
  isAccepted,
  type KeyringAnomaly,
  KeyringService,
  listSlots,
  newRecoveryKey,
  type UnlockedVault,
  type VerifiedKeyring,
} from "../keyring/service.js";
import { RemoteError } from "../remote/errors.js";
import { StoreError } from "../errors.js";
import { Cadence } from "../sync/cadence.js";
import { type NewRequest, SyncEngine } from "../sync/engine.js";
import { PART_SIZE, WHOLE_LIMIT } from "../sync/pieces.js";
import { setMeta, SyncState } from "../sync/state.js";
import { stop } from "../sync/stop.js";
import {
  type Activity,
  type AppModel,
  type KeyInfo,
  type OtherVersion,
  type Outcome,
  type Status,
  UserError,
  type WorkOptions,
} from "./model.js";
import { Access } from "./access.js";
import { DeviceMemory, type Link } from "./device.js";
import { explained, isOutOfSpace } from "./errors.js";
import { type Goal, goalOf, goalOfDeletion, outcomeOfOrder } from "./orders.js";
import type { Platform } from "./platform.js";
import { Queue } from "./queue.js";
import { lazyRemote } from "./remote.js";
import { readSettings, storedFields } from "./settings.js";
import { type OpenState, Setup } from "./setup.js";

/**
 * The number of names tried for a copy.
 */
const COPY_NAMES = 100;

/**
 * The report of a cycle that was interrupted before its first step.
 */
const NOTHING_DONE: CycleReport = {
  outcome: { kind: "done" },
  again: false,
  sent: 0,
  applied: 0,
  conflicts: [],
  keyringMoved: false,
};

/**
 * Get the name under which the key of a vault is kept.
 *
 * @param keyId The identifier of the master key, in hex.
 * @returns The name of the secret.
 */
function secretId(keyId: string): string {
  return `atproto-mk-${keyId}`;
}

/**
 * The plugin, without Obsidian nor any screen.
 *
 * It keeps the session, the key, the local state and the engine of one vault
 * together, whatever comes and goes: network, sign-in, lock, database.
 */
export class App implements AppModel {
  /**
   * The setup of a vault.
   */
  readonly setup: Setup;

  /**
   * What this device remembers.
   */
  private readonly memory: DeviceMemory;

  /**
   * The settings, shared with the engine.
   */
  private readonly options: Settings;

  /**
   * The settings as they are stored, with the fields of a newer version.
   */
  private stored: Record<string, unknown>;

  /**
   * The identity of this device, shared with the engine.
   */
  private readonly device: { id: string; name: string };

  /**
   * The functions to call when something to show changes.
   */
  private readonly listeners = new Set<() => void>();

  /**
   * The account and its session.
   */
  private readonly access: Access;

  /**
   * How far the plugin is between its start and its end.
   */
  private life: "new" | "starting" | "started" | "over" = "new";

  /**
   * The actions that change the state of the vault on this device.
   */
  private readonly actions = new Queue();

  /**
   * The works that need the engine for themselves.
   */
  private readonly turns = new Queue();

  /**
   * The local state of the linked vault.
   */
  private local: OpenState | null = null;

  /**
   * The local state that is being opened.
   */
  private opening: Promise<OpenState> | null = null;

  /**
   * The keys of the linked vault, `null` while this device is locked.
   */
  private vault: UnlockedVault | null = null;

  /**
   * The engine of the linked vault, while its keys are known.
   */
  private engine: SyncEngine | null = null;

  /**
   * The number of times that the cycles had to end.
   */
  private interruptions = 0;

  /**
   * The local state that the engine works with.
   */
  private engineState: SyncState | null = null;

  /**
   * The moments at which the engine runs.
   */
  private cadence: Cadence | null = null;

  /**
   * How the last cycle ended.
   */
  private outcome: CycleOutcome | null = null;

  /**
   * Indicates if the last cycle left work that a later one goes on with, even
   * when it has to wait first.
   */
  private isUnfinished = false;

  /**
   * Indicates if the server refused the session of this device.
   */
  private isSessionOver = false;

  /**
   * The failure that nobody expected, until a cycle works again.
   */
  private failure: string | null = null;

  /**
   * What is wrong with the key record of the server.
   */
  private anomaly: KeyringAnomaly | null = null;

  /**
   * Indicates if the key record has to be looked at.
   */
  private isKeyringDue = true;

  /**
   * The progress of the running cycle.
   */
  private progress: Progress | null = null;

  /**
   * Indicates if the last cycle left something to the next one, which starts at
   * once.
   */
  private hasMore = false;

  /**
   * When the vault and the server last agreed.
   */
  private syncedAt: number | null = null;

  /**
   * The open conflicts, computed again when the journal changes.
   */
  private conflictList: OpenConflict[] | null = null;

  /**
   * The last measure of the storage, with the journal that it describes and
   * the numbers of commits and of lost packs at that time.
   */
  private measured: {
    journal: Journal;
    version: string;
    report: StorageReport;
  } | null = null;

  /**
   * The end of the recording of the last disk event.
   */
  private noted: Promise<void> = Promise.resolve();

  /**
   * Create a new app instance.
   *
   * @param platform What runs the plugin.
   * @param settings The stored settings, whatever they hold.
   */
  constructor(
    private readonly platform: Platform,
    settings: unknown,
  ) {
    this.memory = new DeviceMemory(platform);
    this.access = new Access(platform, this.memory);
    this.options = readSettings(settings, platform.mobile);
    this.stored = storedFields(settings);
    this.device = { ...this.memory.identity() };
    this.setup = new Setup({
      platform,
      memory: this.memory,
      session: () => this.access.connect(),
      engine: (uri, local, vault, onProgress) =>
        this.build(uri, local, vault, onProgress),
      saveKey: (masterKey, keyId) => {
        this.saveKey(masterKey, keyId);
      },
      dropKey: (keyId) => {
        this.eraseKey(hex(keyId));
      },
      link: (link, local, vault) =>
        this.actions.run(async () => {
          this.memory.set("link", link);
          this.memory.set("locked", null);
          this.device.name = this.memory.identity().name;
          if (this.life === "over") {
            local.store.close();
            return;
          }
          this.local = local;
          this.run(vault, true);
        }),
    });
  }

  // --- Life cycle ------------------------------------------------------------

  /**
   * Start to synchronize the linked vault, if there is one.
   */
  async start(): Promise<void> {
    if (this.life !== "new") {
      return;
    }
    this.life = "starting";
    await this.actions.run(() => this.open());
    if (this.life === "starting") {
      this.life = "started";
    }
    this.emit();
  }

  /**
   * Stop everything, because the plugin unloads.
   */
  async stop(): Promise<void> {
    this.life = "over";
    this.listeners.clear();
    // An action may still run for a while: no cycle starts meanwhile.
    void this.cadence?.close();
    await this.actions.run(async () => {
      await this.halt();
      await this.setup.cancel();
      await this.close();
    });
  }

  /**
   * Look at the server, and for what was not available before: the key, or the
   * local state.
   *
   * While an action runs, only what already works looks at the server: the
   * action decides what comes next.
   */
  async wake(): Promise<void> {
    if (this.life === "new" || this.life === "over") {
      return;
    }
    if (this.actions.isBusy) {
      this.cadence?.resume();
      return;
    }
    await this.actions.run(() => this.open());
  }

  /**
   * Record a rename or a deletion that the user made.
   *
   * @param event What happened.
   * @returns The end of the recording.
   */
  note(event: DiskEvent): Promise<void> {
    this.noted = this.noted.then(async () => {
      if (!this.local) {
        return;
      }
      try {
        await this.onState((state) => state.note(event));
      } catch (error) {
        this.fail(error);
      }
    });
    this.cadence?.changed(false);
    return this.noted;
  }

  /**
   * Handle a modification in the vault.
   *
   * @param active Whether it is the note being written.
   */
  changed(active: boolean): void {
    this.cadence?.changed(active);
  }

  /**
   * Send what remains: the user leaves the note or the application.
   */
  flush(): void {
    this.cadence?.flush();
  }

  // --- State -----------------------------------------------------------------

  /**
   * Get the current state.
   *
   * @returns The state of the plugin.
   */
  status(): Status {
    const state = this.vault ? this.local?.state : undefined;
    return {
      activity: this.activity(),
      deletions: state?.get("held")?.length ?? 0,
      conflicts: this.conflicts().length,
      problems: state?.problems.size ?? 0,
      requests: state?.requests.size ?? 0,
      signInNeeded: this.memory.get("link") !== null && this.isSignedOut(),
    };
  }

  /**
   * Call a function each time something to show changes.
   *
   * @param listener The function to call.
   * @returns The function that stops it.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // --- Account ---------------------------------------------------------------

  /**
   * Get the account that is signed in.
   *
   * @returns The handle or DID, or `null` when nobody is.
   */
  account(): string | null {
    const { account } = this.access;
    return account ? (account.handle ?? account.did) : null;
  }

  /**
   * Get the account that the linked vault belongs to, even when nobody is
   * signed in.
   *
   * @returns The handle or DID, or `null` without a linked vault.
   */
  linkedAccount(): string | null {
    const link = this.memory.get("link");
    return link ? (link.handle ?? link.did) : null;
  }

  /**
   * Get the name of the linked vault.
   *
   * @returns The name, or `null` when no vault is linked.
   */
  vaultName(): string | null {
    return this.memory.get("link")?.name ?? null;
  }

  /**
   * Prepare a sign-in.
   *
   * @param account The handle, the DID or the server address, ignored when a
   *   vault is already linked to an account.
   * @returns The address of the page that the user has to open.
   */
  signIn(account: string): Promise<string> {
    return explained(() => this.access.begin(account));
  }

  /**
   * Finish a sign-in with what the last page hands over.
   *
   * @param answer The pasted link, or the parameters of the link that the
   *   system opened.
   */
  finishSignIn(answer: string | Record<string, string>): Promise<void> {
    return explained(async () => {
      await this.access.finish(answer);
      this.isSessionOver = false;
      if (this.outcome?.kind === "session") {
        this.outcome = null;
      }
      this.emit();
      // A long first synchronization must not hold the sign-in screen.
      void this.syncNow();
    });
  }

  /**
   * End the session on this device. The key and the notes stay.
   *
   * Without a linked vault, what an unfinished setup read goes too: no other
   * action could remove it.
   */
  signOut(): Promise<void> {
    return this.act(async () => {
      this.cadence?.halt();
      this.interrupt();
      try {
        await this.turns.run(() => this.access.end());
      } finally {
        this.failure = null;
        this.progress = null;
        this.conflictList = null;
        if (!this.memory.get("link")) {
          await this.setup.forget();
        }
        this.emit();
      }
    });
  }

  // --- Keys ------------------------------------------------------------------

  /**
   * Generate a recovery key, without recording it.
   *
   * @returns The key, in groups of four characters.
   */
  generateRecoveryKey(): string {
    return newRecoveryKey();
  }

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
  ): PassphraseProblem | null {
    const handle = this.access.account?.handle ?? "";
    return passphraseProblem(passphrase, { handle, vaultName });
  }

  /**
   * List the secrets that open the vault.
   *
   * @returns The secrets, or an empty list while the vault is locked.
   */
  keys(): Promise<KeyInfo[]> {
    return explained(async () => {
      const known = this.local?.state.get("keyring");
      if (!this.vault || !known) {
        return [];
      }
      const kinds = {
        passphrase: "passphrase",
        "generated-key": "recovery-key",
        unsupported: "unknown",
      } as const;
      const slots = await listSlots(this.vault.keys, known);
      return slots.map(({ kind, label, createdAt }) => ({
        kind: kinds[kind],
        label,
        createdAt,
      }));
    });
  }

  /**
   * Unlock the vault on this device.
   *
   * Without network, the last key record that this device accepted is enough.
   *
   * @param secret The passphrase or the recovery key.
   * @param options The progress and the cancellation.
   */
  unlock(secret: string, options: WorkOptions = {}): Promise<void> {
    return this.act(async () => {
      if (this.vault) {
        return;
      }
      const link = this.linked();
      const { state } = await this.openLocal();
      const { masterKey, keys, check } = await this.service().unlock(secret, {
        ...options,
        keyId: unhex(link.keyId),
        known: state.get("keyring") ?? null,
      });
      options.onFinal?.();
      this.anomaly =
        isAccepted(check) || check.kind === "unreachable" ? null : check.kind;
      if (isAccepted(check)) {
        await this.remember(check);
      }
      this.saveKey(masterKey, keys.keyId);
      this.memory.set("locked", null);
      this.run({ masterKey, keys }, true);
    });
  }

  /**
   * Remove the key from this device.
   *
   * @param secret A secret that proves that the vault can be opened again, or
   *   `null` to lock without this proof.
   * @param options The progress and the cancellation.
   */
  lock(secret: string | null, options: WorkOptions = {}): Promise<void> {
    return this.act(async () => {
      const link = this.linked();
      if (secret !== null) {
        const { vault, known } = this.unlocked();
        await this.remember(
          await this.service().verifySecret(vault.keys, known, secret, options),
        );
      }
      options.onFinal?.();
      // The flag comes first: a crash must not bring the key back.
      this.memory.set("locked", true);
      const isErased = this.eraseKey(link.keyId);
      await this.halt();
      this.emit();
      if (!isErased) {
        throw new UserError(
          "This device is locked, but its key could not be erased from the secret storage. Unlock it, then lock it again.",
        );
      }
    });
  }

  /**
   * Replace the passphrase.
   *
   * @param passphrase The new passphrase.
   * @param options The progress of the check of the new slot, and the
   *   cancellation, possible until the server changes.
   */
  changePassphrase(
    passphrase: string,
    options: WorkOptions = {},
  ): Promise<void> {
    return this.act(async () => {
      const { vault, known } = this.unlocked();
      await this.remember(
        await this.service().changePassphrase(
          vault,
          known,
          passphrase,
          options.onProgress,
          () => {
            if (options.signal?.aborted) {
              throw new DOMException("The change was cancelled.", "AbortError");
            }
            options.onFinal?.();
          },
        ),
      );
    });
  }

  /**
   * Replace the recovery key.
   *
   * @param recoveryKey The generated key, once the user wrote it down.
   */
  changeRecoveryKey(recoveryKey: string): Promise<void> {
    return this.act(async () => {
      const { vault, known } = this.unlocked();
      await this.remember(
        await this.service().changeRecoveryKey(vault, known, recoveryKey),
      );
    });
  }

  /**
   * Write the key record of the vault again from the copy of this device.
   */
  repairKeyring(): Promise<void> {
    return this.act(async () => {
      const { vault, known } = this.unlocked();
      if (!known) {
        throw new UserError("This device has no copy of the key record.");
      }
      const repaired = await this.service().repair(vault.keys, known);
      this.anomaly = null;
      await this.remember(repaired);
    });
  }

  // --- Synchronization -------------------------------------------------------

  /**
   * Synchronize now.
   */
  async syncNow(): Promise<void> {
    if (!this.cadence) {
      await this.wake();
    }
    await this.cadence?.syncNow();
  }

  /**
   * Forget the local state, and compare the disk with the server again.
   */
  resync(): Promise<void> {
    return this.act(async () => {
      const { vault } = this.unlocked();
      const old = await this.openLocal();
      const wasLost =
        old.state.get("keepLocal") === true ||
        (this.outcome?.kind === "stopped" &&
          this.outcome.reason === "history-lost");
      const name = this.memory.newName("state");
      const local = await this.openState(name);
      await this.halt();
      try {
        await local.state.save([
          setMeta("keyring", old.state.get("keyring")),
          setMeta("lastTime", old.state.get("lastTime")),
          setMeta("packTarget", old.state.get("packTarget")),
          // The server lost commits: what is on this disk wins.
          setMeta("keepLocal", wasLost || undefined),
        ]);
        // A sign-in or a cycle may have changed the link meanwhile.
        this.memory.set("link", { ...this.linked(), store: name });
        this.local = local;
      } finally {
        const unused = this.local === local ? old : local;
        this.run(vault, true);
        await this.noted;
        unused.store.close();
        await this.memory.deleteStore(unused.name);
      }
    });
  }

  /**
   * Count the local files whose last content is not on the server.
   *
   * @returns The number of files, or `null` without the key or the local state,
   *   as nothing can be compared.
   */
  unsent(): Promise<number | null> {
    return explained(async () => {
      await this.syncNow();
      return this.turns.run(async () => {
        const { vault } = this;
        return vault && this.local
          ? this.onState(() => this.openEngine(vault).unsent())
          : null;
      });
    });
  }

  /**
   * Remove everything the plugin keeps on this device, except the notes.
   *
   * @throws {UserError} When a part resisted. The rest is removed all the same,
   *   and the key comes first.
   */
  disconnect(): Promise<void> {
    return this.act(async () => {
      const { memory } = this;
      const link = memory.get("link");
      const sessions = memory.sessions();
      const keys = new Set(memory.get("keys") ?? []);
      if (link) {
        memory.set("locked", true);
        keys.add(link.keyId);
      }
      const resisting = [...keys].filter((keyId) => !this.eraseKey(keyId));
      await this.halt();
      await this.close();
      let isSignedOut = true;
      try {
        await this.access.end();
      } catch {
        isSignedOut = false;
      }
      let isForgotten = await this.setup.forget();
      const isCleared = await this.clearPartials();
      memory.clear();
      if (link && !(await memory.deleteStore(link.store))) {
        isForgotten = false;
      }
      // The next disconnection tries again to remove what resisted.
      if (resisting.length > 0) {
        memory.set("keys", resisting);
      }
      if (!isSignedOut) {
        memory.set("sessions", sessions);
      }
      Object.assign(this.device, memory.identity());
      this.anomaly = null;
      this.isSessionOver = false;
      this.emit();
      const left = [
        ...(resisting.length > 0 ? ["the key"] : []),
        ...(isSignedOut ? [] : ["the session"]),
        ...(isForgotten ? [] : ["the sync state"]),
        ...(isCleared ? [] : ["the files being received"]),
      ];
      if (left.length > 0) {
        throw new UserError(
          `This device is disconnected, but a part of its data could not be removed: ${left.join(", ")}.`,
        );
      }
    });
  }

  /**
   * Measure what each file and each version takes on the server.
   *
   * @returns The measure, or `null` while the vault is locked.
   */
  storage(): StorageReport | null {
    const state = this.readable();
    if (!state) {
      return null;
    }
    const { journal, packs } = state;
    const gone = new Set<string>();
    for (const [packId, { cid, available }] of packs) {
      // Without this identifier, the server does not even list the pack.
      if (cid === null && !available) {
        gone.add(packId);
      }
    }
    const version = `${journal.commits.size} ${gone.size}`;
    if (
      this.measured?.journal !== journal ||
      this.measured.version !== version
    ) {
      const report = measureStorage(journal, (packId) => gone.has(packId));
      this.measured = { journal, version, report };
    }
    return this.measured.report;
  }

  /**
   * Describe the plugin for a bug report, without any personal data.
   *
   * @returns The text to copy.
   */
  debugInfo(): string {
    const state = this.local?.state;
    const codes = new Map<string, number>();
    for (const { code } of state?.problems.values() ?? []) {
      codes.set(code, (codes.get(code) ?? 0) + 1);
    }
    let versions = 0;
    for (const { body } of state?.journal.commits.values() ?? []) {
      versions += body.changes.length;
    }
    const { outcome } = this;
    // The server chooses this text: only what looks like a code is shown.
    const detail = outcome && "detail" in outcome ? outcome.detail : "";
    const lines = [
      `Plugin: ${this.platform.version}`,
      `System: ${this.platform.system}`,
      `Device: ${this.device.id.slice(0, 6)}`,
      `Vault: ${this.memory.get("link")?.keyId.slice(0, 6) ?? "none"}`,
      `State: ${this.activity().kind}`,
      `Last cycle: ${outcome?.kind ?? "none"}${
        /^[A-Za-z-]{1,40}$/.test(detail) ? ` (${detail})` : ""
      }`,
      `Key record: ${this.anomaly ?? "ok"}`,
      `Commits: ${state?.journal.commits.size ?? 0}`,
      `Versions: ${versions}`,
      `Tracked files: ${state?.index.size ?? 0}`,
      `Unreadable commits: ${state?.aside.size ?? 0}`,
      `Unfinished writes: ${state?.intents.size ?? 0}`,
      `Requests: ${state?.requests.size ?? 0}`,
      `Batch in flight: ${state?.get("pending") ? "yes" : "no"}`,
      `Largest pack: ${state?.get("packTarget") ?? "default"}`,
      ...[...codes].sort().map(([code, count]) => `Problem ${code}: ${count}`),
    ];
    return lines.join("\n");
  }

  // --- Settings --------------------------------------------------------------

  /**
   * Get the settings.
   *
   * @returns A copy of the settings.
   */
  settings(): Settings {
    return { ...this.options, exclusions: [...this.options.exclusions] };
  }

  /**
   * Change some settings.
   *
   * @param patch The settings that change. A value that makes no sense changes
   *   nothing.
   */
  async updateSettings(patch: Partial<Settings>): Promise<void> {
    const { mobile } = this.platform;
    this.follow(
      readSettings({ ...this.options, ...patch }, mobile, this.settings()),
    );
    this.stored = { ...this.stored, ...this.settings() };
    await this.platform.saveSettings(this.stored);
  }

  /**
   * Follow settings that changed outside of the plugin.
   *
   * @param settings The stored settings, whatever they hold.
   */
  adoptSettings(settings: unknown): void {
    this.stored = storedFields(settings);
    this.follow(readSettings(settings, this.platform.mobile));
  }

  /**
   * Get the name of this device.
   *
   * @returns The name that its commits carry.
   */
  deviceName(): string {
    return this.device.name;
  }

  /**
   * Change the name of this device.
   *
   * @param name The new name, ignored when it is empty.
   */
  async renameDevice(name: string): Promise<void> {
    this.device.name = name.trim() || this.device.name;
    this.memory.set("device", { ...this.device });
    this.emit();
  }

  // --- History ---------------------------------------------------------------

  /**
   * Get the versions of the file at a path, the most recent first.
   *
   * @param path The path in the vault.
   * @returns The versions, or an empty list for a file never synchronized.
   */
  fileHistory(path: string): VersionInfo[] {
    const state = this.readable();
    if (!state) {
      return [];
    }
    // The disk may have a name that the journal does not know yet.
    const tracked = [...state.index.values()].find(
      ({ localPath }) => localPath === path,
    );
    const file = tracked?.file ?? fileAt(state.journal, path.normalize("NFC"));
    return file === null ? [] : fileHistory(state.journal, file);
  }

  /**
   * Get the commits of the vault, the most recent first.
   *
   * @param limit The largest number of commits.
   * @param before The last commit of the previous page.
   * @returns The commits.
   */
  vaultHistory(limit: number, before?: string): CommitInfo[] {
    const state = this.readable();
    return state ? vaultHistory(state.journal, limit, before) : [];
  }

  /**
   * Get the deleted files, the last deleted first.
   *
   * @returns The last living version of each one.
   */
  deletedFiles(): VersionInfo[] {
    const state = this.readable();
    return state ? deletedFiles(state.journal) : [];
  }

  /**
   * Get the open conflicts.
   *
   * @returns The conflicts, by path.
   */
  conflicts(): OpenConflict[] {
    const state = this.readable();
    if (!state) {
      return [];
    }
    this.conflictList ??= openConflicts(state.journal);
    const answers = new Map(
      [...state.requests.values()].flatMap((request) =>
        request.kind === "resolve" ? [[request.copy, request.action]] : [],
      ),
    );
    return this.conflictList.map((conflict) => ({
      ...conflict,
      answer: answers.get(conflict.copy) ?? null,
    }));
  }

  /**
   * Read what the file of a conflict becomes if the user takes the other
   * version.
   *
   * @param conflict The conflict to settle.
   * @returns The content, or `null` when the copy cannot be read.
   *
   * @throws {UserError} When the copy cannot be read now.
   */
  async otherVersion(conflict: OpenConflict): Promise<OtherVersion | null> {
    const { commit, copy, copyPath, original, originalPath } = conflict;
    const version = this.version(copy, commit);
    const bytes =
      (await this.readDisk(copyPath)) ??
      (version && (await this.read(version)));
    const current =
      originalPath === null ? null : await this.readDisk(originalPath);
    const graph = this.readable()?.journal.graph(original);
    if (!bytes || !current || !graph) {
      return bytes && { bytes, isExact: true };
    }
    const hashOf = (content: Uint8Array): string => hex(sha256(content));
    const [now, other] = [hashOf(current), hashOf(bytes)];
    const contents = new Map<string, Uint8Array | null>([
      [now, current],
      [other, bytes],
    ]);
    for (;;) {
      try {
        const { hash, text } = takeOther(
          graph,
          copy,
          originalPath!,
          now,
          other,
          contents,
        );
        return {
          bytes: text === undefined ? contents.get(hash)! : utf8(text),
          isExact: true,
        };
      } catch (error) {
        if (!(error instanceof NeedsContent)) {
          throw error;
        }
        try {
          const { vault } = this.unlocked();
          for (const hash of error.hashes) {
            contents.set(hash, await this.openEngine(vault).content(hash));
          }
        } catch {
          // Without the network, the whole copy is still worth a look.
          return { bytes, isExact: false };
        }
      }
    }
  }

  /**
   * Get a version of a file.
   *
   * @param file The file identifier.
   * @param commit Which of its versions to get.
   * @returns The version, or `null` when it is unknown.
   */
  version(file: string, commit: string): VersionInfo | null {
    const journal = this.readable()?.journal;
    // Two devices may have written the same version: only one is shown.
    const id = journal?.graph(file)?.node(commit)?.id;
    return journal && id !== undefined
      ? (fileHistory(journal, file).find((item) => item.commit === id) ?? null)
      : null;
  }

  /**
   * Read the content of a version.
   *
   * @param version The version to read.
   * @returns The bytes, or `null` when the server lost them.
   */
  read(version: VersionInfo): Promise<Uint8Array | null> {
    return explained(async () => {
      const { vault } = this.unlocked();
      return version.hash === null
        ? null
        : this.openEngine(vault).content(version.hash);
    });
  }

  /**
   * Read the content that a file has on this disk.
   *
   * @param path The path in the vault.
   * @returns The bytes, or `null` when there is no such file.
   */
  readDisk(path: string): Promise<Uint8Array | null> {
    return this.platform.vault.read(path);
  }

  /**
   * Get the size that a file has on this disk.
   *
   * @param path The path in the vault.
   * @returns The size in bytes, or `null` when there is no such file.
   */
  async sizeOnDisk(path: string): Promise<number | null> {
    return (await this.platform.vault.stat(path))?.size ?? null;
  }

  /**
   * Bring back versions, and synchronize.
   *
   * @param versions The versions to bring back.
   * @returns Whether every version is back.
   */
  restore(versions: VersionInfo[]): Promise<Outcome> {
    return this.ask(
      versions.map(({ file, commit }) => ({ kind: "restore", file, commit })),
    );
  }

  /**
   * Write a version next to its file.
   *
   * @param version The version to copy.
   * @returns The path of the copy.
   */
  saveCopy(version: VersionInfo): Promise<string> {
    return explained(async () => {
      const { hash, size, at } = version;
      const { interruptions } = this;
      const isLarge = hash !== null && size > WHOLE_LIMIT;
      const bytes = isLarge ? null : await this.read(version);
      const { vault } = this.platform;
      const write = async (path: string): Promise<DiskResult | null> => {
        if (!isLarge) {
          return bytes && vault.write(path, bytes, null, at);
        }
        const { vault: keys } = this.unlocked();
        // A cycle works on the same partial files.
        return this.turns.run(() =>
          this.onState(async () =>
            // The vault may have been locked meanwhile.
            this.interruptions === interruptions
              ? this.openEngine(keys).saveAs(hash, path, at)
              : { done: false, reason: "failed" },
          ),
        );
      };
      for (let second = 0; second < COPY_NAMES; second++) {
        const path = restoredPath(version.path, at + second * 60_000);
        if (!(await vault.exists(path))) {
          const result = await write(path);
          if (!result) {
            throw new UserError("The server lost the content of this version.");
          }
          if (result.done) {
            this.changed(false);
            return path;
          }
          throw new UserError("The copy cannot be written.");
        }
      }
      throw new UserError("Too many copies of this version exist already.");
    });
  }

  // --- Decisions -------------------------------------------------------------

  /**
   * Settle conflicts, and synchronize.
   *
   * @param copies The file identifiers of the copies.
   * @param action What to keep. It replaces an earlier answer.
   * @returns Whether every conflict is settled.
   */
  resolve(copies: string[], action: ConflictAction): Promise<Outcome> {
    return this.ask(
      this.conflicts()
        .filter(({ copy }) => copies.includes(copy))
        .map(({ copy, commit }) => ({
          kind: "resolve",
          copy,
          action,
          seen: commit,
        })),
    );
  }

  /**
   * Get the deletions that wait for a decision.
   *
   * @returns The deletions, by path.
   */
  heldDeletions(): HeldDeletion[] {
    return [...(this.readable()?.get("held") ?? [])].sort((a, b) =>
      a.path < b.path ? -1 : 1,
    );
  }

  /**
   * Answer the question about these deletions, and synchronize.
   *
   * @param answer Whether to delete the files, or to bring them back.
   * @returns Whether it is carried out.
   */
  decideDeletions(answer: "delete" | "restore"): Promise<Outcome> {
    return this.command(
      (engine) => engine.decide(answer),
      (state) =>
        this.heldDeletions().map((deletion) =>
          goalOfDeletion(deletion, answer, state),
        ),
    );
  }

  /**
   * Get the problems of the last cycle.
   *
   * @returns The problems, by path.
   */
  problems(): Problem[] {
    return [...(this.readable()?.problems.values() ?? [])].sort((a, b) =>
      (a.path ?? a.subject) < (b.path ?? b.subject) ? -1 : 1,
    );
  }

  /**
   * Try a file again.
   *
   * @param subject The subject of its problem.
   * @returns Whether a cycle tried it.
   */
  retry(subject: string): Promise<Outcome> {
    return this.command(
      (engine) => engine.retry(subject),
      () => [],
    );
  }

  /**
   * Go on with a file whose history is incomplete.
   *
   * @param file The file identifier.
   * @returns Whether it is carried out.
   */
  continueFile(file: string): Promise<Outcome> {
    return this.ask([{ kind: "continue", file }]);
  }

  /**
   * Delete a file that cannot be used anymore from the vault, for every device.
   *
   * @param file The file identifier.
   * @returns Whether it is carried out.
   */
  removeFile(file: string): Promise<Outcome> {
    return this.ask([{ kind: "remove", file }]);
  }

  // --- Internals -------------------------------------------------------------

  /**
   * Tell the screens that something changed.
   */
  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  /**
   * Remember a failure that nobody expected.
   *
   * @param error The failure.
   */
  private fail(error: unknown): void {
    // The message of an unknown error may hold a path, so only its class shows.
    this.failure = isOutOfSpace(error)
      ? "This device has no space left. Free some space."
      : error instanceof StoreError
        ? `The local database cannot be used (${error.kind}).`
        : error instanceof RemoteError
          ? `The server refused a request (${error.code}).`
          : `Unexpected error (${error instanceof Error ? error.name : "unknown"}).`;
    console.error("Sync AT Protocol:", this.failure);
    this.emit();
  }

  /**
   * Run an action that changes the state of the vault, after the others.
   *
   * @template T What the action gives.
   *
   * @param work The action.
   * @returns What the action gives.
   */
  private act<T>(work: () => Promise<T>): Promise<T> {
    return explained(async () => {
      try {
        return await this.actions.run(work);
      } catch (error) {
        if (error instanceof RemoteError && error.kind === "session") {
          this.isSessionOver = true;
          this.emit();
        }
        throw error;
      }
    });
  }

  /**
   * Follow new settings at once.
   *
   * @param settings The settings, all of them usable.
   */
  private follow(settings: Settings): void {
    Object.assign(this.options, settings);
    if (settings.autoSync) {
      this.cadence?.resume();
    } else {
      this.cadence?.rest();
    }
    this.emit();
  }

  /**
   * Determine if the user has to sign in.
   *
   * @returns Whether there is no session, or one that the server refused.
   */
  private isSignedOut(): boolean {
    return this.access.account === null || this.isSessionOver;
  }

  /**
   * Get what the plugin is doing.
   *
   * @returns The first of the states that apply, by what the user has to do.
   */
  private activity(): Activity {
    if (!this.memory.get("link")) {
      return { kind: "not-set-up" };
    }
    if (this.life === "new" || this.life === "starting") {
      return { kind: "starting" };
    }
    if (this.memory.get("locked")) {
      return { kind: "locked" };
    }
    const isRunning =
      this.cadence?.state === "running" ||
      // Nothing is over between two batches.
      (this.hasMore && this.cadence?.state === "scheduled");
    if (this.failure !== null && !isRunning) {
      return { kind: "failed", detail: this.failure };
    }
    if (!this.vault) {
      return { kind: "locked" };
    }
    if (this.isSignedOut()) {
      return { kind: "signed-out" };
    }
    if (isRunning) {
      return { kind: "syncing", progress: this.progress };
    }
    switch (this.outcome?.kind) {
      case "offline":
        return { kind: "offline" };
      case "waiting":
        return { kind: "waiting", until: this.outcome.until };
      case "update":
        return { kind: "update-needed" };
      case "stopped":
        return { kind: "stopped", reason: this.outcome.reason };
    }
    if (this.anomaly) {
      return this.anomaly === "other-key"
        ? { kind: "stopped", reason: "other-key" }
        : { kind: "keyring-damaged" };
    }
    return {
      kind: "synced",
      at: this.syncedAt,
      pending: !this.options.autoSync && this.cadence?.isDirty === true,
    };
  }

  /**
   * Get the vault that this device synchronizes.
   *
   * @returns The link.
   *
   * @throws {UserError} When there is none.
   */
  private linked(): Link {
    const link = this.memory.get("link");
    if (!link) {
      throw new UserError("Set up a vault first.");
    }
    return link;
  }

  /**
   * Get the keys of the vault, and its last accepted key record.
   *
   * @returns The keys and the record.
   *
   * @throws {UserError} When this device is locked.
   */
  private unlocked(): {
    vault: UnlockedVault;
    known: VerifiedKeyring["keyring"] | null;
  } {
    if (!this.vault) {
      throw new UserError("Unlock the vault first.");
    }
    return {
      vault: this.vault,
      known: this.local?.state.get("keyring") ?? null,
    };
  }

  /**
   * Get the local state, for the screens.
   *
   * @returns The state, or `undefined` while the vault is locked.
   */
  private readable(): SyncState | undefined {
    return this.vault ? this.local?.state : undefined;
  }

  /**
   * Open the operations on the key record of the linked vault.
   *
   * @returns The operations.
   */
  private service(): KeyringService {
    const { uri } = this.linked();
    return new KeyringService({
      store: lazyRemote(() => this.access.journal(uri)),
      handle: this.access.account?.handle ?? "",
      now: this.platform.now,
    });
  }

  /**
   * Keep the last accepted key record.
   *
   * @param verified The record and what it says.
   */
  private async remember({ keyring, info }: VerifiedKeyring): Promise<void> {
    try {
      await this.onState((state) => state.save([setMeta("keyring", keyring)]));
    } catch {
      // The server has it already, so what the user asked for is done. The next
      // cycle reads the record again.
      this.isKeyringDue = true;
    }
    const link = this.linked();
    if (link.name !== info.name) {
      this.memory.set("link", { ...link, name: info.name });
    }
    this.emit();
  }

  /**
   * Keep the master key on this device.
   *
   * @param masterKey The 32 bytes to keep.
   * @param keyId What names them, and proves them right afterwards.
   */
  private saveKey(masterKey: Uint8Array, keyId: Uint8Array): void {
    const name = hex(keyId);
    try {
      this.platform.saveSecret(secretId(name), base64(masterKey));
      this.memory.set("keys", [
        ...new Set([...(this.memory.get("keys") ?? []), name]),
      ]);
    } catch {
      this.platform.notify(
        "The key cannot be stored on this device. You will have to unlock the vault each time Obsidian starts.",
      );
    }
  }

  /**
   * Erase a master key from this device.
   *
   * @param keyId What names it, in hex.
   * @returns Whether it is erased.
   */
  private eraseKey(keyId: string): boolean {
    try {
      this.platform.saveSecret(secretId(keyId), "");
    } catch {
      return false;
    }
    const others = this.memory.get("keys")?.filter((name) => name !== keyId);
    this.memory.set("keys", others?.length ? others : null);
    return true;
  }

  /**
   * Get the keys of the linked vault from the secret storage.
   *
   * @param keyId What names the master key, in hex.
   * @returns The keys, or `null` when what is stored does not open the vault.
   */
  private async storedKeys(keyId: string): Promise<UnlockedVault | null> {
    const secret = this.platform.loadSecret(secretId(keyId));
    if (!secret) {
      return null;
    }
    try {
      const masterKey = unbase64(secret);
      const keys = await openVaultKeys(masterKey);
      return hex(keys.keyId) === keyId ? { masterKey, keys } : null;
    } catch {
      // Something else damaged the text: the user can still unlock.
      return null;
    }
  }

  /**
   * Open the linked vault with what this device has, and look at the server.
   */
  private async open(): Promise<void> {
    const link = this.memory.get("link");
    if (link && !this.vault && this.life !== "over") {
      try {
        await this.openLocal();
        const vault = this.memory.get("locked")
          ? null
          : await this.storedKeys(link.keyId);
        this.failure = null;
        if (vault) {
          this.run(vault, false);
        }
      } catch (error) {
        this.fail(error);
      }
    } else {
      this.cadence?.resume();
    }
    this.emit();
  }

  /**
   * Open a local state.
   *
   * @param name Which database to open, created when it does not exist.
   * @returns What a previous run left, or nothing for a new name.
   */
  private async openState(name: string): Promise<OpenState> {
    const store = await this.platform.openStore(name);
    return { name, store, state: await SyncState.load(store) };
  }

  /**
   * Open the local state of the linked vault, once.
   *
   * @param closed The one to replace, because the system closed it.
   * @returns The state.
   *
   * @throws {StoreError} When it cannot be opened. The next call tries again.
   */
  private async openLocal(closed?: OpenState): Promise<OpenState> {
    if (this.local && this.local !== closed) {
      return this.local;
    }
    this.opening ??= this.openState(this.linked().store);
    try {
      this.local = await this.opening;
      return this.local;
    } finally {
      this.opening = null;
    }
  }

  /**
   * Delete the files that were being received.
   *
   * @returns Whether none is left.
   */
  private async clearPartials(): Promise<boolean> {
    const { partials } = this.platform.vault;
    try {
      for (const name of await partials.list()) {
        await partials.remove(name);
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Work on the local state, twice when the system closed it.
   *
   * Phones close the databases of an application that stays in the background.
   *
   * @template T What the work gives.
   *
   * @param work The work to do.
   * @returns What the work gives.
   *
   * @throws {Error} When the work fails for another reason.
   */
  private async onState<T>(work: (state: SyncState) => Promise<T>): Promise<T> {
    const local = await this.openLocal();
    try {
      return await work(local.state);
    } catch (error) {
      if (!(error instanceof StoreError) || error.kind !== "closed") {
        throw error;
      }
      return work((await this.openLocal(local)).state);
    }
  }

  /**
   * Close the local state, after what is being recorded.
   */
  private async close(): Promise<void> {
    const { local } = this;
    this.local = null;
    await this.noted;
    local?.store.close();
  }

  /**
   * Build the engine of a vault.
   *
   * @param uri The address of the vault.
   * @param local The local state.
   * @param vault The keys.
   * @param onProgress The listener for the progress.
   * @returns The engine.
   */
  private build(
    uri: string,
    local: OpenState,
    vault: UnlockedVault,
    onProgress: (progress: Progress) => void,
  ): SyncEngine {
    const { platform } = this;
    return new SyncEngine({
      remote: lazyRemote(() => this.access.journal(uri)),
      vault: platform.vault,
      state: local.state,
      keys: vault.keys,
      device: this.device,
      settings: this.options,
      configDir: platform.configDir,
      version: platform.version,
      mobile: platform.mobile,
      wholeLimit: WHOLE_LIMIT,
      partSize: PART_SIZE,
      now: platform.now,
      random: platform.random,
      onProgress,
    });
  }

  /**
   * Start the engine of the linked vault, now that its keys are known.
   *
   * @param vault The keys.
   * @param isAsked Whether the user waits for a synchronization, even when the
   *   plugin does not synchronize by itself.
   */
  private run(vault: UnlockedVault, isAsked: boolean): void {
    if (this.life === "over") {
      return;
    }
    const { platform } = this;
    this.vault = vault;
    this.isKeyringDue = true;
    this.openEngine(vault);
    this.cadence = new Cadence({
      run: () => {
        const { interruptions } = this;
        return this.turns.run(() => this.cycle(interruptions));
      },
      onEnd: (result) => {
        this.ended(result);
      },
      delay: () => this.options.delayMs,
      automatic: () => this.options.autoSync,
      now: platform.now,
      later: platform.later,
    });
    if (isAsked) {
      void this.cadence.syncNow();
    } else {
      this.cadence.resume();
    }
    this.emit();
  }

  /**
   * Open the engine of the linked vault on the current local state.
   *
   * @param vault The keys.
   * @returns The engine, whose progress is shown.
   */
  private openEngine(vault: UnlockedVault): SyncEngine {
    const local = this.local!;
    if (!this.engine || this.engineState !== local.state) {
      const { uri } = this.linked();
      this.engine = this.build(uri, local, vault, (progress) => {
        this.progress = progress;
        this.emit();
      });
      this.engineState = local.state;
    }
    return this.engine;
  }

  /**
   * End the running cycle at its next step, and the one that waits for its turn
   * before its first one.
   */
  private interrupt(): void {
    this.interruptions += 1;
    this.engine?.interrupt();
  }

  /**
   * Stop the engine, and forget the keys and how its cycles ended.
   */
  private async halt(): Promise<void> {
    const { cadence, engine } = this;
    this.cadence = null;
    this.interrupt();
    await cadence?.close();
    // A count of the files may still use the engine.
    await this.turns.run(async () => engine?.forget());
    this.engine = null;
    this.engineState = null;
    this.vault = null;
    this.conflictList = null;
    this.measured = null;
    this.progress = null;
    this.hasMore = false;
    this.outcome = null;
    this.isUnfinished = false;
    this.failure = null;
    this.syncedAt = null;
  }

  /**
   * Run one cycle, with a look at the key record before anything is sent.
   *
   * @param interruptions The number of interruptions when the cycle was asked
   *   for. One more, and nothing starts.
   * @returns The report of the cycle.
   *
   * @throws {Error} On a failure that the engine does not know.
   */
  private async cycle(interruptions: number): Promise<CycleReport> {
    this.emit();
    await this.noted;
    const vault = this.vault!;
    const run = (): Promise<CycleReport> =>
      this.onState(async () =>
        // The engine only interrupts a cycle that it already runs.
        this.interruptions === interruptions
          ? this.openEngine(vault).cycle({
              onReceived: (keyringMoved) =>
                this.checkKeyring(vault, keyringMoved),
            })
          : NOTHING_DONE,
      );
    const report = await run();
    // The session on this device may be more recent than the one in use.
    return report.outcome.kind === "session" && this.access.drop()
      ? run()
      : report;
  }

  /**
   * Compare the key record of the server with the last accepted one, when it
   * changed or was never looked at.
   *
   * @param vault The keys.
   * @param keyringMoved Whether the server changed the record.
   * @returns Always that the cycle can go on.
   *
   * @throws {CycleEnd} When the server has the key record of another vault.
   */
  private async checkKeyring(
    vault: UnlockedVault,
    keyringMoved: boolean,
  ): Promise<boolean> {
    this.isKeyringDue ||= keyringMoved;
    if (!this.isKeyringDue) {
      return true;
    }
    const known = this.local?.state.get("keyring") ?? null;
    try {
      const check = await this.service().check(vault.keys, known);
      // The record of another vault stays an obstacle until it is replaced.
      this.isKeyringDue = check.kind === "other-key";
      this.anomaly = isAccepted(check) ? null : check.kind;
      if (isAccepted(check)) {
        await this.remember(check);
      }
    } catch (error) {
      if (!(error instanceof RemoteError)) {
        throw error;
      }
      // The notes do not depend on the record: the next cycle asks again.
    }
    if (this.anomaly === "other-key") {
      throw stop("other-key", "other-key");
    }
    return true;
  }

  /**
   * Handle the end of a cycle.
   *
   * @param result The report, or the failure.
   */
  private ended(result: CycleReport | Error): void {
    this.hasMore =
      !(result instanceof Error) &&
      result.outcome.kind === "done" &&
      result.again;
    // Only what is not finished goes on in the next cycle.
    if (!this.hasMore || this.progress?.done === this.progress?.total) {
      this.progress = null;
    }
    this.conflictList = null;
    if (result instanceof Error) {
      this.fail(result);
      return;
    }
    this.failure = null;
    this.outcome = result.outcome;
    this.isUnfinished = result.again;
    this.isSessionOver = result.outcome.kind === "session";
    if (result.outcome.kind === "done" && !result.again) {
      this.syncedAt = this.platform.now();
    }
    const count = result.conflicts.length;
    if (count > 0) {
      this.platform.notify(
        count === 1
          ? `Sync conflict: both versions were kept. The other one is “${result.conflicts[0]!}”.`
          : `${count} sync conflicts: both versions of each file were kept.`,
      );
    }
    this.emit();
  }

  /**
   * Give an order to the engine, and synchronize.
   *
   * @param order What to ask of it.
   * @param expect Get what the order should change, from the state before it.
   * @returns Whether a cycle carried the order out.
   */
  private command(
    order: (engine: SyncEngine) => Promise<void>,
    expect: (state: SyncState) => Goal[],
  ): Promise<Outcome> {
    return explained(async () => {
      const { vault } = this.unlocked();
      const known = this.readable();
      const goals = known ? expect(known) : [];
      await this.onState(() => order(this.openEngine(vault)));
      this.emit();
      await this.syncNow();
      const state = this.readable();
      return state && this.isWorking()
        ? outcomeOfOrder(goals, state, this.isUnfinished)
        : "later";
    });
  }

  /**
   * Determine if the last cycle could do what it had to.
   *
   * @returns Whether nothing stopped it before its end.
   */
  private isWorking(): boolean {
    const { failure, outcome } = this;
    // A pause of the blobs is the only one that lets the notes go on.
    return (
      failure === null &&
      (outcome?.kind === "done" ||
        (outcome?.kind === "waiting" && outcome.budget === "blobs"))
    );
  }

  /**
   * Record requests, and synchronize.
   *
   * @param requests What the next cycle has to do.
   * @returns Whether a cycle did it.
   */
  private ask(requests: NewRequest[]): Promise<Outcome> {
    return this.command(
      async (engine) => {
        for (const request of requests) {
          await engine.request(request);
        }
      },
      (state) => requests.map((request) => goalOf(request, state)),
    );
  }
}
