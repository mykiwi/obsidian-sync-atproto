import { describe, expect, test } from "vitest";
import type { App } from "../../src/core/app/app.js";
import { unbase64 } from "../../src/core/crypto/bytes.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import { UserError } from "../../src/core/app/model.js";
import {
  createVault,
  FakeAccount,
  FakeGateway,
  FakePlatform,
  joinVault,
  launch,
  settle,
  Timers,
} from "../helpers/fake-platform.js";

/**
 * Start a device that is signed in, without any vault.
 *
 * @param account The account to use.
 * @param name The name of the device.
 * @returns The device and its plugin.
 */
async function signedIn(
  account: FakeAccount,
  name = "Laptop",
): Promise<{ platform: FakePlatform; app: App }> {
  const platform = new FakePlatform(account, { name });
  platform.vault.put("a.md", "note");
  const app = await launch(platform);
  await app.finishSignIn("link");
  return { platform, app };
}

/**
 * Give up a setup, in the ways the user can.
 */
const WAYS_OUT: [string, (app: App) => Promise<void>][] = [
  ["cancelled", (app) => app.setup.cancel()],
  ["left by closing the application", (app) => app.stop()],
];

describe("a setup given up", () => {
  /**
   * The steps that a new vault goes through before the start.
   */
  const steps: [string, (app: App) => Promise<unknown>][] = [
    ["the sign-in", async () => undefined],
    ["the list of the vaults", (app) => app.setup.listVaults()],
    [
      "the choice of a new vault",
      async (app) => {
        app.setup.chooseNew("Notes", {
          recoveryKey: app.generateRecoveryKey(),
          passphrase: "seven lamps under a wooden bridge",
        });
      },
    ],
    ["the preview", (app) => app.setup.preview(() => undefined)],
  ];

  for (const [end, leave] of WAYS_OUT) {
    for (const [at, [name]] of steps.entries()) {
      test(`after ${name}, ${end}: the server and the device have no trace`, async () => {
        const account = new FakeAccount();
        const { platform, app } = await signedIn(account);
        for (const [, step] of steps.slice(0, at + 1)) {
          await step(app);
        }
        await leave(app);
        expect(account.vaults.size).toBe(0);
        expect(platform.secrets.size).toBe(0);
        expect(platform.timers.planned).toBe(0);
        expect(platform.vault.snapshot().size).toBe(1);
        const again = await launch(platform);
        expect(again.status().activity.kind).toBe("not-set-up");
        expect(again.account()).toBe(account.handle);
        await again.stop();
      });
    }

    test(`of an existing vault, ${end}: nothing is written on the server nor on the disk`, async () => {
      const account = new FakeAccount();
      const laptop = new FakePlatform(account);
      laptop.vault.put("remote.md", "from the laptop");
      const { app: first, recoveryKey } = await createVault(laptop);
      await first.stop();
      const [server] = account.vaults.values();
      const { writes, uploads } = server!;

      const { platform, app } = await signedIn(account, "Phone");
      const [vault] = await app.setup.listVaults();
      await app.setup.chooseVault(vault!.uri, recoveryKey);
      await app.setup.preview(() => undefined);
      await leave(app);
      expect([server!.writes, server!.uploads]).toEqual([writes, uploads]);
      expect(platform.secrets.size).toBe(0);
      expect([...platform.vault.snapshot().keys()]).toEqual(["a.md"]);
      expect(platform.timers.planned).toBe(0);
      await app.stop();
    });
  }
});

describe("a setup cancelled during the preview", () => {
  /**
   * Prepare a device that is about to join a vault.
   *
   * @returns The account, the device and its plugin, once the vault is chosen.
   */
  async function joining(): Promise<{
    account: FakeAccount;
    platform: FakePlatform;
    app: App;
  }> {
    const account = new FakeAccount();
    const laptop = new FakePlatform(account);
    laptop.vault.put("remote.md", "from the laptop");
    const { app: first, recoveryKey } = await createVault(laptop);
    await first.stop();
    const { platform, app } = await signedIn(account, "Phone");
    const [vault] = await app.setup.listVaults();
    await app.setup.chooseVault(vault!.uri, recoveryKey);
    return { account, platform, app };
  }

  test.each(["getHead", "listCommits"])(
    "at %s ends without any failure to explain",
    async (step) => {
      const { account, app } = await joining();
      let cancelled: Promise<void> | undefined;
      account.hook = async ({ method, when }) => {
        if (method === step && when === "before") {
          cancelled ??= app.setup.cancel();
          await cancelled;
        }
      };
      await expect(app.setup.preview(() => undefined)).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(cancelled).toBeDefined();
      await app.stop();
    },
  );

  test("while the local state opens closes it all the same", async () => {
    const { platform, app } = await joining();
    const { openStore } = platform;
    let open = 0;
    Object.assign(platform, {
      openStore: async (name: string) => {
        const store = await openStore(name);
        open += 1;
        await app.setup.cancel();
        return {
          readAll: store.readAll.bind(store),
          write: store.write.bind(store),
          destroy: store.destroy.bind(store),
          close: () => {
            open -= 1;
          },
        };
      },
    });
    await expect(app.setup.preview(() => undefined)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(open).toBe(0);
    await app.stop();
  });
});

describe("a setup resumed", () => {
  test("the history read by a preview is not read again after a restart", async () => {
    const account = new FakeAccount();
    const laptop = new FakePlatform(account);
    laptop.vault.put("remote.md", "from the laptop");
    const { app: first, recoveryKey } = await createVault(laptop);
    await first.stop();
    const [[uri, server]] = [...account.vaults] as [
      [string, NonNullable<ReturnType<typeof account.vaults.get>>],
    ];

    const { platform, app } = await signedIn(account, "Phone");
    await app.setup.chooseVault(uri, recoveryKey);
    await app.setup.preview(() => undefined);
    await app.stop();
    const again = await launch(platform);
    await again.setup.chooseVault(uri, recoveryKey);
    server.requests.length = 0;
    expect(await again.setup.preview(() => undefined)).toMatchObject({
      send: 1,
      receive: 1,
    });
    expect(server.requests).not.toContain("listCommits");
    await again.setup.start("Phone");
    await settle(again, platform.timers);
    expect(platform.vault.text("remote.md")).toBe("from the laptop");
    expect(platform.values.has("atproto-draft")).toBe(false);
    await again.stop();
  });

  test("another choice forgets what the first vault gave", async () => {
    const account = new FakeAccount();
    const laptop = new FakePlatform(account);
    laptop.vault.put("remote.md", "from the laptop");
    const { app: first, recoveryKey } = await createVault(laptop);
    await first.stop();
    const { platform, app } = await signedIn(account, "Phone");
    const [vault] = await app.setup.listVaults();
    await app.setup.chooseVault(vault!.uri, recoveryKey);
    await app.setup.preview(() => undefined);
    app.setup.chooseNew("Second", { recoveryKey: app.generateRecoveryKey() });
    expect(await app.setup.preview(() => undefined)).toMatchObject({
      send: 1,
      receive: 0,
    });
    await app.setup.start("Phone");
    await settle(app, platform.timers);
    expect(app.vaultName()).toBe("Second");
    expect([...platform.vault.snapshot().keys()]).toEqual(["a.md"]);
    expect(app.storage()!.root.versions).toBe(1);
    await app.stop();
  });

  test("a setup stopped between its two writes ends in the same vault", async () => {
    const account = new FakeAccount();
    const { platform, app } = await signedIn(account);
    account.hook = ({ method, when }) => {
      if (method === "createKeyring" && when === "before") {
        throw new RemoteError("offline", "NoNetwork");
      }
    };
    app.setup.chooseNew("Notes", { recoveryKey: app.generateRecoveryKey() });
    await expect(app.setup.start("Laptop")).rejects.toThrow(UserError);
    expect(app.status().activity.kind).toBe("not-set-up");
    await app.stop();
    account.hook = undefined;

    const again = await launch(platform);
    const [vault] = await again.setup.listVaults();
    expect(vault).toMatchObject({ state: "unfinished" });
    const recoveryKey = again.generateRecoveryKey();
    again.setup.chooseNew("Notes", { recoveryKey }, vault!.uri);
    await again.setup.start("Laptop");
    await settle(again, platform.timers);
    expect(account.vaults.size).toBe(1);
    expect(again.status().activity.kind).toBe("synced");
    await again.lock(recoveryKey);
    await again.stop();
  });

  test("an unfinished vault is used again even when it was not chosen", async () => {
    const account = new FakeAccount();
    const { platform, app } = await signedIn(account);
    account.loseNextCreation = new RemoteError("offline", "Timeout");
    app.setup.chooseNew("Notes", { recoveryKey: app.generateRecoveryKey() });
    await expect(app.setup.start("Laptop")).rejects.toThrow(UserError);
    await app.stop();
    const again = await launch(platform);
    again.setup.chooseNew("Notes", { recoveryKey: app.generateRecoveryKey() });
    await again.setup.start("Laptop");
    expect(account.vaults.size).toBe(1);
    await again.stop();
  });

  test("a keyring whose answer was lost is accepted at the next try", async () => {
    const account = new FakeAccount();
    const { platform, app } = await signedIn(account);
    let lost = 0;
    account.hook = ({ method, when }) => {
      if (method === "createKeyring" && when === "after") {
        lost += 1;
        throw new RemoteError("offline", "Timeout");
      }
      if (lost === 1 && method === "getKeyring" && when === "before") {
        lost += 1;
        throw new RemoteError("offline", "NoNetwork");
      }
    };
    const recoveryKey = app.generateRecoveryKey();
    app.setup.chooseNew("Notes", { recoveryKey });
    await expect(app.setup.start("Laptop")).rejects.toThrow(UserError);
    // The key was stored first: the vault that exists can always be opened.
    expect(platform.secrets.size).toBe(1);
    const [stored] = platform.secrets.values();
    expect(unbase64(stored!)).toHaveLength(32);
    await app.setup.start("Laptop");
    await settle(app, platform.timers);
    expect(lost).toBe(2);
    expect(account.vaults.size).toBe(1);
    expect(platform.secrets.size).toBe(1);
    expect([...platform.secrets.values()]).toEqual([stored]);
    expect(app.status().activity.kind).toBe("synced");
    await app.stop();
  });

  test("a device that stops before its first cycle goes on by itself", async () => {
    const account = new FakeAccount();
    const { platform, app } = await signedIn(account);
    app.setup.chooseNew("Notes", { recoveryKey: app.generateRecoveryKey() });
    await app.setup.start("Laptop");
    await app.stop();
    const again = await launch(platform);
    await settle(again, platform.timers);
    expect(again.status().activity.kind).toBe("synced");
    expect(again.fileHistory("a.md")).toHaveLength(1);
    await again.stop();
  });
});

describe("the choice of a vault", () => {
  test("the vaults come by date, the most recent first, with their state", async () => {
    const account = new FakeAccount();
    const timers = new Timers();
    const uris: string[] = [];
    for (const name of ["First", "Second", "Third"]) {
      const platform = new FakePlatform(account, { name, timers });
      const app = await launch(platform);
      await app.finishSignIn("link");
      app.setup.chooseNew(name, { recoveryKey: app.generateRecoveryKey() });
      await app.setup.start(name);
      await settle(app, timers);
      uris.unshift([...account.vaults.keys()][uris.length]!);
      await app.stop();
      timers.pass(86_400_000);
    }
    const { app } = await signedIn(account, "Reader");
    const vaults = await app.setup.listVaults();
    expect(vaults.map(({ uri }) => uri)).toEqual(uris);
    expect(new Set(vaults.map(({ state }) => state))).toEqual(
      new Set(["ready"]),
    );
    await app.stop();
  });

  test("two devices that finish the same vault do not mix their keys", async () => {
    const account = new FakeAccount();
    const one = await signedIn(account);
    account.loseNextCreation = new RemoteError("offline", "Timeout");
    one.app.setup.chooseNew("Notes", {
      recoveryKey: one.app.generateRecoveryKey(),
    });
    await expect(one.app.setup.start("Laptop")).rejects.toThrow(UserError);
    const two = await signedIn(account, "Phone");
    two.app.setup.chooseNew("Notes", {
      recoveryKey: two.app.generateRecoveryKey(),
    });
    const results = await Promise.allSettled([
      one.app.setup.start("Laptop"),
      two.app.setup.start("Phone"),
    ]);
    expect(results.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    const [loser] = results.flatMap((result, at) =>
      result.status === "rejected"
        ? [{ at, error: result.reason as Error }]
        : [],
    );
    expect(loser!.error).toBeInstanceOf(UserError);
    const { app } = [one, two][loser!.at]!;
    expect(app.status().activity.kind).toBe("not-set-up");
    expect(account.vaults.size).toBe(1);
    await one.app.stop();
    await two.app.stop();
  });

  test("a vault chosen with one account is not linked to another one", async () => {
    const account = new FakeAccount();
    const laptop = new FakePlatform(account);
    laptop.vault.put("remote.md", "from the laptop");
    const { app: first, recoveryKey } = await createVault(laptop);
    await first.stop();
    const { platform, app } = await signedIn(account, "Phone");
    const [vault] = await app.setup.listVaults();
    await app.setup.chooseVault(vault!.uri, recoveryKey);
    const other = new FakeAccount("did:plc:other", "other.test");
    Object.assign(platform.gateway, {
      finish: () => new FakeGateway(other).finish(),
    });
    await app.finishSignIn("link");
    await app.setup.start("Phone").catch(() => undefined);
    // The link names an account and a vault: they have to go together.
    const link = platform.loadLocal("atproto-link") as { did: string } | null;
    expect(link?.did).not.toBe(other.did);
    expect(other.vaults.size).toBe(0);
    await app.stop();
  });

  test("the name of the device is in the history, and can change", async () => {
    const { platform, app } = await signedIn(new FakeAccount());
    app.setup.chooseNew("Notes", { recoveryKey: app.generateRecoveryKey() });
    await app.setup.start("  Desk  ");
    await settle(app, platform.timers);
    expect(app.deviceName()).toBe("Desk");
    await app.renameDevice("Studio");
    await app.renameDevice("   ");
    platform.vault.put("a.md", "changed");
    await settle(app, platform.timers);
    expect(app.fileHistory("a.md").map(({ device }) => device)).toEqual([
      "Studio",
      "Desk",
    ]);
    await app.stop();
    expect((await launch(platform)).deviceName()).toBe("Studio");
  });

  test("the preview tells what the start then does", async () => {
    const account = new FakeAccount();
    const timers = new Timers();
    const laptop = new FakePlatform(account, { timers });
    laptop.vault.put("same.md", "same");
    laptop.vault.put("remote.md", "remote");
    laptop.vault.put("both.md", "one side");
    laptop.vault.put("old.md", "first version");
    const { app: first, recoveryKey } = await createVault(laptop);
    laptop.vault.put("old.md", "second version");
    await settle(first, timers);

    const phone = new FakePlatform(account, { name: "Phone", timers });
    phone.vault.put("same.md", "same");
    phone.vault.put("both.md", "other side");
    phone.vault.put("old.md", "first version");
    phone.vault.put("local.md", "local");
    const { app, preview } = await joinVault(phone, recoveryKey);
    expect(preview).toMatchObject({
      same: 1,
      update: 1,
      both: 1,
      send: 2,
    });
    expect(phone.vault.text("old.md")).toBe("second version");
    expect(phone.vault.text("both.md")).toBe("one side");
    expect(phone.vault.text("remote.md")).toBe("remote");
    expect(app.conflicts()).toHaveLength(1);
    await first.stop();
    await app.stop();
  });
});
