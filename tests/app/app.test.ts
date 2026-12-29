import { describe, expect, test } from "vitest";
import { App } from "../../src/core/app/app.js";
import type { Preview } from "../../src/core/contracts.js";
import { UserError } from "../../src/core/app/model.js";
import {
  FakeAccount,
  FakePlatform,
  type FakePlatformOptions,
  Timers,
} from "../helpers/fake-platform.js";

/**
 * Start the plugin on a device.
 *
 * @param platform The device.
 * @returns The running plugin.
 */
async function launch(platform: FakePlatform): Promise<App> {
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
async function settle(app: App, timers: Timers): Promise<void> {
  for (let turn = 0; turn < 6; turn++) {
    timers.pass(5_000);
    await app.syncNow();
  }
}

/**
 * Create a vault from a device that is not signed in.
 *
 * @param platform The device.
 * @returns The plugin, the recovery key and the announced first
 *   synchronization.
 */
async function create(platform: FakePlatform): Promise<{
  app: App;
  recoveryKey: string;
  preview: Preview;
}> {
  const app = await launch(platform);
  await app.signIn("someone.test");
  await app.finishSignIn("link");
  const recoveryKey = app.generateRecoveryKey();
  app.setup.chooseNew("Notes", { recoveryKey });
  const preview = await app.setup.preview(() => undefined);
  await app.setup.start(platform.deviceName);
  await settle(app, platform.timers);
  return { app, recoveryKey, preview };
}

/**
 * Join the only vault of the account from a new device.
 *
 * @param account Where the vault is.
 * @param secret What opens the vault.
 * @param options What makes the device different.
 * @returns The device and its plugin.
 */
async function join(
  account: FakeAccount,
  secret: string,
  options: FakePlatformOptions,
): Promise<{ platform: FakePlatform; app: App; preview: Preview }> {
  const platform = new FakePlatform(account, options);
  platform.vault.put("local.md", "written on the second device");
  const app = await launch(platform);
  await app.finishSignIn("link");
  const [vault] = await app.setup.listVaults();
  await app.setup.chooseVault(vault!.uri, secret);
  const preview = await app.setup.preview(() => undefined);
  await app.setup.start(platform.deviceName);
  await settle(app, platform.timers);
  return { platform, app, preview };
}

describe("setup", () => {
  test("a vault is created, then joined by another device", async () => {
    const account = new FakeAccount();
    const timers = new Timers();
    const laptop = new FakePlatform(account, { timers });
    laptop.vault.put("a.md", "first note");
    const first = await create(laptop);

    expect(first.preview).toMatchObject({ send: 1, receive: 0 });
    expect(first.app.status().activity.kind).toBe("synced");
    expect(first.app.vaultName()).toBe("Notes");
    expect(first.app.account()).toBe("someone.test");

    const { app, platform, preview } = await join(account, first.recoveryKey, {
      name: "Phone",
      timers,
      mobile: true,
    });
    expect(preview).toMatchObject({ send: 1, receive: 1 });
    expect(app.vaultName()).toBe("Notes");
    expect(platform.vault.text("a.md")).toBe("first note");

    await settle(first.app, timers);
    expect(laptop.vault.text("local.md")).toBe("written on the second device");
  });

  test("nothing exists on the server before the start", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("a.md", "note");
    const app = await launch(platform);
    await app.finishSignIn("link");
    app.setup.chooseNew("Notes", { recoveryKey: app.generateRecoveryKey() });
    await app.setup.preview(() => undefined);
    await app.setup.cancel();

    expect(account.vaults.size).toBe(0);
    expect(platform.secrets.size).toBe(0);
    expect(app.status().activity.kind).toBe("not-set-up");
    await expect(app.setup.start("Laptop")).rejects.toThrow(UserError);
  });

  test("a creation whose answer was lost does not leave two vaults", async () => {
    const account = new FakeAccount();
    account.loseNextCreation = new Error("The answer was lost.");
    const platform = new FakePlatform(account);
    platform.vault.put("a.md", "note");
    const app = await launch(platform);
    await app.finishSignIn("link");
    app.setup.chooseNew("Notes", { recoveryKey: app.generateRecoveryKey() });
    await expect(app.setup.start("Laptop")).rejects.toThrow("lost");
    await app.setup.start("Laptop");
    await settle(app, platform.timers);

    expect(account.vaults.size).toBe(1);
    expect(app.status().activity.kind).toBe("synced");
  });

  test("a wrong secret does not open a vault", async () => {
    const account = new FakeAccount();
    const { app } = await create(new FakePlatform(account));
    const [vault] = await app.setup.listVaults();
    const other = await launch(new FakePlatform(account, { name: "Phone" }));
    await other.finishSignIn("link");

    await expect(
      other.setup.chooseVault(vault!.uri, other.generateRecoveryKey()),
    ).rejects.toThrow(UserError);
    expect(vault).toMatchObject({ state: "ready" });
    expect(vault!.createdAt).toBe(Date.UTC(2026, 0, 15, 9, 30));
  });
});

describe("life of a device", () => {
  test("a restart needs neither the secret nor a sign-in", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("a.md", "note");
    const { app } = await create(platform);
    await app.stop();
    platform.vault.put("b.md", "written while closed");

    const again = await launch(platform);
    await settle(again, platform.timers);
    expect(again.status().activity.kind).toBe("synced");
    expect(again.fileHistory("b.md")).toHaveLength(1);
  });

  test("a start without network goes on when the network comes back", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("a.md", "note");
    const { app } = await create(platform);
    await app.stop();
    account.offline = true;

    const again = await launch(platform);
    await again.syncNow();
    expect(again.status().activity.kind).toBe("offline");
    // What this device already knows can be read without network.
    expect(again.fileHistory("a.md")).toHaveLength(1);

    account.offline = false;
    await settle(again, platform.timers);
    expect(again.status().activity.kind).toBe("synced");
  });

  test("an ended session asks to sign in, and loses nothing", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("a.md", "note");
    const { app } = await create(platform);
    platform.gateway.isOpen = false;
    platform.vault.put("a.md", "changed");
    await settle(app, platform.timers);
    expect(app.status().activity.kind).toBe("signed-out");

    await app.signIn("ignored");
    expect(platform.gateway.begun).toEqual(["someone.test", account.did]);
    await app.finishSignIn("link");
    await settle(app, platform.timers);
    expect(app.status().activity.kind).toBe("synced");
    expect(app.fileHistory("a.md")).toHaveLength(2);
  });

  test("a deletion made while the vault is locked is not forgotten", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("a.md", "note");
    platform.vault.put("b.md", "other");
    const { app, recoveryKey } = await create(platform);
    await app.lock(recoveryKey);
    expect(app.status().activity.kind).toBe("locked");
    expect([...platform.secrets.values()].join("")).toBe("");
    expect(app.fileHistory("a.md")).toEqual([]);

    platform.vault.delete("a.md");
    await app.stop();
    const again = await launch(platform);
    expect(again.status().activity.kind).toBe("locked");
    await again.unlock(recoveryKey);
    await settle(again, platform.timers);
    expect(again.deletedFiles().map(({ path }) => path)).toEqual(["a.md"]);
  });

  test("a wrong secret does not lock the device", async () => {
    const platform = new FakePlatform(new FakeAccount());
    platform.vault.put("a.md", "note");
    const { app } = await create(platform);
    await expect(app.lock(app.generateRecoveryKey())).rejects.toThrow(
      UserError,
    );
    expect(app.status().activity.kind).toBe("synced");
  });

  test("a disconnected device keeps its notes and nothing else", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("a.md", "note");
    const { app } = await create(platform);
    await app.disconnect();

    expect(platform.vault.text("a.md")).toBe("note");
    expect([...platform.secrets.values()].join("")).toBe("");
    expect([...platform.values.keys()]).toEqual(["atproto-device"]);
    for (const store of platform.stores.values()) {
      expect((await store.readAll("commits")).size).toBe(0);
    }
    expect(app.status().activity.kind).toBe("not-set-up");
    expect(app.account()).toBeNull();
  });
});

describe("actions", () => {
  test("an old version comes back, or is copied next to its file", async () => {
    const platform = new FakePlatform(new FakeAccount());
    platform.vault.put("a.md", "first");
    const { app } = await create(platform);
    platform.vault.put("a.md", "second");
    await settle(app, platform.timers);
    const [, first] = app.fileHistory("a.md");

    const copy = await app.saveCopy(first!);
    expect(platform.vault.text(copy)).toBe("first");
    expect(platform.vault.text("a.md")).toBe("second");
    await app.restore([first!]);
    await settle(app, platform.timers);
    expect(platform.vault.text("a.md")).toBe("first");
  });

  test("a resync finds the same vault again", async () => {
    const platform = new FakePlatform(new FakeAccount());
    platform.vault.put("a.md", "note");
    const { app } = await create(platform);
    const before = app.storage()!;
    await app.resync();
    await settle(app, platform.timers);
    expect(app.storage()).not.toBe(before);
    expect(app.storage()!.root).toEqual(before.root);
    expect(app.status()).toEqual({
      activity: {
        kind: "synced",
        at: expect.any(Number) as number,
        pending: false,
      },
      deletions: 0,
      conflicts: 0,
      problems: 0,
      requests: 0,
      signInNeeded: false,
    });
  });

  test("a resync without network leaves nothing to measure", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("a.md", "note");
    const { app } = await create(platform);
    account.offline = true;
    await app.resync();
    await settle(app, platform.timers);
    // The history is on the server: this is not an empty vault.
    expect(app.status().activity.kind).toBe("offline");
    expect(app.storage()!.root.files).toBe(0);
    account.offline = false;
    await settle(app, platform.timers);
    expect(app.storage()!.root.files).toBe(1);
  });

  test("the keys can be listed and replaced", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("a.md", "note");
    const { app, recoveryKey } = await create(platform);
    const next = app.generateRecoveryKey();
    await app.changeRecoveryKey(next);
    expect(await app.keys()).toMatchObject([{ kind: "recovery-key" }]);
    await expect(app.lock(recoveryKey)).rejects.toThrow(UserError);
    expect(app.storage()!.root.files).toBe(1);
    await app.lock(next);
    expect(app.status().activity.kind).toBe("locked");
    expect(app.storage()).toBeNull();
  });

  test("the report for a bug names nothing of the user", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account, { name: "Someone's laptop" });
    platform.vault.put("Secret plans.md", "note");
    const { app, recoveryKey } = await create(platform);
    const report = app.debugInfo();
    for (const text of [
      "Secret",
      "laptop",
      "Notes",
      account.did,
      account.handle,
      recoveryKey,
      [...platform.secrets.values()][0]!,
      [...account.vaults.keys()][0]!,
    ]) {
      expect(report).not.toContain(text);
    }
    expect(report).toContain("Versions: 1");
  });
});
