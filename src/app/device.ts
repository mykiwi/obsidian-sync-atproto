import { hex } from "../core/crypto/bytes.js";
import type { Platform } from "./platform.js";

/**
 * The account that signed in on this device.
 */
export interface Account {
  /**
   * The permanent identifier.
   */
  did: string;

  /**
   * The public name, when it is known.
   */
  handle: string | null;
}

/**
 * The vault that this device synchronizes.
 */
export interface Link {
  /**
   * The account that owns the vault.
   */
  did: string;

  /**
   * The public name of this account, kept after a sign-out.
   */
  handle?: string | null;

  /**
   * The address of the vault.
   */
  uri: string;

  /**
   * The identifier of its master key, in hex.
   */
  keyId: string;

  /**
   * The name of the vault.
   */
  name: string;

  /**
   * The name of the local state.
   */
  store: string;
}

/**
 * The values that belong to this device, and never travel with the vault.
 */
interface DeviceValues {
  /**
   * The identity that this device writes in its commits.
   */
  device: { id: string; name: string };

  /**
   * The account that signed in, absent after a sign-out.
   */
  account: Account;

  /**
   * The vault that this device synchronizes.
   */
  link: Link;

  /**
   * The local state of a setup that is not finished. Without the address of a
   * vault, nothing can use it again: it waits to be deleted.
   */
  draft: { uri: string | null; store: string };

  /**
   * The identifiers of the master keys that the secret storage holds.
   */
  keys: string[];

  /**
   * The name of the place of the sessions.
   */
  sessions: string;

  /**
   * Indicates if the user locked this device.
   */
  locked: boolean;
}

/**
 * What this device remembers outside of its databases.
 */
export class DeviceMemory {
  /**
   * Create a new device memory instance.
   *
   * @param platform The place of the values.
   */
  constructor(private readonly platform: Platform) {}

  /**
   * Get a value.
   *
   * @param name The name of the value.
   * @returns The value, or `null` when there is none.
   */
  get<K extends keyof DeviceValues>(name: K): DeviceValues[K] | null {
    return (this.platform.loadLocal(`atproto-${name}`) ?? null) as
      | DeviceValues[K]
      | null;
  }

  /**
   * Keep a value, or forget it with `null`.
   *
   * @param name The name of the value.
   * @param value The new value.
   */
  set<K extends keyof DeviceValues>(
    name: K,
    value: DeviceValues[K] | null,
  ): void {
    this.platform.saveLocal(`atproto-${name}`, value);
  }

  /**
   * Get the identity of this device, created at the first call.
   *
   * @returns The identifier and the name.
   */
  identity(): DeviceValues["device"] {
    const known = this.get("device");
    if (known) {
      return known;
    }
    const created = {
      id: hex(this.platform.random(8)),
      name: this.platform.deviceName,
    };
    this.set("device", created);
    return created;
  }

  /**
   * Get the name of the place of the sessions, created at the first call.
   *
   * @returns A name that no other vault of this computer uses.
   */
  sessions(): string {
    const known = this.get("sessions");
    if (known) {
      return known;
    }
    const created = this.newName("sessions");
    this.set("sessions", created);
    return created;
  }

  /**
   * Create a name for a database.
   *
   * @param kind What the database holds.
   * @returns A name that no other vault of this computer uses.
   */
  newName(kind: string): string {
    return `atproto-${kind}-${hex(this.platform.random(8))}`;
  }

  /**
   * Delete a local state that nothing uses anymore.
   *
   * One that resists becomes a draft without a vault, so that the next setup
   * or the next disconnection tries again.
   *
   * @param name The name of the local state.
   * @returns Whether it is deleted.
   */
  async deleteStore(name: string): Promise<boolean> {
    try {
      await (await this.platform.openStore(name)).destroy();
      return true;
    } catch {
      this.set("draft", { uri: null, store: name });
      return false;
    }
  }

  /**
   * Forget everything but the draft, whose local state has to be deleted.
   */
  clear(): void {
    const names = [
      "device",
      "account",
      "link",
      "keys",
      "sessions",
      "locked",
    ] as const;
    for (const name of names) {
      this.set(name, null);
    }
  }
}
