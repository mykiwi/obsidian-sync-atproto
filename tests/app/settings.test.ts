import { describe, expect, test } from "vitest";
import { App } from "../../src/core/app/app.js";
import { defaultSettings, readSettings } from "../../src/core/app/settings.js";
import {
  createVault,
  FakeAccount,
  FakePlatform,
  launch,
  quiet,
  settle,
} from "../helpers/fake-platform.js";

/**
 * The size of a mebibyte.
 */
const MIB = 1024 * 1024;

describe("stored settings", () => {
  test("a new installation gets the documented values", () => {
    expect(defaultSettings(false)).toEqual({
      autoSync: true,
      delayMs: 10_000,
      exclusions: [],
      maxSize: 1800 * MIB,
      confirmMassDeletions: true,
    });
    expect(defaultSettings(true).maxSize).toBe(20 * MIB);
  });

  for (const value of [
    null,
    undefined,
    "text",
    12,
    [],
    {},
    {
      autoSync: "yes",
      delayMs: "10",
      exclusions: "folder",
      maxSize: null,
      confirmMassDeletions: 1,
    },
    { delayMs: Number.NaN, maxSize: Number.POSITIVE_INFINITY },
    { delayMs: -1, maxSize: 0 },
    { delayMs: 999, maxSize: 1e300 },
  ]) {
    test(`${JSON.stringify(value)} gives the default values`, () => {
      expect(readSettings(value, false)).toEqual(defaultSettings(false));
    });
  }

  test("the limit can be as large as what one commit can name", () => {
    for (const mobile of [false, true]) {
      const read = (maxSize: number): number =>
        readSettings({ maxSize }, mobile).maxSize;
      expect(read(50 * MIB)).toBe(50 * MIB);
      expect(read(1800 * MIB)).toBe(1800 * MIB);
      expect(read(1800 * MIB + 1)).toBe(defaultSettings(mobile).maxSize);
    }
  });

  test("each good value is kept, whatever the others are", () => {
    expect(
      readSettings(
        {
          autoSync: false,
          delayMs: "soon",
          exclusions: [" Private ", 3, "", null, "*.tmp"],
          maxSize: 5 * MIB + 0.5,
          unknown: { nested: true },
        },
        false,
      ),
    ).toEqual({
      autoSync: false,
      delayMs: 10_000,
      exclusions: ["Private", "*.tmp"],
      maxSize: 5 * MIB,
      confirmMassDeletions: true,
    });
  });

  test("the plugin starts whatever the file holds", async () => {
    for (const settings of [null, "text", [1], { delayMs: {} }]) {
      const platform = new FakePlatform(new FakeAccount());
      const app = new App(platform, settings);
      await app.start();
      expect(app.settings()).toEqual(defaultSettings(false));
      expect(app.status().activity.kind).toBe("not-set-up");
      // Reading is not a reason to write.
      expect(platform.settings).toBeNull();
      await app.stop();
    }
  });
});

describe("a change of settings", () => {
  test("it is saved, and survives a restart", async () => {
    const platform = new FakePlatform(new FakeAccount());
    platform.vault.put("a.md", "note");
    const { app } = await createVault(platform);
    await app.updateSettings({ delayMs: 60_000, exclusions: ["Private"] });
    expect(platform.settings).toEqual({
      ...defaultSettings(false),
      delayMs: 60_000,
      exclusions: ["Private"],
    });
    await app.stop();
    const again = await launch(platform);
    expect(again.settings().delayMs).toBe(60_000);
    // What the caller does with its copy changes nothing.
    again.settings().exclusions.push("Other");
    expect(again.settings().exclusions).toEqual(["Private"]);
    await again.stop();
  });

  test("the engine follows it at once", async () => {
    const platform = new FakePlatform(new FakeAccount());
    platform.vault.put("a.md", "note");
    const { app } = await createVault(platform);
    await app.updateSettings({ exclusions: ["Private"], maxSize: 10 });
    platform.vault.put("Private/b.md", "hidden");
    platform.vault.put("large.md", "more than ten bytes");
    platform.vault.put("small.md", "small");
    await settle(app, platform.timers);
    expect(app.fileHistory("Private/b.md")).toEqual([]);
    expect(app.fileHistory("large.md")).toEqual([]);
    expect(app.fileHistory("small.md")).toHaveLength(1);
    expect(app.problems().map(({ path, code }) => [path, code])).toContainEqual(
      ["large.md", "too-large"],
    );
    app.adoptSettings({ exclusions: [], maxSize: MIB });
    await settle(app, platform.timers);
    expect(app.fileHistory("Private/b.md")).toHaveLength(1);
    expect(app.fileHistory("large.md")).toHaveLength(1);
    expect(app.problems()).toEqual([]);
    await app.stop();
  });

  test("the new delay counts from the next modification", async () => {
    const platform = new FakePlatform(new FakeAccount());
    platform.vault.put("a.md", "note");
    const { app } = await createVault(platform);
    await app.updateSettings({ delayMs: 2_000 });
    await quiet(app);
    platform.vault.put("a.md", "changed");
    app.changed(false);
    platform.timers.pass(2_000);
    await quiet(app);
    expect(app.fileHistory("a.md")).toHaveLength(2);
    await app.stop();
  });
});

describe("without automatic synchronization", () => {
  /**
   * The ways in which the setting can be turned off.
   */
  const ways: [string, (app: App) => Promise<void> | void][] = [
    ["here", (app) => app.updateSettings({ autoSync: false })],
    [
      "by another synchronization tool",
      (app) => {
        app.adoptSettings({ autoSync: false });
      },
    ],
  ];

  for (const [name, turnOff] of ways) {
    test(`turned off ${name}, nothing leaves until the user asks`, async () => {
      const account = new FakeAccount();
      const platform = new FakePlatform(account);
      platform.vault.put("a.md", "note");
      const { app } = await createVault(platform);
      await turnOff(app);
      await quiet(app);
      const [server] = account.vaults.values();
      const requests = server!.requests.length;
      platform.vault.put("a.md", "not to be sent yet");
      app.changed(false);
      app.flush();
      await app.wake();
      platform.timers.pass(3_600_000);
      await quiet(app);
      expect(server!.requests).toHaveLength(requests);
      expect(app.fileHistory("a.md")).toHaveLength(1);
      await app.syncNow();
      expect(app.fileHistory("a.md")).toHaveLength(2);
      platform.vault.put("a.md", "not either");
      platform.timers.pass(3_600_000);
      await quiet(app);
      expect(app.fileHistory("a.md")).toHaveLength(2);
      await app.stop();
    });
  }

  test("turned on again, it goes on at once", async () => {
    const platform = new FakePlatform(new FakeAccount());
    platform.vault.put("a.md", "note");
    const { app } = await createVault(platform);
    await app.updateSettings({ autoSync: false });
    platform.timers.pass(3_600_000);
    await quiet(app);
    platform.vault.put("a.md", "changed");
    await app.updateSettings({ autoSync: true });
    await quiet(app);
    expect(app.fileHistory("a.md")).toHaveLength(2);
    await app.stop();
  });
});
