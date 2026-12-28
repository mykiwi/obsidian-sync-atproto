import { describe, expect, test } from "vitest";
import type { App } from "../../src/core/app/app.js";
import type { KeyringRecord } from "../../src/core/format/keyring.js";
import { UserError } from "../../src/core/app/model.js";
import {
  createVault,
  FakeAccount,
  FakePlatform,
  joinVault,
  launch,
  settle,
  Timers,
} from "../helpers/fake-platform.js";
import type { FakeServer } from "../helpers/fake-remote.js";

/**
 * A device with a synchronized vault, and its server.
 */
interface Scene {
  /**
   * The account that owns the vault.
   */
  account: FakeAccount;

  /**
   * The device.
   */
  platform: FakePlatform;

  /**
   * The plugin of the device.
   */
  app: App;

  /**
   * The server of the vault.
   */
  server: FakeServer;

  /**
   * What opens the vault.
   */
  recoveryKey: string;
}

/**
 * Create a vault with one note.
 *
 * @returns The device and the server, at rest.
 */
async function scene(): Promise<Scene> {
  const account = new FakeAccount();
  const platform = new FakePlatform(account);
  platform.vault.put("a.md", "note");
  const { app, recoveryKey } = await createVault(platform);
  const [server] = account.vaults.values();
  return { account, platform, app, server: server!, recoveryKey };
}

/**
 * Read the key record that a server has.
 *
 * @param server The server of the vault.
 * @returns What every device receives, not verified.
 */
async function recordOf(server: FakeServer): Promise<KeyringRecord> {
  const stored = await server.connect().getKeyring();
  return stored!.record;
}

/**
 * Put a key record on a server, whatever it holds.
 *
 * @param server The server of the vault.
 * @param record The record to show from now on.
 */
async function plant(server: FakeServer, record: KeyringRecord): Promise<void> {
  // A generation that nobody left yet, so that the server accepts it.
  await server.connect().replaceKeyring(record, 700);
}

/**
 * Make a key record whose metadata are damaged.
 *
 * @param record The record to copy.
 * @returns The copy, with one byte changed.
 */
function withDamagedInfo(record: KeyringRecord): KeyringRecord {
  const info = record.info.slice();
  info[info.length - 1]! ^= 1;
  return { ...record, info };
}

describe("a key record that changed on the server", () => {
  /**
   * What may happen to the record, once the device replaced its keys.
   */
  const damages: [
    string,
    (server: FakeServer, first: KeyringRecord) => Promise<void> | void,
  ][] = [
    ["deleted", (server) => server.deleteRecord("keyring", "self")],
    ["lost by the host", (server) => server.dropRecord("keyring", "self")],
    [
      "altered",
      async (server) => {
        await plant(server, withDamagedInfo(await recordOf(server)));
      },
    ],
    [
      "with another slot",
      async (server) => {
        const record = await recordOf(server);
        await plant(server, {
          ...record,
          slots: [...record.slots, record.slots[0]!],
        });
      },
    ],
    [
      "of a previous generation",
      async (server, first) => {
        await plant(server, first);
      },
    ],
  ];

  for (const [name, damage] of damages) {
    test(`${name}: the user is told, and the repair works for everyone`, async () => {
      const { account, platform, app, server } = await scene();
      const first = await recordOf(server);
      const current = app.generateRecoveryKey();
      await app.changeRecoveryKey(current);
      await settle(app, platform.timers);
      expect(app.status().activity.kind).toBe("synced");

      await damage(server, first);
      platform.vault.put("a.md", "written meanwhile");
      await settle(app, platform.timers);
      expect(app.status().activity.kind).toBe("keyring-damaged");
      expect(app.debugInfo()).not.toContain("Key record: ok");
      // The notes do not depend on the record: they go on.
      expect(app.fileHistory("a.md")).toHaveLength(2);
      // Nothing is repaired without asking.
      await expect(app.lock(current)).rejects.toThrow(UserError);
      await expect(
        app.changeRecoveryKey(app.generateRecoveryKey()),
      ).rejects.toThrow(UserError);
      expect(app.fileHistory("a.md")).toHaveLength(2);

      // A restart does not hide the problem.
      await app.stop();
      const again = await launch(platform);
      await settle(again, platform.timers);
      expect(again.status().activity.kind).toBe("keyring-damaged");

      await again.repairKeyring();
      expect(again.status().activity.kind).toBe("synced");
      await settle(again, platform.timers);
      expect(again.status().activity.kind).toBe("synced");
      const phone = new FakePlatform(account, {
        name: "Phone",
        timers: platform.timers,
      });
      const other = await joinVault(phone, current);
      expect(phone.vault.text("a.md")).toBe("written meanwhile");
      await again.stop();
      await other.app.stop();
    });
  }

  test("the current secret still unlocks when the server went back", async () => {
    const { platform, app, server, recoveryKey } = await scene();
    const first = await recordOf(server);
    const current = app.generateRecoveryKey();
    await app.changeRecoveryKey(current);
    await app.lock(current);
    await plant(server, first);
    await expect(app.unlock(app.generateRecoveryKey())).rejects.toThrow(
      UserError,
    );
    await app.unlock(current);
    await settle(app, platform.timers);
    expect(app.status().activity.kind).toBe("keyring-damaged");
    await app.repairKeyring();
    // The secret that was replaced does not come back with the repair.
    await expect(app.lock(recoveryKey)).rejects.toThrow(UserError);
    await app.lock(current);
    await app.stop();
  });

  test("a new device refuses a damaged record", async () => {
    const { account, app, platform, server, recoveryKey } = await scene();
    await plant(server, withDamagedInfo(await recordOf(server)));
    const phone = new FakePlatform(account, {
      name: "Phone",
      timers: platform.timers,
    });
    await expect(joinVault(phone, recoveryKey)).rejects.toThrow("damaged");
    expect(phone.secrets.size).toBe(0);
    await app.stop();
  });

  test("a vault without its record is shown as damaged, never used again", async () => {
    const { account, app, server, recoveryKey } = await scene();
    server.deleteRecord("keyring", "self");
    const phone = new FakePlatform(account, { name: "Phone" });
    const other = await launch(phone);
    await other.finishSignIn("link");
    const [vault] = await other.setup.listVaults();
    expect(vault!.state).toBe("damaged");
    await expect(
      other.setup.chooseVault(vault!.uri, recoveryKey),
    ).rejects.toThrow(UserError);
    other.setup.chooseNew("Second", {
      recoveryKey: other.generateRecoveryKey(),
    });
    await other.setup.start("Phone");
    expect(account.vaults.size).toBe(2);
    await app.stop();
    await other.stop();
  });

  test("a change made by another device is accepted without a word", async () => {
    const { account, app, platform, recoveryKey } = await scene();
    const { timers } = platform;
    const phone = new FakePlatform(account, { name: "Phone", timers });
    const other = await joinVault(phone, recoveryKey);
    const next = app.generateRecoveryKey();
    await app.changeRecoveryKey(next);
    await settle(other.app, timers);
    expect(other.app.status().activity.kind).toBe("synced");
    expect(phone.notices).toEqual([]);
    // The device now knows the new record, so it can prove a return in time.
    await other.app.lock(next);
    expect(other.app.status().activity.kind).toBe("locked");
    await app.stop();
    await other.app.stop();
  });
});

describe("the key record of another vault", () => {
  /**
   * Put the key record of another vault on the server of a device.
   *
   * @param target The device that expects its own record.
   */
  async function replaceVault(target: Scene): Promise<void> {
    const other = await scene();
    // The generator of the devices gives both vaults their own master key.
    await plant(target.server, await recordOf(other.server));
    await other.app.stop();
  }

  test("everything stops, and nothing is repaired", async () => {
    const one = await scene();
    await replaceVault(one);
    await one.app.syncNow();
    expect(one.app.status().activity).toEqual({
      kind: "stopped",
      reason: "other-key",
    });
    await expect(one.app.repairKeyring()).rejects.toThrow("another vault");
    expect(one.platform.timers.planned).toBe(0);
    expect(one.platform.vault.text("a.md")).toBe("note");
    await one.app.stop();
  });

  test("asking for a synchronization again does not hide it", async () => {
    const one = await scene();
    await replaceVault(one);
    await one.app.syncNow();
    expect(one.app.status().activity.kind).toBe("stopped");
    const { writes } = one.server;
    one.platform.vault.put("a.md", "must not leave");
    await one.app.syncNow();
    await one.app.syncNow();
    expect(one.app.status().activity).toEqual({
      kind: "stopped",
      reason: "other-key",
    });
    expect(one.server.writes).toBe(writes);
    await one.app.stop();
  });

  test("a change found together with the record does not leave", async () => {
    const one = await scene();
    await replaceVault(one);
    const { writes } = one.server;
    one.platform.vault.put("a.md", "must not leave");
    await one.app.syncNow();
    expect(one.app.status().activity.kind).toBe("stopped");
    expect(one.server.writes).toBe(writes);
    await one.app.stop();
  });

  test("the device can be disconnected, and the notes stay", async () => {
    const one = await scene();
    await replaceVault(one);
    await settle(one.app, one.platform.timers);
    await one.app.disconnect();
    expect(one.app.status().activity.kind).toBe("not-set-up");
    expect(one.platform.vault.text("a.md")).toBe("note");
    await one.app.stop();
  });

  test("an unlock is refused", async () => {
    const one = await scene();
    await one.app.lock(null);
    await replaceVault(one);
    await expect(one.app.unlock(one.recoveryKey)).rejects.toThrow(
      "another vault",
    );
    expect(one.app.status().activity.kind).toBe("locked");
    await one.app.stop();
  });
});

describe("the clock of the changes", () => {
  test("the keys carry the date of their creation", async () => {
    const timers = new Timers();
    const platform = new FakePlatform(new FakeAccount(), { timers });
    platform.vault.put("a.md", "note");
    const created = timers.now();
    const { app } = await createVault(platform);
    expect(await app.keys()).toEqual([
      { kind: "recovery-key", label: "Recovery key", createdAt: created },
    ]);
    timers.pass(60_000);
    await app.changeRecoveryKey(app.generateRecoveryKey());
    expect((await app.keys())[0]!.createdAt).toBe(timers.now());
    await app.stop();
  });
});
