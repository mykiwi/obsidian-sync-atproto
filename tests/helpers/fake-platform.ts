import { App } from "../../src/core/app/app.js";
import type {
  Gateway,
  Platform,
  Session,
} from "../../src/core/app/platform.js";
import type { Preview } from "../../src/core/contracts.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import { MemoryLocalStore } from "./memory-store.js";
import { FakeServer } from "./fake-remote.js";
import { FakeVault, type FakeVaultOptions } from "./fake-vault.js";
import type { Hook } from "./hook.js";
import { Random } from "./random.js";

/**
 * The clock of a test, which only moves when the test says so.
 */
export class Timers {
  /**
   * The current time in milliseconds.
   */
  time = Date.UTC(2026, 0, 15, 9, 30);

  /**
   * The planned calls.
   */
  private calls: { at: number; work: () => void }[] = [];

  /**
   * Get how many calls wait for their time.
   *
   * @returns The number of calls, `0` when nothing would ever run again.
   */
  get planned(): number {
    return this.calls.length;
  }

  /**
   * Get the current time.
   *
   * @returns The time in milliseconds.
   */
  readonly now = (): number => this.time;

  /**
   * Plan a call.
   *
   * @param work The function to call.
   * @param ms The delay.
   * @returns The function that cancels the call.
   */
  readonly later = (work: () => void, ms: number): (() => void) => {
    const call = { at: this.time + ms, work };
    this.calls.push(call);
    return () => {
      this.calls = this.calls.filter((other) => other !== call);
    };
  };

  /**
   * Let time pass, and run the calls that are due.
   *
   * @param ms The duration in milliseconds.
   */
  pass(ms: number): void {
    this.time += ms;
    const due = this.calls.filter(({ at }) => at <= this.time);
    this.calls = this.calls.filter(({ at }) => at > this.time);
    for (const { work } of due) {
      work();
    }
  }
}

/**
 * An account with its vaults, as every device of the user reaches them.
 */
export class FakeAccount {
  /**
   * The journals, by address of their vault.
   */
  readonly vaults = new Map<string, FakeServer>();

  /**
   * Indicates if nothing answers.
   */
  offline = false;

  /**
   * The error of the next creation of a vault, whose vault still exists.
   */
  loseNextCreation: Error | null = null;

  /**
   * What the test does around each request of any device.
   */
  hook: Hook | undefined;

  /**
   * Create a new fake account instance.
   *
   * @param did The permanent identifier.
   * @param handle The public name.
   */
  constructor(
    readonly did = "did:plc:owner",
    readonly handle = "someone.test",
  ) {}
}

/**
 * The failure of a request without network.
 *
 * @returns The error, whose class nothing recognizes.
 */
function offline(): Error {
  return new Error("Nothing answers.");
}

/**
 * The sign-in of a device on a fake account.
 */
export class FakeGateway implements Gateway {
  /**
   * Indicates if this device has a session.
   */
  isOpen = false;

  /**
   * The accounts given to `begin`.
   */
  readonly begun: string[] = [];

  /**
   * Create a new fake gateway instance.
   *
   * @param account The account that the user signs in to.
   */
  constructor(readonly account: FakeAccount) {}

  /**
   * Prepare a sign-in.
   *
   * @param account The text typed by the user.
   * @returns The address of the page.
   */
  async begin(account: string): Promise<string> {
    this.begun.push(account);
    return "https://server.test/authorize";
  }

  /**
   * Finish the sign-in.
   *
   * @returns The session.
   */
  async finish(): Promise<Session> {
    this.isOpen = true;
    return this.open();
  }

  /**
   * Open the session of this device.
   *
   * @returns The session, or `null` when it ended.
   *
   * @throws {Error} Without network.
   */
  async restore(): Promise<Session | null> {
    if (this.account.offline) {
      throw offline();
    }
    return this.isOpen ? this.open() : null;
  }

  /**
   * End the session.
   */
  async signOut(): Promise<void> {
    this.isOpen = false;
  }

  /**
   * Build a session of the account.
   *
   * @returns A new object, as after each restoration.
   */
  private open(): Session {
    const { account } = this;
    return {
      did: account.did,
      handle: async () => account.handle,
      listVaults: async () => [...account.vaults.keys()],
      createVault: async (key) => {
        const uri = `at:space/${account.did}/vault/${key}`;
        account.vaults.set(uri, new FakeServer());
        const failure = account.loseNextCreation;
        account.loseNextCreation = null;
        if (failure) {
          throw failure;
        }
        return uri;
      },
      openVault: (uri) =>
        account.vaults.get(uri)!.connect(async (point) => {
          await account.hook?.(point);
          if (point.when === "before" && account.offline) {
            throw new RemoteError("offline", "NoNetwork");
          }
          if (point.when === "before" && !this.isOpen) {
            throw new RemoteError("session", "InvalidToken");
          }
        }),
    };
  }
}

/**
 * The options of a fake platform.
 */
export interface FakePlatformOptions {
  /**
   * The name of the device.
   */
  name?: string;

  /**
   * The clock, shared between the devices.
   */
  timers?: Timers;

  /**
   * The behaviour of the disk.
   */
  vault?: FakeVaultOptions;

  /**
   * Indicates if this is a phone.
   */
  mobile?: boolean;
}

/**
 * A device that runs the plugin without Obsidian. It survives a restart.
 */
export class FakePlatform implements Platform {
  /**
   * The files of the device.
   */
  readonly vault: FakeVault;

  /**
   * The name of the configuration folder.
   */
  readonly configDir = ".obsidian";

  /**
   * Indicates if this is a phone.
   */
  readonly mobile: boolean;

  /**
   * The version of the plugin.
   */
  readonly version = "1.0.0";

  /**
   * The system, for a bug report.
   */
  readonly system = "Test system";

  /**
   * The name to propose for the device.
   */
  readonly deviceName: string;

  /**
   * The clock.
   */
  readonly timers: Timers;

  /**
   * The values that stay on the device.
   */
  readonly values = new Map<string, string>();

  /**
   * The secrets of the device.
   */
  readonly secrets = new Map<string, string>();

  /**
   * The local states, by name.
   */
  readonly stores = new Map<string, MemoryLocalStore>();

  /**
   * The messages shown to the user.
   */
  readonly notices: string[] = [];

  /**
   * The last saved settings.
   */
  settings: unknown = null;

  /**
   * The sign-in of the device.
   */
  readonly gateway: FakeGateway;

  /**
   * The source of the identifiers and nonces.
   */
  private readonly source: Random;

  /**
   * Create a new fake platform instance.
   *
   * @param account The account of the user.
   * @param options What makes this device different.
   */
  constructor(account: FakeAccount, options: FakePlatformOptions = {}) {
    this.deviceName = options.name ?? "Laptop";
    this.timers = options.timers ?? new Timers();
    this.mobile = options.mobile ?? false;
    this.gateway = new FakeGateway(account);
    this.vault = new FakeVault({ now: this.timers.now, ...options.vault });
    this.source = new Random(
      [...this.deviceName].reduce((sum, c) => sum * 31 + c.charCodeAt(0), 7),
    );
  }

  /**
   * Read a value of the device.
   *
   * @param key The name of the value.
   * @returns A copy of the value, or `null`.
   */
  readonly loadLocal = (key: string): unknown => {
    const text = this.values.get(key);
    return text === undefined ? null : JSON.parse(text);
  };

  /**
   * Keep a value on the device.
   *
   * @param key The name of the value.
   * @param value The value, or `null` to forget it.
   */
  readonly saveLocal = (key: string, value: unknown): void => {
    if (value === null) {
      this.values.delete(key);
    } else {
      this.values.set(key, JSON.stringify(value));
    }
  };

  /**
   * Read a secret.
   *
   * @param id The name of the secret.
   * @returns The secret, or `null`.
   */
  readonly loadSecret = (id: string): string | null =>
    this.secrets.get(id) ?? null;

  /**
   * Keep a secret.
   *
   * @param id The name of the secret.
   * @param value What to hide.
   */
  readonly saveSecret = (id: string, value: string): void => {
    this.secrets.set(id, value);
  };

  /**
   * Keep the settings.
   *
   * @param settings What the plugin wants to find again.
   */
  readonly saveSettings = async (settings: unknown): Promise<void> => {
    this.settings = JSON.parse(JSON.stringify(settings));
  };

  /**
   * Open a local state, created at its first use.
   *
   * @param name Which one to open.
   * @returns The same state for the same name.
   */
  readonly openStore = async (name: string): Promise<MemoryLocalStore> => {
    const store = this.stores.get(name) ?? new MemoryLocalStore();
    this.stores.set(name, store);
    return store;
  };

  /**
   * Open the sign-in of the device.
   *
   * @returns The same gateway each time.
   */
  readonly openGateway = (): FakeGateway => this.gateway;

  /**
   * Show a message.
   *
   * @param message What the user reads.
   */
  readonly notify = (message: string): void => {
    this.notices.push(message);
  };

  /**
   * Get the current time.
   *
   * @returns The time in milliseconds.
   */
  readonly now = (): number => this.timers.now();

  /**
   * Get random bytes, the same ones in each run.
   *
   * @param length How many to get.
   * @returns As many bytes as asked.
   */
  readonly random = (length: number): Uint8Array => this.source.bytes(length);

  /**
   * Plan a call.
   *
   * @param work The function to call.
   * @param ms The delay.
   * @returns The function that cancels the call.
   */
  readonly later = (work: () => void, ms: number): (() => void) =>
    this.timers.later(work, ms);
}

/**
 * Start the plugin on a device.
 *
 * @param platform The device.
 * @returns The running plugin.
 */
export async function launch(platform: FakePlatform): Promise<App> {
  const app = new App(platform, platform.settings);
  platform.vault.onEvent = (event) => void app.note(event);
  await app.start();
  return app;
}

/**
 * Wait until a device has nothing left to synchronize.
 *
 * @param app The plugin of the device.
 * @param timers The clock.
 */
export async function settle(app: App, timers: Timers): Promise<void> {
  for (let turn = 0; turn < 6; turn++) {
    timers.pass(5_000);
    await app.syncNow();
  }
}

/**
 * Create the vault `Notes` from a new device.
 *
 * @param platform The device, with its first files.
 * @param passphrase The passphrase to add, slow to derive.
 * @returns The plugin once everything is sent, and the recovery key.
 */
export async function createVault(
  platform: FakePlatform,
  passphrase?: string,
): Promise<{ app: App; recoveryKey: string }> {
  const app = await launch(platform);
  await app.finishSignIn("link");
  const recoveryKey = app.generateRecoveryKey();
  app.setup.chooseNew("Notes", {
    recoveryKey,
    ...(passphrase !== undefined && { passphrase }),
  });
  await app.setup.preview(() => undefined);
  await app.setup.start(platform.deviceName);
  await settle(app, platform.timers);
  return { app, recoveryKey };
}

/**
 * Join the most recent vault of the account from a new device.
 *
 * @param platform The device, with the files it already has.
 * @param secret What opens the vault.
 * @returns The plugin once everything is received, and the announced work.
 */
export async function joinVault(
  platform: FakePlatform,
  secret: string,
): Promise<{ app: App; preview: Preview }> {
  const app = await launch(platform);
  await app.finishSignIn("link");
  const [vault] = await app.setup.listVaults();
  await app.setup.chooseVault(vault!.uri, secret);
  const preview = await app.setup.preview(() => undefined);
  await app.setup.start(platform.deviceName);
  await settle(app, platform.timers);
  return { app, preview };
}

/**
 * Let the cycles that a timer or an event started come to their end.
 *
 * @param app The plugin that may be synchronizing.
 */
export async function quiet(app: App): Promise<void> {
  const moment = (): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  await moment();
  while (app.status().activity.kind === "syncing") {
    await moment();
  }
  await moment();
}
