import type {
  ConflictAction,
  HeldDeletion,
  OpenConflict,
  Preview,
  Problem,
  Progress,
  Settings,
  VersionInfo,
} from "../../src/core/contracts.js";
import type { PassphraseProblem } from "../../src/core/crypto/passphrase.js";
import type { StorageReport } from "../../src/core/history/storage.js";
import type { CommitInfo } from "../../src/core/history/view.js";
import type {
  Activity,
  AppModel,
  KeyInfo,
  OtherVersion,
  Outcome,
  RemoteVault,
  SetupModel,
  Status,
  WorkOptions,
} from "../../src/core/app/model.js";

/**
 * The recovery key that the fake model always generates.
 */
export const RECOVERY_KEY = "0000-1111-2222-3333-4444-5555-6666-7777";

/**
 * The name of a method of the model that a test may hold or make fail. The
 * ones of the setup start with `setup.`.
 */
type Method = keyof AppModel | `setup.${keyof SetupModel}`;

/**
 * A call that waits for the test.
 */
interface Gate {
  /**
   * The promise that the call waits for.
   */
  opened: Promise<void>;

  /**
   * Let the call go on.
   */
  open: () => void;
}

/**
 * Wait until the pending promises and tasks ran.
 */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/**
 * A model without engine, whose answers are plain fields.
 *
 * A test sets the fields, clicks, then reads `calls`. `hold` keeps a method
 * running, and `fail` makes its next call reject.
 */
export class FakeModel implements AppModel {
  /**
   * The calls that ask for something to be done, in order, as the name of
   * the method followed by its arguments.
   */
  calls: unknown[][] = [];

  /**
   * The state to show. Change it with `show`.
   */
  current: Status = {
    activity: {
      kind: "synced",
      at: Date.UTC(2026, 11, 27, 14, 30),
      pending: false,
    },
    deletions: 0,
    conflicts: 0,
    problems: 0,
    requests: 0,
    signInNeeded: false,
  };

  /**
   * How far each order goes. An order that waits changes only the answer of
   * its conflicts.
   */
  outcome: Outcome = "done";

  /**
   * The result of `account`.
   */
  signedInAs: string | null = "alice.test";

  /**
   * The result of `linkedAccount`, while a vault is linked.
   */
  linkedTo = "alice.test";

  /**
   * The result of `vaultName`.
   */
  linkedVault: string | null = "Notes";

  /**
   * The vaults of the account.
   */
  vaults: RemoteVault[] = [];

  /**
   * What the first synchronization would do.
   */
  expected: Preview = {
    send: 0,
    sendBytes: 0,
    receive: 0,
    receiveBytes: 0,
    same: 0,
    update: 0,
    both: 0,
    tooLarge: 0,
  };

  /**
   * The reason to refuse any new passphrase.
   */
  refusal: PassphraseProblem | null = null;

  /**
   * The secrets that open the vault.
   */
  secrets: KeyInfo[] = [];

  /**
   * The number of files that were not sent, or `null` when nobody can tell.
   */
  unsentFiles: number | null = 0;

  /**
   * The result of `storage`.
   */
  report: StorageReport | null = null;

  /**
   * The settings that the user edits.
   */
  preferences: Settings = {
    autoSync: true,
    delayMs: 10_000,
    exclusions: [],
    maxSize: 50 * 1024 * 1024,
    confirmMassDeletions: true,
  };

  /**
   * The result of `deviceName`.
   */
  device = "Laptop";

  /**
   * The versions of every file, the most recent first.
   */
  versions: VersionInfo[] = [];

  /**
   * The commits of the vault, the most recent first.
   */
  commits: CommitInfo[] = [];

  /**
   * The last living versions of the deleted files.
   */
  deleted: VersionInfo[] = [];

  /**
   * The conflicts that are open.
   */
  open: OpenConflict[] = [];

  /**
   * What a file takes from the other version, when it is not the whole copy.
   */
  settled: Uint8Array | null = null;

  /**
   * Indicates if the common version of the conflicts can be read.
   */
  isExact = true;

  /**
   * The deletions that wait for a decision.
   */
  held: HeldDeletion[] = [];

  /**
   * The problems of the last cycle.
   */
  trouble: Problem[] = [];

  /**
   * The contents by commit then file, as `commit:file`. A version without
   * content here is one that the server lost.
   */
  contents = new Map<string, Uint8Array>();

  /**
   * The contents on the disk, by path.
   */
  disk = new Map<string, Uint8Array>();

  /**
   * The sizes of the files that are too large to be made by a test, by path.
   */
  sizes = new Map<string, number>();

  /**
   * The options of the last key derivation, to report a progress.
   */
  work: WorkOptions | undefined;

  /**
   * The listener of the last preview.
   */
  previewProgress: ((progress: Progress) => void) | undefined;

  /**
   * The functions to call when something changes.
   */
  readonly listeners = new Set<() => void>();

  /**
   * The methods that wait for the test.
   */
  private readonly gates = new Map<Method, Gate>();

  /**
   * The errors of the next calls.
   */
  private readonly errors = new Map<Method, unknown>();

  /**
   * The setup of a vault.
   */
  readonly setup: SetupModel = {
    listVaults: async () => {
      await this.enter("setup.listVaults", []);
      return [...this.vaults];
    },
    chooseVault: async (uri, secret, options) => {
      await this.enter("setup.chooseVault", [uri, secret], options);
      return "Notes";
    },
    chooseNew: (name, secrets, unfinished) => {
      this.calls.push([
        "setup.chooseNew",
        name,
        secrets,
        ...(unfinished === undefined ? [] : [unfinished]),
      ]);
    },
    preview: async (onProgress) => {
      this.previewProgress = onProgress;
      await this.enter("setup.preview", []);
      return this.expected;
    },
    start: async (deviceName, options) => {
      await this.enter("setup.start", [deviceName], options);
    },
    cancel: async () => {
      await this.enter("setup.cancel", []);
    },
  };

  /**
   * Keep the calls of a method running.
   *
   * @param method The method to hold.
   * @returns The function that lets them end.
   */
  hold(method: Method): () => void {
    let open = () => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    this.gates.set(method, { opened, open });
    return () => {
      this.gates.delete(method);
      open();
    };
  }

  /**
   * Make the next call of a method reject.
   *
   * @param method The method to break.
   * @param error The reason.
   */
  fail(method: Method, error: unknown): void {
    this.errors.set(method, error);
  }

  /**
   * Change the state, and tell the screens.
   *
   * @param patch The parts of the state that change.
   */
  show(patch: Partial<Status>): void {
    this.current = { ...this.current, ...patch };
    this.emit();
  }

  /**
   * Change what the plugin is doing, and tell the screens.
   *
   * @param activity The new activity, which also tells if a sign-in is needed.
   */
  become(activity: Activity): void {
    this.show({ activity, signInNeeded: activity.kind === "signed-out" });
  }

  /**
   * Tell the screens that something changed.
   */
  emit(): void {
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  /**
   * Get the calls of one method.
   *
   * @param method The method to look for.
   * @returns The arguments of each call.
   */
  callsOf(method: Method): unknown[][] {
    return this.calls
      .filter(([name]) => name === method)
      .map(([, ...args]) => args);
  }

  /**
   * Record a call, then behave as the test asked.
   *
   * @param method The method that is called.
   * @param args The arguments to record.
   * @param options The options of a key derivation.
   *
   * @throws {Error} When the test asked for a failure.
   */
  private async enter(
    method: Method,
    args: unknown[],
    options?: WorkOptions,
  ): Promise<void> {
    this.calls.push([method, ...args]);
    if (options) {
      this.work = options;
    }
    const signal = options?.signal;
    const gate = this.gates.get(method);
    if (gate) {
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener("abort", () =>
          reject(new DOMException("Aborted.", "AbortError")),
        );
        void gate.opened.then(resolve);
      });
    }
    if (this.errors.has(method)) {
      const error = this.errors.get(method);
      this.errors.delete(method);
      throw error;
    }
  }

  /**
   * Get the state that the test set.
   */
  status(): Status {
    return this.current;
  }

  /**
   * Keep a function to call at each `emit`.
   */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Get the account that the test set.
   */
  account(): string | null {
    return this.signedInAs;
  }

  /**
   * Get the account of the vault, even after a sign-out.
   */
  linkedAccount(): string | null {
    return this.linkedVault === null ? null : this.linkedTo;
  }

  /**
   * Get the vault that the test linked.
   */
  vaultName(): string | null {
    return this.linkedVault;
  }

  /**
   * Record the start of a sign-in, and answer a fixed page.
   */
  async signIn(account: string): Promise<string> {
    await this.enter("signIn", [account]);
    return "https://pds.test/oauth/authorize?request_uri=1";
  }

  /**
   * Sign in as `alice.test`, whatever the link.
   */
  async finishSignIn(link: string): Promise<void> {
    await this.enter("finishSignIn", [link]);
    this.signedInAs = "alice.test";
    this.show({ signInNeeded: false });
  }

  /**
   * Forget the account.
   */
  async signOut(): Promise<void> {
    await this.enter("signOut", []);
    this.signedInAs = null;
    this.emit();
  }

  /**
   * Answer the same recovery key each time.
   */
  generateRecoveryKey(): string {
    return RECOVERY_KEY;
  }

  /**
   * Answer the refusal that the test set.
   */
  checkPassphrase(): PassphraseProblem | null {
    return this.refusal;
  }

  /**
   * List the secrets that the test set.
   */
  async keys(): Promise<KeyInfo[]> {
    await this.enter("keys", []);
    return [...this.secrets];
  }

  /**
   * Record an attempt to unlock, without changing the state.
   */
  async unlock(secret: string, options?: WorkOptions): Promise<void> {
    await this.enter("unlock", [secret], options);
  }

  /**
   * Record an attempt to lock, without changing the state.
   */
  async lock(secret: string | null, options?: WorkOptions): Promise<void> {
    await this.enter("lock", [secret], options);
  }

  /**
   * Record a new passphrase.
   */
  async changePassphrase(
    passphrase: string,
    options?: WorkOptions,
  ): Promise<void> {
    await this.enter("changePassphrase", [passphrase], options);
  }

  /**
   * Record a new recovery key.
   */
  async changeRecoveryKey(recoveryKey: string): Promise<void> {
    await this.enter("changeRecoveryKey", [recoveryKey]);
  }

  /**
   * Record a repair.
   */
  async repairKeyring(): Promise<void> {
    await this.enter("repairKeyring", []);
  }

  /**
   * Record a request to synchronize.
   */
  async syncNow(): Promise<void> {
    await this.enter("syncNow", []);
  }

  /**
   * Record a request to start again.
   */
  async resync(): Promise<void> {
    await this.enter("resync", []);
  }

  /**
   * Count the files that the test declared unsent.
   */
  async unsent(): Promise<number | null> {
    await this.enter("unsent", []);
    return this.unsentFiles;
  }

  /**
   * Unlink the vault.
   */
  async disconnect(): Promise<void> {
    await this.enter("disconnect", []);
    this.linkedVault = null;
    this.become({ kind: "not-set-up" });
  }

  /**
   * Get the measure that the test set.
   */
  storage(): StorageReport | null {
    return this.report;
  }

  /**
   * Answer a fixed text.
   */
  debugInfo(): string {
    return "Debug info";
  }

  /**
   * Copy the settings that the test set.
   */
  settings(): Settings {
    return {
      ...this.preferences,
      exclusions: [...this.preferences.exclusions],
    };
  }

  /**
   * Apply the patch to the settings.
   */
  async updateSettings(patch: Partial<Settings>): Promise<void> {
    await this.enter("updateSettings", [patch]);
    this.preferences = { ...this.preferences, ...patch };
    this.emit();
  }

  /**
   * Get the current name of the device.
   */
  deviceName(): string {
    return this.device;
  }

  /**
   * Keep the new name of the device.
   */
  async renameDevice(name: string): Promise<void> {
    await this.enter("renameDevice", [name]);
    this.device = name;
    this.emit();
  }

  /**
   * Find the versions of the file that has this path.
   */
  fileHistory(path: string): VersionInfo[] {
    const file = this.versions.find((version) => version.path === path)?.file;
    return this.versions.filter((version) => version.file === file);
  }

  /**
   * Cut a page in the commits that the test set.
   */
  vaultHistory(limit: number, before?: string): CommitInfo[] {
    const start =
      this.commits.findIndex((commit) => commit.commit === before) + 1;
    return this.commits.slice(start, start + limit);
  }

  /**
   * List the deleted files that the test set.
   */
  deletedFiles(): VersionInfo[] {
    return [...this.deleted];
  }

  /**
   * List the conflicts that remain.
   */
  conflicts(): OpenConflict[] {
    return [...this.open];
  }

  /**
   * Find the content of the copy, wherever the test put it.
   */
  async otherVersion({
    commit,
    copy,
    copyPath,
  }: OpenConflict): Promise<OtherVersion | null> {
    const version = this.version(copy, commit);
    const bytes =
      this.settled ??
      (await this.readDisk(copyPath)) ??
      (version && (await this.read(version)));
    return bytes && { bytes, isExact: this.isExact };
  }

  /**
   * Find a version in everything that the test set.
   */
  version(file: string, commit: string): VersionInfo | null {
    return (
      [
        ...this.versions,
        ...this.deleted,
        ...this.commits.flatMap((info) => info.versions),
      ].find((info) => info.file === file && info.commit === commit) ?? null
    );
  }

  /**
   * Find the content of a version.
   */
  async read(version: VersionInfo): Promise<Uint8Array | null> {
    await this.enter("read", [version]);
    return this.contents.get(`${version.commit}:${version.file}`) ?? null;
  }

  /**
   * Find the content that the test put on the disk.
   */
  async readDisk(path: string): Promise<Uint8Array | null> {
    await this.enter("readDisk", [path]);
    return this.disk.get(path) ?? null;
  }

  /**
   * Measure the content that the test put on the disk.
   */
  async sizeOnDisk(path: string): Promise<number | null> {
    return this.sizes.get(path) ?? this.disk.get(path)?.length ?? null;
  }

  /**
   * Record the versions to bring back.
   */
  async restore(versions: VersionInfo[]): Promise<Outcome> {
    await this.enter("restore", [versions]);
    return this.outcome;
  }

  /**
   * Record the version to copy, and answer a fixed path.
   */
  async saveCopy(version: VersionInfo): Promise<string> {
    await this.enter("saveCopy", [version]);
    return `${version.path} (copy)`;
  }

  /**
   * Record the decision, and close the conflicts unless the order waits.
   */
  async resolve(copies: string[], action: ConflictAction): Promise<Outcome> {
    await this.enter("resolve", [copies, action]);
    const isAnswered = ({ copy }: OpenConflict) => copies.includes(copy);
    this.open =
      this.outcome === "later"
        ? this.open.map((conflict) =>
            isAnswered(conflict) ? { ...conflict, answer: action } : conflict,
          )
        : this.open.filter((conflict) => !isAnswered(conflict));
    this.show({ conflicts: this.open.length });
    return this.outcome;
  }

  /**
   * List the deletions that remain.
   */
  heldDeletions(): HeldDeletion[] {
    return [...this.held];
  }

  /**
   * Record the answer, and forget the deletions unless the order waits.
   */
  async decideDeletions(answer: "delete" | "restore"): Promise<Outcome> {
    await this.enter("decideDeletions", [answer]);
    if (this.outcome === "done") {
      this.held = [];
      this.show({ deletions: 0 });
    }
    return this.outcome;
  }

  /**
   * List the problems that remain.
   */
  problems(): Problem[] {
    return [...this.trouble];
  }

  /**
   * Record the attempt, and forget the problem.
   */
  async retry(subject: string): Promise<Outcome> {
    await this.enter("retry", [subject]);
    return this.solve(subject);
  }

  /**
   * Record the request, and forget the problem.
   */
  async continueFile(file: string): Promise<Outcome> {
    await this.enter("continueFile", [file]);
    return this.solve(file);
  }

  /**
   * Record the deletion, and forget the problem.
   */
  async removeFile(file: string): Promise<Outcome> {
    await this.enter("removeFile", [file]);
    return this.solve(file);
  }

  /**
   * Forget a problem, and tell the screens, unless the order waits.
   *
   * @param subject The file identifier, commit key or path.
   * @returns How far the order went.
   */
  private solve(subject: string): Outcome {
    if (this.outcome === "done") {
      this.trouble = this.trouble.filter((item) => item.subject !== subject);
      this.show({ problems: this.trouble.length });
    }
    return this.outcome;
  }
}
