import { describe, expect, test, vi } from "vitest";
import type { App } from "../../src/core/app/app.js";
import type { LocalWrite, TableName } from "../../src/core/contracts.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import { StoreError } from "../../src/core/errors.js";
import type { MemoryLocalStore } from "../helpers/memory-store.js";
import { UserError } from "../../src/core/app/model.js";
import {
  createVault,
  FakeAccount,
  FakePlatform,
  joinVault,
  launch,
  quiet,
  settle,
} from "../helpers/fake-platform.js";
import type { FakeServer } from "../helpers/fake-remote.js";

/**
 * The local databases of a device, which the test can close or break.
 */
class Databases {
  /**
   * The number of connections that are open.
   */
  open = 0;

  /**
   * The failures of the next openings, oldest first.
   */
  readonly refusals: Error[] = [];

  /**
   * What each write meets, or `null` while the disk works.
   */
  broken: Error | null = null;

  /**
   * The number of the current life of the connections.
   */
  private age = 0;

  /**
   * Create a new Databases instance.
   *
   * The device uses it from now on.
   *
   * @param platform The device.
   */
  constructor(platform: FakePlatform) {
    const { openStore } = platform;
    Object.assign(platform, {
      openStore: async (name: string) => {
        const refusal = this.refusals.shift();
        if (refusal) {
          throw refusal;
        }
        return this.connect(await openStore(name));
      },
    });
  }

  /**
   * Close every connection, as phones do to an application in the background.
   */
  closeAll(): void {
    this.age += 1;
    this.open = 0;
  }

  /**
   * Open a connection to a store.
   *
   * @param store What keeps the rows.
   * @returns The connection, which ends with `closeAll`.
   */
  private connect(
    store: MemoryLocalStore,
  ): Pick<MemoryLocalStore, "readAll" | "write" | "close" | "destroy"> {
    const born = this.age;
    let isOpen = true;
    this.open += 1;
    const check = (): void => {
      if (!isOpen || born !== this.age) {
        throw new StoreError("closed", "The system closed the database.");
      }
    };
    const close = (): void => {
      if (isOpen && born === this.age) {
        this.open -= 1;
      }
      isOpen = false;
    };
    return {
      readAll: async <T extends TableName>(table: T) => {
        check();
        return store.readAll(table);
      },
      write: async (writes: LocalWrite[]) => {
        check();
        if (this.broken) {
          throw this.broken;
        }
        await store.write(writes);
      },
      close,
      destroy: async () => {
        close();
        await store.destroy();
      },
    };
  }
}

/**
 * Create a vault with one note, on databases that can fail.
 *
 * @returns The device and its server, at rest.
 */
async function scene(): Promise<{
  account: FakeAccount;
  platform: FakePlatform;
  databases: Databases;
  app: App;
  server: FakeServer;
  recoveryKey: string;
}> {
  const account = new FakeAccount();
  const platform = new FakePlatform(account);
  const databases = new Databases(platform);
  platform.vault.put("a.md", "note");
  platform.vault.put("b.md", "other");
  const { app, recoveryKey } = await createVault(platform);
  const [server] = account.vaults.values();
  return { account, platform, databases, app, server: server!, recoveryKey };
}

describe("a local database that the system closes", () => {
  test("the next cycle opens it again, without a word", async () => {
    const { platform, databases, app } = await scene();
    for (const text of ["one", "two"]) {
      databases.closeAll();
      platform.vault.put("a.md", text);
      await app.syncNow();
      expect(app.status().activity.kind).toBe("synced");
    }
    expect(app.fileHistory("a.md")).toHaveLength(3);
    expect(databases.open).toBe(1);
    await app.stop();
    expect(databases.open).toBe(0);
  });

  test("a deletion noted at that moment is not lost", async () => {
    const { platform, databases, app } = await scene();
    databases.closeAll();
    platform.vault.delete("a.md");
    await app.stop();
    const again = await launch(platform);
    await again.syncNow();
    // The event was recorded: one look at the disk is enough.
    expect(again.deletedFiles().map(({ path }) => path)).toEqual(["a.md"]);
    await again.stop();
  });

  test("a cycle and an event that find it closed together lose nothing", async () => {
    const { platform, databases, app } = await scene();
    databases.closeAll();
    const cycle = app.syncNow();
    platform.vault.rename("a.md", "c.md");
    platform.vault.delete("b.md");
    await cycle;
    await settle(app, platform.timers);
    expect(app.status().activity.kind).toBe("synced");
    expect(app.fileHistory("c.md")).toHaveLength(2);
    expect(app.deletedFiles().map(({ path }) => path)).toEqual(["b.md"]);
    await app.stop();
    expect(databases.open).toBe(0);
  });

  test("a restoration asked at that moment works", async () => {
    const { platform, databases, app } = await scene();
    platform.vault.put("a.md", "second");
    await settle(app, platform.timers);
    const [, first] = app.fileHistory("a.md");
    databases.closeAll();
    await app.restore([first!]);
    expect(platform.vault.text("a.md")).toBe("note");
    await app.stop();
  });

  test("a copy of a large version asked at that moment is saved", async () => {
    const { platform, databases, app } = await scene();
    platform.vault.put("film.mkv", new Uint8Array(9 * 1024 * 1024).fill(7));
    await settle(app, platform.timers);
    const [film] = app.fileHistory("film.mkv");
    databases.closeAll();
    const path = await app.saveCopy(film!);
    expect(platform.vault.bytes(path)!.length).toBe(film!.size);
    await app.stop();
  });

  test("a copy that waits for its turn is not written once the vault is locked", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("film.mkv", new Uint8Array(9 * 1024 * 1024).fill(7));
    const { app } = await createVault(platform);
    await settle(app, platform.timers);
    const [film] = app.fileHistory("film.mkv");
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const seen: string[] = [];
    account.hook = async ({ method, when }) => {
      if (when === "before") {
        seen.push(method);
        await gate;
      }
    };
    const cycle = app.syncNow();
    await vi.waitFor(() => {
      expect(seen).toHaveLength(1);
    });
    const copy = app.saveCopy(film!);
    const refused = expect(copy).rejects.toThrow("cannot be written");
    const lock = app.lock(null);
    open();
    await Promise.all([cycle, refused, lock]);
    expect(seen).not.toContain("getBlob");
    expect([...platform.vault.snapshot().keys()]).toEqual(["film.mkv"]);
    await app.stop();
  });

  test("a change of key asked at that moment is not announced as failed", async () => {
    const { databases, app, platform, recoveryKey } = await scene();
    const next = app.generateRecoveryKey();
    databases.closeAll();
    const told = await app.changeRecoveryKey(next).then(
      () => next,
      () => recoveryKey,
    );
    await settle(app, platform.timers);
    // The key that the user now believes in has to open the vault.
    await app.lock(told);
    expect(app.status().activity.kind).toBe("locked");
    await app.stop();
  });

  test("a second failure while it opens again does not last for ever", async () => {
    const { platform, databases, app } = await scene();
    databases.closeAll();
    databases.refusals.push(new StoreError("unavailable", "Not yet."));
    platform.vault.put("a.md", "changed");
    await app.syncNow();
    expect(app.status().activity.kind).toBe("failed");
    await settle(app, platform.timers);
    expect(app.status().activity.kind).toBe("synced");
    expect(app.fileHistory("a.md")).toHaveLength(2);
    await app.stop();
  });
});

describe("a local database that fails", () => {
  test("a full disk is shown with its class, and the work goes on afterwards", async () => {
    const { platform, databases, app } = await scene();
    databases.broken = new StoreError("failed", "QuotaExceededError: a.md");
    platform.vault.put("a.md", "changed");
    await app.syncNow();
    expect(app.status().activity).toEqual({
      kind: "failed",
      detail: "The local database cannot be used (failed).",
    });
    expect(app.debugInfo()).not.toContain("a.md");
    databases.broken = null;
    // Nobody has to ask: the plugin tries again by itself.
    platform.timers.pass(5_000);
    await quiet(app);
    expect(app.status().activity.kind).toBe("synced");
    expect(app.fileHistory("a.md")).toHaveLength(2);
    await app.stop();
  });

  test("a rename that cannot be recorded is shown", async () => {
    const { databases, app } = await scene();
    databases.broken = new StoreError("failed", "The disk is full.");
    await app.note({ kind: "rename", from: "a.md", to: "c.md" });
    expect(app.status().activity.kind).toBe("failed");
    await app.stop();
  });

  test("a database that does not open at the start opens at the return of the user", async () => {
    const { platform, databases, app } = await scene();
    await app.stop();
    databases.refusals.push(new StoreError("unavailable", "Not yet."));
    const again = await launch(platform);
    expect(again.status().activity).toEqual({
      kind: "failed",
      detail: "The local database cannot be used (unavailable).",
    });
    await again.wake();
    await again.syncNow();
    expect(again.status().activity.kind).toBe("synced");
    await again.stop();
  });

  test("a device that fails can still be locked, then unlocked", async () => {
    const { platform, databases, app, recoveryKey } = await scene();
    databases.broken = new StoreError("failed", "The disk is full.");
    platform.vault.put("a.md", "changed");
    await app.syncNow();
    expect(app.status().activity.kind).toBe("failed");
    await app.lock(null);
    // The screens offer the unlock in this state only.
    expect(app.status().activity.kind).toBe("locked");
    databases.broken = null;
    await app.unlock(recoveryKey);
    await settle(app, platform.timers);
    expect(app.status().activity.kind).toBe("synced");
    await app.stop();
  });

  test("a device that fails can still be disconnected", async () => {
    const { databases, app, platform } = await scene();
    databases.broken = new StoreError("failed", "The disk is full.");
    platform.vault.put("a.md", "changed");
    await app.syncNow();
    await app.disconnect();
    expect(app.status().activity.kind).toBe("not-set-up");
    expect(databases.open).toBe(0);
    await app.stop();
  });

  test("an error for a screen can be read, without any detail", async () => {
    const { databases, app } = await scene();
    const [version] = app.fileHistory("a.md");
    databases.broken = new StoreError("failed", "QuotaExceededError: a.md");
    const refused = app.restore([version!]);
    await expect(refused).rejects.toBeInstanceOf(UserError);
    await expect(refused).rejects.toThrow("local database");
    await app.stop();
  });
});

describe("the connections to the databases", () => {
  test("the end closes the one of a setup that was not finished", async () => {
    const account = new FakeAccount();
    const laptop = new FakePlatform(account);
    laptop.vault.put("a.md", "note");
    const { app: first, recoveryKey } = await createVault(laptop);
    await first.stop();
    const phone = new FakePlatform(account, { name: "Phone" });
    const databases = new Databases(phone);
    const app = await launch(phone);
    await app.finishSignIn("link");
    const [vault] = await app.setup.listVaults();
    await app.setup.chooseVault(vault!.uri, recoveryKey);
    await app.setup.preview(() => undefined);
    expect(databases.open).toBe(1);
    await app.stop();
    expect(databases.open).toBe(0);
  });

  test("a new vault given up by closing leaves no database behind", async () => {
    const platform = new FakePlatform(new FakeAccount());
    platform.vault.put("a.md", "note");
    platform.timers.pass(60_000);
    const app = await launch(platform);
    await app.finishSignIn("link");
    app.setup.chooseNew("Notes", { recoveryKey: app.generateRecoveryKey() });
    await app.setup.preview(() => undefined);
    await app.stop();
    const again = await launch(platform);
    await again.setup.cancel();
    await again.disconnect();
    for (const [name, store] of platform.stores) {
      // The names and hashes of the notes are in this table.
      expect((await store.readAll("hashes")).size, name).toBe(0);
    }
    await again.stop();
  });
});

describe("a server that refuses a request", () => {
  test("the state gives the code, and the plugin tries again by itself", async () => {
    const { platform, app, server } = await scene();
    const refusal = new RemoteError("request", "InvalidRequest", {
      status: 400,
    });
    server.failNext(refusal, "getHead");
    server.failNext(refusal, "getHead");
    platform.vault.put("a.md", "changed");
    await app.syncNow();
    expect(app.status().activity).toEqual({
      kind: "failed",
      detail: "The server refused a request (InvalidRequest).",
    });
    expect(app.debugInfo()).toContain("State: failed");
    // The second failure waits longer than the first one.
    platform.timers.pass(5_000);
    await quiet(app);
    expect(app.status().activity.kind).toBe("failed");
    platform.timers.pass(5_000);
    await quiet(app);
    expect(app.status().activity.kind).toBe("failed");
    platform.timers.pass(5_000);
    await quiet(app);
    expect(app.status().activity.kind).toBe("synced");
    expect(app.fileHistory("a.md")).toHaveLength(2);
    await app.stop();
  });

  test("a pause asked by the server shows its end, and is respected", async () => {
    const { platform, app, server } = await scene();
    const until = platform.timers.now() + 600_000;
    server.failNext(
      new RemoteError("waiting", "RateLimitExceeded", {
        status: 429,
        until,
        budget: "other",
      }),
    );
    platform.vault.put("a.md", "changed");
    await app.wake();
    await quiet(app);
    expect(app.status().activity).toEqual({ kind: "waiting", until });
    const requests = server.requests.length;
    app.changed(false);
    app.flush();
    await app.wake();
    platform.timers.pass(599_000);
    await quiet(app);
    expect(server.requests).toHaveLength(requests);
    platform.timers.pass(1_000);
    await quiet(app);
    expect(app.status().activity.kind).toBe("synced");
    expect(app.fileHistory("a.md")).toHaveLength(2);
    await app.stop();
  });

  test("a session renewed elsewhere is found before the user is asked", async () => {
    const { platform, app, server } = await scene();
    server.failNext(new RemoteError("session", "InvalidToken"), "getHead");
    platform.vault.put("a.md", "changed");
    await app.syncNow();
    expect(app.status().activity.kind).toBe("synced");
    expect(app.fileHistory("a.md")).toHaveLength(2);
    await app.stop();
  });

  test("a failure of the key record alone does not hide the notes", async () => {
    const { platform, app, server, account, recoveryKey } = await scene();
    await app.stop();
    server.failNext(
      new RemoteError("request", "InternalServerError"),
      "getKeyring",
    );
    platform.vault.put("a.md", "changed");
    const again = await launch(platform);
    await settle(again, platform.timers);
    expect(again.status().activity.kind).toBe("synced");
    const phone = new FakePlatform(account, {
      name: "Phone",
      timers: platform.timers,
    });
    const other = await joinVault(phone, recoveryKey);
    expect(phone.vault.text("a.md")).toBe("changed");
    await again.stop();
    await other.app.stop();
  });

  test("a failure with an unknown error shows its class only", async () => {
    const { platform, app } = await scene();
    const { vault } = platform;
    const list = vault.list.bind(vault);
    Object.assign(vault, {
      list: () => Promise.reject(new TypeError("Cannot read Secret plans.md")),
    });
    await app.syncNow();
    expect(app.status().activity).toEqual({
      kind: "failed",
      detail: "Unexpected error (TypeError).",
    });
    expect(app.debugInfo()).not.toContain("Secret");
    Object.assign(vault, { list });
    await settle(app, platform.timers);
    expect(app.status().activity.kind).toBe("synced");
    await app.stop();
  });
});
