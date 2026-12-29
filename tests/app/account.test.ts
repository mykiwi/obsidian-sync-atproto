import { describe, expect, test } from "vitest";
import type { App } from "../../src/core/app/app.js";
import type { Link } from "../../src/core/app/device.js";
import type { Session } from "../../src/core/app/platform.js";
import { SignInError } from "../../src/core/auth/session.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import { UserError } from "../../src/core/app/model.js";
import {
  createVault,
  FakeAccount,
  FakeGateway,
  FakePlatform,
  joinVault,
  launch,
  quiet,
  settle,
  Timers,
} from "../helpers/fake-platform.js";
import type { FakeServer } from "../helpers/fake-remote.js";

/**
 * Create a vault with one note.
 *
 * @param account The account that will own the vault.
 * @returns The device, its plugin and the server.
 */
async function scene(account = new FakeAccount()): Promise<{
  account: FakeAccount;
  platform: FakePlatform;
  app: App;
  server: FakeServer;
  recoveryKey: string;
}> {
  const platform = new FakePlatform(account);
  platform.vault.put("a.md", "note");
  const { app, recoveryKey } = await createVault(platform);
  const [server] = account.vaults.values();
  return { account, platform, app, server: server!, recoveryKey };
}

/**
 * Make the next sign-in of a device end on another account, with the check
 * that the real sign-in makes.
 *
 * @param platform The device.
 * @param account The account that the user signs in to.
 * @returns The linked accounts that the plugin announced.
 */
function signInAs(
  platform: FakePlatform,
  account: FakeAccount,
): (string | null)[] {
  const asked: (string | null)[] = [];
  Object.assign(platform.gateway, {
    finish: async (_: unknown, linked: string | null): Promise<Session> => {
      asked.push(linked);
      if (linked !== null && linked !== account.did) {
        throw new SignInError("other-account", { expected: linked });
      }
      platform.gateway.isOpen = true;
      const session = await new FakeGateway(account).finish();
      return session;
    },
  });
  return asked;
}

/**
 * Make the next sign-in of a device wait for the server.
 *
 * @param platform The device.
 * @param wait The answer that does not come.
 * @returns The function that lets the sign-in go on.
 */
function holdSignIn(
  platform: FakePlatform,
  wait: "the session" | "the name of the account",
): () => void {
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { gateway } = platform;
  const { handle } = gateway.account;
  Object.assign(gateway, {
    finish: async (): Promise<Session> => {
      if (wait === "the session") {
        await gate;
      }
      const session = await FakeGateway.prototype.finish.call(gateway);
      return {
        ...session,
        handle: async () => {
          await gate;
          return handle;
        },
      };
    },
  });
  return release;
}

describe("sign out", () => {
  test("the session ends, and the key, the link and the history stay", async () => {
    const { platform, app, server } = await scene();
    const secrets = [...platform.secrets];
    await app.signOut();
    expect(platform.gateway.isOpen).toBe(false);
    expect(app.account()).toBeNull();
    expect(app.status().activity.kind).toBe("signed-out");
    expect([...platform.secrets]).toEqual(secrets);
    expect(app.vaultName()).toBe("Notes");
    expect(app.fileHistory("a.md")).toHaveLength(1);
    // Nothing tries again until the user signs in.
    const requests = server.requests.length;
    platform.vault.put("a.md", "written while signed out");
    app.changed(false);
    app.flush();
    await app.wake();
    platform.timers.pass(3_600_000);
    expect(server.requests).toHaveLength(requests);
    expect(platform.timers.planned).toBe(0);
    await app.stop();

    const again = await launch(platform);
    expect(again.status().activity.kind).toBe("signed-out");
    await again.signIn("");
    await again.finishSignIn("link");
    await settle(again, platform.timers);
    expect(again.status().activity.kind).toBe("synced");
    expect(again.fileHistory("a.md")).toHaveLength(2);
    await again.stop();
  });

  test("a sign-out during a cycle ends after it, and nothing follows", async () => {
    const { account, platform, app, server } = await scene();
    const done: Promise<void>[] = [];
    account.hook = ({ method, when }) => {
      if (method === "getHead" && when === "before" && done.length === 0) {
        done.push(app.signOut());
      }
    };
    platform.vault.put("a.md", "changed");
    await app.syncNow();
    await Promise.all(done);
    expect(done).toHaveLength(1);
    account.hook = undefined;
    const requests = server.requests.length;
    platform.timers.pass(3_600_000);
    await app.syncNow();
    expect(app.status().activity.kind).toBe("signed-out");
    expect(server.requests).toHaveLength(requests);
    await app.stop();
  });

  test("an unlock without a session asks to sign in", async () => {
    const { app, platform, recoveryKey } = await scene();
    await app.lock(recoveryKey);
    await app.signOut();
    await expect(app.unlock(recoveryKey)).rejects.toThrow("Sign in again");
    await app.finishSignIn("link");
    await app.unlock(recoveryKey);
    await settle(app, platform.timers);
    expect(app.status().activity.kind).toBe("synced");
    await app.stop();
  });

  test("the secrets cannot change without a session", async () => {
    const { app } = await scene();
    await app.signOut();
    await expect(
      app.changeRecoveryKey(app.generateRecoveryKey()),
    ).rejects.toThrow(UserError);
    await expect(app.repairKeyring()).rejects.toThrow(UserError);
    expect(await app.keys()).toHaveLength(1);
    await app.stop();
  });
});

describe("sign in", () => {
  test("another account is refused, and nothing changes", async () => {
    const { account, platform, app, server } = await scene();
    const other = new FakeAccount("did:plc:other", "other.test");
    const asked = signInAs(platform, other);
    const values = [...platform.values];
    const { writes } = server;
    await expect(app.finishSignIn("link")).rejects.toThrow(
      "another account than the one of this vault",
    );
    expect(asked).toEqual([account.did]);
    expect([...platform.values]).toEqual(values);
    expect(app.account()).toBe(account.handle);
    await settle(app, platform.timers);
    expect(app.status().activity.kind).toBe("synced");
    expect(server.writes).toBe(writes);
    expect(other.vaults.size).toBe(0);
    await app.stop();
  });

  test("another account is refused after a sign-out too", async () => {
    const { platform, app, account } = await scene();
    await app.signOut();
    const other = new FakeAccount("did:plc:other", "other.test");
    const asked = signInAs(platform, other);
    await expect(app.finishSignIn("link")).rejects.toThrow(UserError);
    expect(asked).toEqual([account.did]);
    expect(app.account()).toBeNull();
    expect(app.status().activity.kind).toBe("signed-out");
    await app.stop();
  });

  test("after a disconnection, another account can be used", async () => {
    const { platform, app } = await scene();
    await app.disconnect();
    const other = new FakeAccount("did:plc:other", "other.test");
    const asked = signInAs(platform, other);
    await app.signIn("other.test");
    expect(platform.gateway.begun).toEqual(["other.test"]);
    await app.finishSignIn("link");
    expect(asked).toEqual([null]);
    expect(app.account()).toBe("other.test");
    app.setup.chooseNew("Second", { recoveryKey: app.generateRecoveryKey() });
    await app.setup.start("Laptop");
    expect(other.vaults.size).toBe(1);
    await app.stop();
  });

  test("a disconnection deletes the files that were being received", async () => {
    const { platform, app } = await scene();
    const { partials } = platform.vault;
    await partials.append("film", new Uint8Array(9));
    await app.disconnect();
    expect(await partials.list()).toEqual([]);
    await app.stop();
  });

  /**
   * The ways to end a session.
   */
  const ends: [string, (app: App) => Promise<void>][] = [
    ["a sign-out", (app) => app.signOut()],
    ["a disconnection", (app) => app.disconnect()],
  ];

  /**
   * The answers of the server that a sign-in waits for.
   */
  const waits = ["the session", "the name of the account"] as const;

  for (const [end, leave] of ends) {
    for (const wait of waits) {
      test(`${end} while a sign-in waits for ${wait} wins`, async () => {
        const { platform, app } = await scene();
        await app.signOut();
        const release = holdSignIn(platform, wait);
        const signedIn = app.finishSignIn("link").then(
          () => "signed in",
          (error: unknown) => error,
        );
        await quiet(app);
        await leave(app);
        const values = [...platform.values];
        release();
        const failure = await signedIn;
        expect(failure).toBeInstanceOf(UserError);
        expect((failure as Error).message).toBe("Sign-in was cancelled.");
        await quiet(app);
        expect([...platform.values]).toEqual(values);
        expect(app.account()).toBeNull();
        await app.stop();
      });
    }
  }

  test("a resync while a sign-in ends keeps its new state", async () => {
    const { platform, app } = await scene();
    await app.signOut();
    const release = holdSignIn(platform, "the name of the account");
    const signedIn = app.finishSignIn("link");
    await quiet(app);
    await app.resync();
    const { store } = platform.loadLocal("atproto-link") as Link;
    release();
    await signedIn;
    await settle(app, platform.timers);
    expect(platform.loadLocal("atproto-link")).toMatchObject({ store });
    await app.stop();

    platform.vault.put("a.md", "edited while closed");
    const again = await launch(platform);
    expect(again.fileHistory("a.md")).toHaveLength(1);
    await settle(again, platform.timers);
    expect(again.conflicts()).toEqual([]);
    expect(again.fileHistory("a.md")).toHaveLength(2);
    await again.stop();
  });

  test("a cancelled sign-in shows its reason, and changes nothing", async () => {
    const platform = new FakePlatform(new FakeAccount());
    Object.assign(platform.gateway, {
      finish: () => Promise.reject(new SignInError("cancelled")),
    });
    const app = await launch(platform);
    const refusal = app.finishSignIn({ error: "access_denied" });
    await expect(refusal).rejects.toThrow("Sign-in was cancelled.");
    await expect(refusal).rejects.toBeInstanceOf(UserError);
    expect(app.account()).toBeNull();
    expect(platform.values.has("atproto-account")).toBe(false);
    await app.stop();
  });
});

describe("disconnect", () => {
  test("it works without network, and leaves nothing running", async () => {
    const { account, platform, app, server } = await scene();
    account.offline = true;
    await app.syncNow();
    await app.disconnect();
    expect(app.status().activity.kind).toBe("not-set-up");
    expect(app.vaultName()).toBeNull();
    expect(app.storage()).toBeNull();
    expect(platform.vault.text("a.md")).toBe("note");
    expect([...platform.secrets.values()].join("")).toBe("");
    expect(platform.timers.planned).toBe(0);
    expect(server.requests.length).toBeGreaterThan(0);
    // The vault is still on the server, for the other devices.
    expect((await server.connect().listKeys("commit")).items).toHaveLength(1);
    await app.stop();
  });

  test("a locked device can be disconnected", async () => {
    const { platform, app, recoveryKey } = await scene();
    await app.lock(recoveryKey);
    await app.disconnect();
    expect([...platform.values.keys()]).toEqual(["atproto-device"]);
    expect(app.status().activity.kind).toBe("not-set-up");
    await app.stop();
  });

  test("the same vault can be joined again, without any duplicate", async () => {
    const { platform, app, recoveryKey } = await scene();
    await app.disconnect();
    await app.stop();
    platform.vault.put("a.md", "changed while disconnected");
    const { app: again, preview } = await joinVault(platform, recoveryKey);
    // Nobody can tell which side is the most recent: both are kept.
    expect(preview).toMatchObject({ both: 1 });
    const texts = [...platform.vault.snapshot().keys()].map((path) =>
      platform.vault.text(path),
    );
    expect(texts.sort()).toEqual(["changed while disconnected", "note"]);
    expect(again.conflicts()).toHaveLength(1);
    await again.stop();
  });

  test("the files that did not leave are counted first", async () => {
    const { account, platform, app } = await scene();
    expect(await app.unsent()).toBe(0);
    account.offline = true;
    platform.vault.put("a.md", "changed");
    platform.vault.put("b.md", "new");
    expect(await app.unsent()).toBe(2);
    account.offline = false;
    expect(await app.unsent()).toBe(0);
    await app.stop();
  });
});

describe("a history that the server lost", () => {
  test("everything stops, then a resync sends the lost files again", async () => {
    const { platform, app, server } = await scene();
    platform.vault.put("b.md", "second note");
    await settle(app, platform.timers);
    const [last] = app.fileHistory("b.md");
    server.dropRecord("commit", last!.commit);
    await app.syncNow();
    expect(app.status().activity).toEqual({
      kind: "stopped",
      reason: "history-lost",
    });
    expect(platform.vault.text("b.md")).toBe("second note");
    expect(platform.timers.planned).toBe(0);

    // The reason survives a restart in the middle of the resync.
    await app.stop();
    const again = await launch(platform);
    await again.syncNow();
    expect(again.status().activity.kind).toBe("stopped");
    await again.resync();
    await settle(again, platform.timers);
    expect(again.status().activity.kind).toBe("synced");
    expect(platform.vault.text("a.md")).toBe("note");
    expect(platform.vault.text("b.md")).toBe("second note");
    expect(again.fileHistory("b.md")).toHaveLength(1);
    expect(again.conflicts()).toEqual([]);
    await again.stop();
  });

  test("an account restored from an old copy gets the local contents back", async () => {
    const { account, platform, app, server, recoveryKey } = await scene();
    const restore = server.backup();
    platform.vault.put("a.md", "the last words");
    platform.vault.put("b.md", "second note");
    await settle(app, platform.timers);
    restore();
    await app.syncNow();
    expect(app.status().activity).toMatchObject({ reason: "history-lost" });

    // The application is closed before the first cycle ends.
    server.failNext(new RemoteError("offline", "NoNetwork"), "getHead");
    await app.resync();
    await app.stop();
    const again = await launch(platform);
    await settle(again, platform.timers);
    expect(again.status().activity.kind).toBe("synced");
    // The disk is more recent than the server: it keeps the path.
    expect(platform.vault.text("a.md")).toBe("the last words");
    expect(platform.vault.text("b.md")).toBe("second note");
    const phone = new FakePlatform(account, {
      name: "Phone",
      timers: platform.timers,
    });
    const other = await joinVault(phone, recoveryKey);
    expect(phone.vault.snapshot()).toEqual(platform.vault.snapshot());
    expect(phone.vault.text("a.md")).toBe("the last words");
    await other.app.stop();
    await again.stop();
  });

  test("a vault deleted on the server stops everything, and removes no note", async () => {
    const { platform, app, server } = await scene();
    server.deleteSpace();
    await app.syncNow();
    expect(app.status().activity).toEqual({
      kind: "stopped",
      reason: "vault-missing",
    });
    expect(platform.vault.text("a.md")).toBe("note");
    await app.disconnect();
    expect(app.status().activity.kind).toBe("not-set-up");
    await app.stop();
  });

  test("an unavailable account shows its reason, and can be tried again", async () => {
    const { app, server, platform } = await scene();
    server.failNext(
      new RemoteError("stopped", "AccountTakedown", {
        status: 400,
        reason: "account-unavailable",
      }),
    );
    await app.syncNow();
    expect(app.status().activity).toEqual({
      kind: "stopped",
      reason: "account-unavailable",
    });
    await settle(app, platform.timers);
    expect(app.status().activity.kind).toBe("synced");
    await app.stop();
  });
});

describe("resync", () => {
  test("it keeps the keys and the history, and forgets the old state", async () => {
    const { platform, app } = await scene();
    const [store] = platform.stores.keys();
    const next = app.generateRecoveryKey();
    await app.changeRecoveryKey(next);
    await app.resync();
    await settle(app, platform.timers);
    expect(app.status().activity.kind).toBe("synced");
    expect(app.fileHistory("a.md")).toHaveLength(1);
    expect(
      (await (await platform.openStore(store!)).readAll("commits")).size,
    ).toBe(0);
    await app.stop();
    const again = await launch(platform);
    expect(again.fileHistory("a.md")).toHaveLength(1);
    await again.lock(next);
    await again.stop();
  });

  test("a local change made just before is kept", async () => {
    const { platform, app } = await scene();
    const timers = platform.timers;
    const other = await joinVault(
      new FakePlatform(platform.gateway.account, { name: "Phone", timers }),
      await renewed(app),
    );
    platform.vault.put("a.md", "changed just before");
    await app.resync();
    await settle(app, timers);
    const texts = [...platform.vault.snapshot().keys()].map((path) =>
      platform.vault.text(path),
    );
    expect(texts).toContain("changed just before");
    await settle(other.app, timers);
    await settle(app, timers);
    expect(app.status().activity.kind).toBe("synced");
    await app.stop();
    await other.app.stop();
  });

  test("a failure of the new state leaves the device usable", async () => {
    const { platform, app } = await scene();
    const { openStore } = platform;
    Object.assign(platform, {
      openStore: () => Promise.reject(new Error("The disk is full.")),
    });
    await expect(app.resync()).rejects.toThrow();
    Object.assign(platform, { openStore });
    expect(app.status().activity.kind).not.toBe("locked");
    platform.vault.put("a.md", "changed");
    await settle(app, platform.timers);
    expect(app.fileHistory("a.md")).toHaveLength(2);
    await app.stop();
  });
});

/**
 * Replace the recovery key of a vault.
 *
 * @param app The plugin of an unlocked device.
 * @returns The new key.
 */
async function renewed(app: App): Promise<string> {
  const key = app.generateRecoveryKey();
  await app.changeRecoveryKey(key);
  return key;
}

describe("the clock", () => {
  test("the date of the last agreement is the one of the last cycle", async () => {
    const timers = new Timers();
    const platform = new FakePlatform(new FakeAccount(), { timers });
    platform.vault.put("a.md", "note");
    const { app } = await createVault(platform);
    timers.pass(60_000);
    await app.syncNow();
    expect(app.status().activity).toEqual({
      kind: "synced",
      at: timers.now(),
      pending: false,
    });
    await app.stop();
  });
});
