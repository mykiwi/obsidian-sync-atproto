import type { Device } from "../helpers/device.js";
import { hashOf, type Removal } from "./model.js";
import type { Interrupt } from "./scenario.js";

/**
 * What a write in progress does to a path.
 */
export interface Writing {
  /**
   * The place of the file.
   */
  path: string;

  /**
   * The content that the engine replaces, or `null` for a new file.
   */
  before: string | null;

  /**
   * The content that the engine writes.
   */
  target: string;

  /**
   * Indicates if the file already lost its previous content.
   */
  started: boolean;
}

/**
 * A device with its user, and what is wrong around it.
 */
export class Actor {
  /**
   * The simulated device.
   */
  device!: Device;

  /**
   * Indicates if the server can be reached.
   */
  online = true;

  /**
   * Indicates if a cycle is running.
   */
  running = false;

  /**
   * Indicates if the app was killed in the middle of a cycle.
   */
  dead = false;

  /**
   * Indicates if the local state does not survive the end of the app.
   */
  purged = false;

  /**
   * The marks that came back from the trash since the last quiet cycle.
   */
  readonly fresh: Removal[] = [];

  /**
   * The events that wait for their point, in this cycle or a later one.
   */
  interrupts: Interrupt[] = [];

  /**
   * The write that the engine is doing.
   */
  writing: Writing | undefined;

  /**
   * The files that were left half written, by place.
   */
  readonly partial = new Map<string, Writing & { hash: string }>();

  /**
   * The places of the writes that were recorded when the app ended, whether they
   * had started or not.
   */
  readonly announced = new Set<string>();

  /**
   * The names that the shared folder lost behind Obsidian, until a quiet cycle
   * sees the last one.
   */
  readonly folders = new Set<string>();

  /**
   * The marks taken away by each deletion, by file of the trash.
   */
  readonly binned = new Map<object, Removal[]>();

  /**
   * The cycles that other devices run in the middle of the one of this device.
   */
  readonly nested: Promise<unknown>[] = [];

  /**
   * Create a new actor instance.
   *
   * @param name The name of the device.
   * @param ignoreCase Whether its disk ignores the case of the names.
   */
  constructor(
    readonly name: string,
    readonly ignoreCase: boolean,
  ) {}

  /**
   * Get the place that a path designates on this disk.
   *
   * @param path The path to look at.
   * @returns The path, without its case when the disk ignores it.
   */
  place(path: string): string {
    return this.ignoreCase ? path.toLowerCase() : path;
  }

  /**
   * Find what the engine left half written at a path.
   *
   * @param path The path to look at.
   * @returns The interrupted write, unless the file changed since.
   */
  halfWritten(path: string): Writing | undefined {
    const partial = this.partial.get(this.place(path));
    const bytes = this.device.vault.bytes(path);
    return partial && bytes && hashOf(bytes) === partial.hash
      ? partial
      : undefined;
  }
}
