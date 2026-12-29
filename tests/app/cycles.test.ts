import type { App as RealApp, Component as RealComponent } from "obsidian";
import { describe, expect, test } from "vitest";
import { App } from "../../src/core/app/app.js";
import { watchVault } from "../../src/obsidian/events.js";
import { ObsidianVaultIO } from "../../src/obsidian/vault-io.js";
import {
  createVault,
  FakeAccount,
  FakePlatform,
  joinVault,
  launch,
  quiet,
  settle,
  Timers,
} from "../helpers/fake-platform.js";
import type { FakeServer } from "../helpers/fake-remote.js";
import type { Hook } from "../helpers/hook.js";
import { waiting } from "../helpers/journal.js";
import { Random } from "../helpers/random.js";
import { Component, App as ObsidianApp } from "../mocks/obsidian.js";

/**
 * A device at rest, whose cycles are counted.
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

  /**
   * Count the cycles since the previous call.
   */
  cycles: () => number;
}

/**
 * Create a vault with one note, and let the device rest.
 *
 * @param hook What to do around each operation on the disk.
 * @returns The device, whose next cycle comes from the clock only.
 */
async function scene(hook?: Hook): Promise<Scene> {
  const account = new FakeAccount();
  let scans = 0;
  const platform = new FakePlatform(account, {
    vault: {
      hook: async (point) => {
        // Each cycle lists the files once.
        if (point.method === "list" && point.when === "before") {
          scans += 1;
        }
        await hook?.(point);
      },
    },
  });
  platform.vault.put("a.md", "note");
  const { app, recoveryKey } = await createVault(platform);
  const [server] = account.vaults.values();
  scans = 0;
  return {
    account,
    platform,
    app,
    server: server!,
    recoveryKey,
    cycles: () => {
      const count = scans;
      scans = 0;
      return count;
    },
  };
}

describe("what starts a cycle", () => {
  test("a modification, ten seconds after the last one", async () => {
    const { platform, app, cycles } = await scene();
    platform.vault.put("a.md", "one");
    app.changed(false);
    platform.timers.pass(9_000);
    platform.vault.put("a.md", "two");
    app.changed(false);
    platform.timers.pass(9_000);
    await quiet(app);
    expect(cycles()).toBe(0);
    platform.timers.pass(1_000);
    await quiet(app);
    expect(cycles()).toBe(1);
    expect(app.fileHistory("a.md")).toHaveLength(2);
    await app.stop();
  });

  test("the note being written, after thirty seconds, or when the user leaves it", async () => {
    const { platform, app, cycles } = await scene();
    platform.vault.put("a.md", "one");
    app.changed(true);
    platform.timers.pass(29_000);
    await quiet(app);
    // The look at the server may come first: it sends the note as well.
    const early = cycles();
    app.flush();
    await quiet(app);
    expect(early + cycles()).toBe(1);
    expect(app.fileHistory("a.md")).toHaveLength(2);
    app.flush();
    await quiet(app);
    expect(cycles()).toBe(0);
    await app.stop();
  });

  test("a rename and a deletion, ten seconds later", async () => {
    const { platform, app, cycles } = await scene();
    platform.vault.put("other.md", "stays");
    await settle(app, platform.timers);
    cycles();
    platform.vault.rename("a.md", "b.md");
    await quiet(app);
    expect(cycles()).toBe(0);
    platform.timers.pass(10_000);
    await quiet(app);
    expect(cycles()).toBe(1);
    expect(app.fileHistory("b.md")).toHaveLength(2);
    platform.vault.delete("b.md");
    platform.timers.pass(10_000);
    await quiet(app);
    // The deletion was seen, so one look at the disk is enough.
    expect(cycles()).toBe(1);
    expect(app.deletedFiles().map(({ path }) => path)).toEqual(["b.md"]);
    await app.stop();
  });

  test("the start, the return of the user and the command", async () => {
    const { platform, app, cycles } = await scene();
    await app.wake();
    await quiet(app);
    expect(cycles()).toBe(1);
    await app.syncNow();
    expect(cycles()).toBe(1);
    await app.stop();
    const again = await launch(platform);
    await quiet(again);
    expect(cycles()).toBe(1);
    await again.stop();
  });

  test("the clock, less and less often while nothing happens", async () => {
    const { platform, app, cycles } = await scene();
    let last = platform.timers.time;
    const gaps: number[] = [];
    for (let second = 0; second < 1_800; second++) {
      platform.timers.pass(1_000);
      if (platform.timers.planned === 0) {
        await quiet(app);
        if (cycles() > 0) {
          gaps.push(platform.timers.time - last);
          last = platform.timers.time;
        }
      }
    }
    expect(Math.max(...gaps)).toBe(300_000);
    expect(gaps).toEqual([...gaps].sort((a, b) => a - b));
    await app.stop();
  });

  test("the return of the network, before the delay of the failure", async () => {
    const { account, platform, app, cycles } = await scene();
    account.offline = true;
    for (let failure = 0; failure < 5; failure++) {
      await app.wake();
      await quiet(app);
    }
    expect(app.status().activity.kind).toBe("offline");
    cycles();
    account.offline = false;
    await app.wake();
    await quiet(app);
    expect(app.status().activity.kind).toBe("synced");
    expect(cycles()).toBe(1);
    expect(platform.timers.planned).toBe(1);
    await app.stop();
  });

  test("the network that comes back unannounced is tried after five seconds", async () => {
    const { account, platform, app } = await scene();
    account.offline = true;
    platform.vault.put("a.md", "changed");
    app.changed(false);
    platform.timers.pass(10_000);
    await quiet(app);
    expect(app.status().activity.kind).toBe("offline");
    account.offline = false;
    platform.timers.pass(5_000);
    await quiet(app);
    expect(app.status().activity.kind).toBe("synced");
    expect(app.fileHistory("a.md")).toHaveLength(2);
    await app.stop();
  });
});

describe("one cycle at a time", () => {
  test("every demand during a cycle gives one more, never two together", async () => {
    let running = 0;
    let most = 0;
    let demand: (() => void) | undefined;
    const { account, app, cycles, platform } = await scene();
    account.hook = async ({ method, when }) => {
      if (method !== "getHead") {
        return;
      }
      running += when === "before" ? 1 : -1;
      most = Math.max(most, running);
      const act = when === "before" ? demand : undefined;
      demand = undefined;
      act?.();
      await new Promise((resolve) => {
        setTimeout(resolve, 2);
      });
    };
    demand = () => {
      for (let n = 0; n < 5; n++) {
        app.changed(false);
        app.flush();
        void app.wake();
        void app.syncNow();
        void app.unsent();
      }
    };
    await app.syncNow();
    platform.timers.pass(0);
    await quiet(app);
    expect(most).toBe(1);
    // One cycle was running, and one follows. The others are the counts.
    expect(cycles()).toBe(2 + 5);
    expect(platform.timers.planned).toBe(1);
    await app.stop();
  });

  test("a start and a return at the same moment run one device, not two", async () => {
    const { platform, app } = await scene();
    await app.stop();
    expect(platform.timers.planned).toBe(0);
    const again = new App(platform, null);
    await Promise.all([again.start(), again.wake(), again.wake()]);
    await quiet(again);
    await Promise.all([again.wake(), again.wake()]);
    await quiet(again);
    expect(again.status().activity.kind).toBe("synced");
    expect.soft(platform.timers.planned).toBe(1);
    await again.stop();
    expect(platform.timers.planned).toBe(0);
  });

  test("two returns while the key was missing run one device, not two", async () => {
    const { platform, app } = await scene();
    await app.stop();
    const [name, value] = [...platform.secrets][0]!;
    platform.secrets.delete(name);
    const again = await launch(platform);
    expect(again.status().activity.kind).toBe("locked");
    platform.secrets.set(name, value);
    // The network and the user come back together.
    await Promise.all([again.wake(), again.wake()]);
    await quiet(again);
    expect(again.status().activity.kind).toBe("synced");
    expect.soft(platform.timers.planned).toBe(1);
    await again.stop();
    expect(platform.timers.planned).toBe(0);
  });

  test("an unlock asked twice runs one device, not two", async () => {
    const { platform, app, recoveryKey } = await scene();
    await app.lock(null);
    await Promise.allSettled([
      app.unlock(recoveryKey),
      app.unlock(recoveryKey),
    ]);
    await quiet(app);
    expect.soft(platform.timers.planned).toBe(1);
    await app.stop();
    expect(platform.timers.planned).toBe(0);
  });
});

describe("a return of the user in the middle of an action", () => {
  /**
   * Let the user come back while an action waits.
   *
   * @param app The plugin of the device.
   * @returns The function that an operation calls, slow once.
   */
  function backDuring(app: App): () => Promise<void> {
    let isDue = true;
    return async () => {
      if (isDue) {
        isDue = false;
        await app.wake();
        await quiet(app);
      }
    };
  }

  test("a resync goes on with one device, on the new state", async () => {
    const { platform, app } = await scene();
    const slow = backDuring(app);
    const { openStore } = platform;
    Object.assign(platform, {
      openStore: async (name: string) => {
        await slow();
        return openStore(name);
      },
    });
    await app.resync();
    await settle(app, platform.timers);
    expect(app.status().activity.kind).toBe("synced");
    expect(app.fileHistory("a.md")).toHaveLength(1);
    expect.soft(platform.timers.planned).toBe(1);
    await app.stop();
    expect(platform.timers.planned).toBe(0);
  });

  test("a disconnection leaves nothing running", async () => {
    const { platform, app, server } = await scene();
    const slow = backDuring(app);
    const { gateway } = platform;
    Object.assign(gateway, {
      signOut: async () => {
        // The server takes its time to end the session.
        await slow();
        gateway.isOpen = false;
      },
    });
    await app.disconnect();
    await quiet(app);
    expect(app.status().activity.kind).toBe("not-set-up");
    const requests = server.requests.length;
    platform.timers.pass(3_600_000);
    await quiet(app);
    expect.soft(server.requests).toHaveLength(requests);
    expect.soft(platform.timers.planned).toBe(0);
    expect([...platform.secrets.values()].join("")).toBe("");
    expect(platform.vault.text("a.md")).toBe("note");
    await app.stop();
  });
});

describe("a cycle that waits for its turn", () => {
  /**
   * What ends the work of the device.
   */
  const ends: [string, (app: App) => Promise<void>][] = [
    ["a lock", (app) => app.lock(null)],
    ["a sign-out", (app) => app.signOut()],
    ["a disconnection", (app) => app.disconnect()],
    ["the end of the plugin", (app) => app.stop()],
  ];

  test.each(ends)("does not start after %s", async (_, leave) => {
    // Nothing waits before the device is at rest.
    let lists = -Infinity;
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { platform, app, server } = await scene(async ({ method, when }) => {
      if (method === "list" && when === "before") {
        lists += 1;
        // The count of the files comes after its own cycle.
        await (lists === 2 ? gate : undefined);
      }
    });
    lists = 0;
    const counting = app.unsent();
    await quiet(app);
    expect(lists).toBe(2);
    platform.vault.put("a.md", "changed");
    const requests = server.requests.length;
    const synced = app.syncNow();
    const left = leave(app);
    // The action comes to the engine while the cycle still waits.
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
    release();
    await Promise.all([counting, synced, left]);
    expect(server.requests).toHaveLength(requests);
    expect(lists).toBe(2);
    await app.stop();
  });
});

describe("a sending in several batches", () => {
  test("nothing looks finished between two of them", async () => {
    const { platform, app } = await scene();
    for (const [seed, path] of ["b.jpg", "c.jpg"].entries()) {
      platform.vault.put(path, new Random(seed).bytes(9 * 1024 * 1024));
    }
    const seen: string[] = [];
    app.subscribe(() => seen.push(app.status().activity.kind));
    await app.syncNow();
    expect(app.status().activity).toEqual({
      kind: "syncing",
      progress: {
        phase: "sending",
        done: 1,
        total: 2,
        bytes: { done: 9 * 1024 * 1024, total: 18 * 1024 * 1024 },
      },
    });
    while (app.status().activity.kind === "syncing") {
      platform.timers.pass(0);
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
    }
    expect(app.status().activity.kind).toBe("synced");
    expect(seen.filter((kind) => kind !== "syncing")).toEqual(["synced"]);
    await app.stop();
  });

  test("an edit between two of them does not hold the next one", async () => {
    const { platform, app, cycles } = await scene();
    for (const [seed, path] of ["b.jpg", "c.jpg"].entries()) {
      platform.vault.put(path, new Random(seed).bytes(9 * 1024 * 1024));
    }
    await app.syncNow();
    cycles();
    platform.vault.put("a.md", "edited");
    app.changed(true);
    while (app.status().activity.kind === "syncing") {
      platform.timers.pass(0);
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
    }
    expect(cycles()).toBeGreaterThan(0);
    expect(app.fileHistory("a.md")).toHaveLength(2);
    expect(app.fileHistory("c.jpg")).toHaveLength(1);
    await app.stop();
  });

  test("a key changed between two of them is told while the progress stands still", async () => {
    const { platform, app } = await scene();
    for (const [seed, path] of ["b.jpg", "c.jpg"].entries()) {
      platform.vault.put(path, new Random(seed).bytes(9 * 1024 * 1024));
    }
    await app.syncNow();
    const progress = () => {
      const { activity } = app.status();
      return activity.kind === "syncing" ? activity.progress : undefined;
    };
    const before = progress();
    expect(before).toMatchObject({ phase: "sending", done: 1 });
    const told: ReturnType<typeof progress>[] = [];
    app.subscribe(() => told.push(progress()));
    await app.changePassphrase("correct horse battery staple");
    expect(await app.keys()).toHaveLength(2);
    // The settings read the keys again because it is the same object.
    expect(told[told.length - 1]).toBe(before);
    await app.stop();
  });

  test("a device whose automatic sync is turned off meanwhile does not look busy", async () => {
    const { platform, app } = await scene();
    for (const [seed, path] of ["b.jpg", "c.jpg"].entries()) {
      platform.vault.put(path, new Random(seed).bytes(9 * 1024 * 1024));
    }
    await app.syncNow();
    expect(app.status().activity.kind).toBe("syncing");
    await app.updateSettings({ autoSync: false });
    expect(app.status().activity.kind).toBe("synced");
    expect(platform.timers.planned).toBe(0);
    await app.stop();
  });
});

describe("a disk that surprises the cycle that writes on it", () => {
  /**
   * Let the first device receive two files, one of which finds its path taken.
   */
  async function surprise(): Promise<Scene> {
    let act: (() => void) | undefined;
    const device = await scene(({ method, when }) => {
      if (method === "write" && when === "before") {
        const run = act;
        act = undefined;
        run?.();
      }
    });
    const { account, platform, recoveryKey } = device;
    const { timers } = platform;
    const phone = new FakePlatform(account, { timers });
    const { app: other } = await joinVault(phone, recoveryKey);
    phone.vault.put("x.md", "from the phone");
    phone.vault.put("y.md", "from the phone");
    await settle(other, timers);
    await other.stop();
    act = () => {
      platform.vault.put("y.md", "from here");
    };
    return device;
  }

  test("what was received is not shown while the files are checked again", async () => {
    const { app } = await surprise();
    const seen: unknown[] = [];
    app.subscribe(() => seen.push(app.status().activity));
    await app.syncNow();
    expect(seen).toContainEqual({
      kind: "syncing",
      progress: {
        phase: "receiving",
        done: 1,
        total: 1,
        bytes: { done: 14, total: 14 },
      },
    });
    expect(app.status().activity).toEqual({ kind: "syncing", progress: null });
    await app.stop();
  });

  test("a pause of the server is not taken for a running cycle", async () => {
    const { account, platform, app } = await surprise();
    const until = platform.timers.time + 60 * 60 * 1000;
    platform.vault.put("a.md", "edited");
    account.hook = ({ method, when }) => {
      if (method === "applyWrites" && when === "before") {
        throw waiting(until, "writes");
      }
    };
    await app.syncNow();
    expect(app.status().activity).toEqual({ kind: "waiting", until });
    await app.updateSettings({ autoSync: false });
    await app.updateSettings({ autoSync: true });
    expect(app.status().activity).toEqual({ kind: "waiting", until });
    await app.stop();
  });
});

describe("a request made while a cycle runs", () => {
  test("the promise ends once the request is carried out", async () => {
    const { account, platform, app } = await scene();
    platform.vault.put("a.md", "second");
    await settle(app, platform.timers);
    const [, first] = app.fileHistory("a.md");
    let asked: Promise<unknown> | undefined;
    account.hook = ({ method, when }) => {
      if (method === "getHead" && when === "after") {
        account.hook = undefined;
        // The running cycle looks at the requests later than this one.
        asked = app.restore([first!]);
      }
    };
    await app.syncNow();
    await asked;
    platform.timers.pass(0);
    await quiet(app);
    expect(platform.vault.text("a.md")).toBe("note");
    await app.stop();
  });

  test("a restoration asked after the plan is done when its promise ends", async () => {
    let act: (() => void) | undefined;
    const { platform, app } = await scene(({ method, when }) => {
      if (method === "write" && when === "before") {
        const run = act;
        act = undefined;
        run?.();
      }
    });
    platform.vault.put("a.md", "second");
    platform.vault.put("b.md", "other");
    await settle(app, platform.timers);
    const [, first] = app.fileHistory("a.md");
    const [other] = app.fileHistory("b.md");
    platform.vault.put("b.md", "other, changed");
    await settle(app, platform.timers);
    let asked: Promise<unknown> | undefined;
    let done = false;
    act = () => {
      asked = app.restore([first!]).then(() => {
        done = true;
      });
    };
    await app.restore([other!]);
    await quiet(app);
    // A promise that is still waiting is fine, one that ended too early is not.
    expect(done && platform.vault.text("a.md") !== "note").toBe(false);
    platform.timers.pass(0);
    await asked;
    await quiet(app);
    expect(platform.vault.text("a.md")).toBe("note");
    await app.stop();
  });
});

describe("our own writes", () => {
  test("what a cycle writes in Obsidian starts no other cycle", async () => {
    const account = new FakeAccount();
    const timers = new Timers();
    const laptop = new FakePlatform(account, { timers });
    laptop.vault.put("folder/a.md", "one");
    laptop.vault.put("b.md", "two");
    laptop.vault.put("c.md", "three");
    const { app: first, recoveryKey } = await createVault(laptop);

    const obsidian = await new ObsidianApp({}).start();
    const real = obsidian as unknown as RealApp;
    const vault = new ObsidianVaultIO(real, { partials: ".obsidian/partial" });
    const phone = new FakePlatform(account, { name: "Phone", timers });
    Object.assign(phone, { vault });
    const app = new App(phone, null);
    const events: string[] = [];
    const owner = new Component();
    void owner.load();
    watchVault(real, vault.own, owner as unknown as RealComponent, {
      onEvent: (event) => {
        events.push(event.kind);
        void app.note(event);
      },
      onModify: (path) => {
        events.push(path);
        app.changed(false);
      },
    });
    await app.start();
    await app.finishSignIn("link");
    const [found] = await app.setup.listVaults();
    await app.setup.chooseVault(found!.uri, recoveryKey);
    await app.setup.start("Phone");
    await settle(app, timers);
    laptop.vault.put("b.md", "two, changed");
    laptop.vault.delete("c.md");
    laptop.vault.rename("folder/a.md", "moved.md");
    await settle(first, timers);
    await settle(app, timers);
    const paths = obsidian.vault.getFiles().map(({ path }) => path);
    expect(paths.sort()).toEqual(["b.md", "moved.md"]);
    expect(events).toEqual([]);
    const [server] = account.vaults.values();
    const { writes } = server!;
    await app.syncNow();
    expect(server!.writes).toBe(writes);

    // The listener works: what the user does is seen.
    await real.vault.create("d.md", "mine");
    expect(events).toEqual(["d.md"]);
    timers.pass(10_000);
    await quiet(app);
    expect(server!.writes).toBe(writes + 1);
    await app.stop();
    await first.stop();
  });
});

describe("after the end", () => {
  test("a stopped plugin does nothing, whatever still calls it", async () => {
    const { platform, app, server, cycles } = await scene();
    let calls = 0;
    app.subscribe(() => {
      calls += 1;
    });
    platform.vault.put("a.md", "changed");
    app.changed(true);
    await app.stop();
    const requests = server.requests.length;
    calls = 0;
    cycles();
    app.changed(false);
    app.flush();
    await app.note({ kind: "delete", path: "a.md" });
    await app.wake();
    await app.syncNow();
    platform.timers.pass(3_600_000);
    await quiet(app);
    expect(platform.timers.planned).toBe(0);
    expect(server.requests).toHaveLength(requests);
    expect(calls).toBe(0);
    expect(cycles()).toBe(0);
  });

  test("the end waits for the running cycle, and nothing follows it", async () => {
    const { account, platform, app, server } = await scene();
    let ended = false;
    let during = 0;
    let stopped: Promise<void> | undefined;
    account.hook = async ({ method, when }) => {
      if (method === "applyWrites" && when === "before" && !stopped) {
        stopped = app.stop().then(() => {
          ended = true;
        });
        await new Promise((resolve) => {
          setTimeout(resolve, 20);
        });
        during = ended ? 1 : 2;
      }
    };
    platform.vault.put("a.md", "changed");
    await app.syncNow();
    await stopped;
    expect(during).toBe(2);
    const requests = server.requests.length;
    platform.timers.pass(3_600_000);
    await quiet(app);
    expect(server.requests).toHaveLength(requests);
    expect(platform.timers.planned).toBe(0);
  });

  test("an end during the start leaves nothing behind", async () => {
    const { platform, app, server } = await scene();
    await app.stop();
    const requests = server.requests.length;
    const again = new App(platform, null);
    const started = again.start();
    await again.stop();
    await started;
    await quiet(again);
    platform.timers.pass(3_600_000);
    await quiet(again);
    expect(server.requests).toHaveLength(requests);
    expect(platform.timers.planned).toBe(0);
  });

  test("an end during an unlock leaves nothing behind", async () => {
    const { platform, app, server, recoveryKey } = await scene();
    await app.lock(null);
    const unlocked = app.unlock(recoveryKey).catch(() => undefined);
    await app.stop();
    await unlocked;
    await quiet(app);
    const requests = server.requests.length;
    platform.timers.pass(3_600_000);
    await quiet(app);
    expect(server.requests).toHaveLength(requests);
    expect(platform.timers.planned).toBe(0);
  });

  test("two devices of the same clock do not wake each other", async () => {
    const { account, platform, app, recoveryKey } = await scene();
    const { timers } = platform;
    const phone = new FakePlatform(account, { name: "Phone", timers });
    const other = await joinVault(phone, recoveryKey);
    await app.stop();
    expect(timers.planned).toBe(1);
    await other.app.stop();
    expect(timers.planned).toBe(0);
  });
});
