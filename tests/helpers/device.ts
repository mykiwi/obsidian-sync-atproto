import type {
  CycleReport,
  Progress,
  SyncSettings,
} from "../../src/core/contracts.js";
import { openVaultKeys, type VaultKeys } from "../../src/core/crypto/keys.js";
import { MemoryLocalStore } from "./memory-store.js";
import { SyncEngine } from "../../src/core/sync/engine.js";
import { PART_SIZE, WHOLE_LIMIT } from "../../src/core/sync/pieces.js";
import { SyncState } from "../../src/core/sync/state.js";
import type { FakeServer } from "./fake-remote.js";
import { FakeVault, type FakeVaultOptions } from "./fake-vault.js";
import type { Hook, HookPoint } from "./hook.js";
import { Random } from "./random.js";

/**
 * The clock that the server and the devices share.
 */
export class Clock {
  /**
   * The current time in milliseconds.
   */
  time = Date.UTC(2026, 0, 15, 9, 30);

  /**
   * Get the current time.
   *
   * @returns The time in milliseconds.
   */
  readonly now = (): number => this.time;

  /**
   * Let time pass.
   *
   * @param ms The duration in milliseconds.
   */
  pass(ms: number): void {
    this.time += ms;
  }
}

/**
 * The options of a simulated device.
 */
export interface DeviceOptions {
  /**
   * The name that the device writes in its commits.
   */
  name: string;

  /**
   * The number that makes the device repeatable.
   */
  seed?: number;

  /**
   * The options of its vault.
   */
  vault?: FakeVaultOptions;

  /**
   * The settings that differ from the usual ones.
   */
  settings?: Partial<SyncSettings>;

  /**
   * What the clock of this device adds to the real time.
   */
  skew?: number;

  /**
   * The largest file that the device holds as a whole, in bytes.
   */
  wholeLimit?: number;

  /**
   * The size of the parts that a large file is cut in, in bytes.
   */
  partSize?: number;
}

/**
 * The master key of every simulated vault.
 */
const MASTER_KEY = new Uint8Array(32).fill(7);

/**
 * A device with its disk, its local state and its engine.
 */
export class Device {
  /**
   * The files of the device.
   */
  readonly vault: FakeVault;

  /**
   * The settings, which a test may change between two cycles.
   */
  readonly settings: SyncSettings;

  /**
   * The local state, which survives a crash.
   */
  store = new MemoryLocalStore();

  /**
   * The running engine.
   */
  engine!: SyncEngine;

  /**
   * The progress told by the cycles, which a test may empty.
   */
  readonly progress: Progress[] = [];

  /**
   * What happens around each call to the server or to the disk.
   */
  hook:
    | ((point: HookPoint, side: "remote" | "vault") => Promise<void> | void)
    | undefined;

  /**
   * The keys of the vault.
   */
  private keys!: VaultKeys;

  /**
   * The source of the identifiers and nonces.
   */
  private readonly random: Random;

  /**
   * The events that the engine has not recorded yet.
   */
  private noted: Promise<void> = Promise.resolve();

  /**
   * Create a new simulated device instance.
   *
   * @param server Where the journal of the vault is.
   * @param clock The shared clock.
   * @param options What makes this device different.
   */
  private constructor(
    private readonly server: FakeServer,
    private readonly clock: Clock,
    private readonly options: DeviceOptions,
  ) {
    this.random = new Random(options.seed ?? options.name.length);
    this.settings = {
      exclusions: [],
      maxSize: 50 * 1024 * 1024,
      confirmMassDeletions: true,
      ...options.settings,
    };
    const hook: Hook = (point) => this.hook?.(point, "vault");
    this.vault = new FakeVault({ now: clock.now, ...options.vault, hook });
    this.vault.onEvent = (event) => {
      this.noted = this.noted.then(() => this.engine.note(event));
    };
  }

  /**
   * Start a device on a vault.
   *
   * @param server Where the journal of the vault is.
   * @param clock The shared clock.
   * @param options What makes this device different.
   * @returns The device, with its engine open.
   */
  static async start(
    server: FakeServer,
    clock: Clock,
    options: DeviceOptions,
  ): Promise<Device> {
    const device = new Device(server, clock, options);
    device.keys = await openVaultKeys(MASTER_KEY);
    await device.restart();
    return device;
  }

  /**
   * Open the engine again on the same local state, as after a restart.
   */
  async restart(): Promise<void> {
    await this.noted.catch(() => undefined);
    this.noted = Promise.resolve();
    const { name, skew = 0 } = this.options;
    this.engine = new SyncEngine({
      remote: this.server.connect((point) => this.hook?.(point, "remote")),
      state: await SyncState.load(this.store),
      vault: this.vault,
      keys: this.keys,
      device: { id: name.padEnd(16, "0").slice(0, 16), name },
      settings: this.settings,
      configDir: ".obsidian",
      version: "1.0.0",
      mobile: false,
      wholeLimit: this.options.wholeLimit ?? WHOLE_LIMIT,
      partSize: this.options.partSize ?? PART_SIZE,
      now: () => this.clock.now() + skew,
      random: (length) => this.random.bytes(length),
      onProgress: (progress) => {
        this.progress.push(progress);
      },
    });
  }

  /**
   * Lose the local state, as when the system purges the database.
   */
  async forget(): Promise<void> {
    this.store = new MemoryLocalStore();
    await this.restart();
  }

  /**
   * Run one cycle, five seconds after the last one.
   *
   * @returns The report of the cycle.
   */
  async cycle(): Promise<CycleReport> {
    this.clock.pass(5_000);
    await this.noted;
    return this.engine.cycle();
  }

  /**
   * Run cycles until the engine has nothing left to do.
   *
   * @returns The report of the last cycle.
   *
   * @throws {Error} When the engine never settles.
   */
  async sync(): Promise<CycleReport> {
    for (let turn = 0; turn < 60; turn++) {
      const report = await this.cycle();
      if (!report.again) {
        return report;
      }
    }
    throw new Error(`${this.options.name} never settles.`);
  }

  /**
   * Get the paths of the vault.
   *
   * @returns The paths, sorted.
   */
  paths(): string[] {
    return [...this.vault.snapshot().keys()].sort();
  }
}

/**
 * Synchronize devices until none of them has anything to do.
 *
 * @param devices The devices, in the order they run.
 * @param rounds The number of rounds.
 */
export async function settle(devices: Device[], rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    for (const device of devices) {
      await device.sync();
    }
  }
}
