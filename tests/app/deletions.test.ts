import { describe, expect, test } from "vitest";
import type { App } from "../../src/core/app/app.js";
import {
  createVault,
  FakeAccount,
  FakePlatform,
  joinVault,
  launch,
  settle,
  Timers,
} from "../helpers/fake-platform.js";

/**
 * The number of files that disappear: enough to ask a question.
 */
const GONE = 12;

/**
 * A device that deleted many files, and another one that has them.
 */
interface Scene {
  /**
   * The clock of both devices.
   */
  timers: Timers;

  /**
   * The device where the files were deleted.
   */
  laptop: FakePlatform;

  /**
   * The plugin of that device.
   */
  one: App;

  /**
   * The other device.
   */
  phone: FakePlatform;

  /**
   * The plugin of the other device.
   */
  two: App;
}

/**
 * Delete many files on one of two devices.
 *
 * @returns Both devices, with the question open on the first one.
 */
async function scene(): Promise<Scene> {
  const timers = new Timers();
  const account = new FakeAccount();
  const laptop = new FakePlatform(account, { timers });
  for (let n = 0; n < 20; n++) {
    laptop.vault.put(`${n}.md`, `note ${n}`);
  }
  const { app: one, recoveryKey } = await createVault(laptop);
  const phone = new FakePlatform(account, { name: "Phone", timers });
  const { app: two } = await joinVault(phone, recoveryKey);
  for (let n = 0; n < GONE; n++) {
    laptop.vault.delete(`${n}.md`);
  }
  laptop.vault.put("19.md", "changed at the same time");
  await settle(one, timers);
  await settle(two, timers);
  return { timers, laptop, one, phone, two };
}

/**
 * Count the files of a device.
 *
 * @param platform The device.
 * @returns The number of files.
 */
function count(platform: FakePlatform): number {
  return platform.vault.snapshot().size;
}

describe("many deletions at once", () => {
  test("they wait for a decision, and the rest goes on", async () => {
    const { timers, laptop, one, phone, two } = await scene();
    expect(one.status()).toMatchObject({
      activity: { kind: "synced" },
      deletions: GONE,
    });
    const held = one.heldDeletions();
    expect(held).toHaveLength(GONE);
    expect(held.every(({ side }) => side === "local")).toBe(true);
    const paths = held.map(({ path }) => path);
    expect(paths).toEqual([...paths].sort());
    expect(count(phone)).toBe(20);
    expect(phone.vault.text("19.md")).toBe("changed at the same time");
    expect(two.status().deletions).toBe(0);

    // Deciding later is possible, even after a restart.
    await one.stop();
    const again = await launch(laptop);
    await settle(again, timers);
    expect(again.status().deletions).toBe(GONE);
    expect(count(phone)).toBe(20);
    await again.stop();
    await two.stop();
  });

  test("accepted: they leave, and the other device asks its own question", async () => {
    const { timers, laptop, one, phone, two } = await scene();
    await one.decideDeletions("delete");
    await settle(one, timers);
    expect(one.status().deletions).toBe(0);
    expect(one.deletedFiles()).toHaveLength(GONE);
    expect(count(laptop)).toBe(20 - GONE);
    await settle(two, timers);
    expect(two.status().deletions).toBe(GONE);
    expect(two.heldDeletions().every(({ side }) => side === "remote")).toBe(
      true,
    );
    expect(count(phone)).toBe(20);

    await two.decideDeletions("delete");
    await settle(two, timers);
    expect(two.status().deletions).toBe(0);
    expect(count(phone)).toBe(20 - GONE);
    expect(phone.vault.trash).toHaveLength(GONE);
    await one.stop();
    await two.stop();
  });

  test("refused where they were made: the files come back on the disk", async () => {
    const { timers, laptop, one, phone, two } = await scene();
    await one.decideDeletions("restore");
    await settle(one, timers);
    expect(one.status().deletions).toBe(0);
    expect(count(laptop)).toBe(20);
    expect(laptop.vault.text("3.md")).toBe("note 3");
    expect(one.deletedFiles()).toEqual([]);
    await settle(two, timers);
    expect(two.status().deletions).toBe(0);
    expect(count(phone)).toBe(20);
    await one.stop();
    await two.stop();
  });

  test("refused where they arrive: the files come back everywhere", async () => {
    const { timers, laptop, one, phone, two } = await scene();
    await one.decideDeletions("delete");
    await settle(one, timers);
    await settle(two, timers);
    await two.decideDeletions("restore");
    await settle(two, timers);
    expect(count(phone)).toBe(20);
    expect(two.status().deletions).toBe(0);
    await settle(one, timers);
    expect(count(laptop)).toBe(20);
    expect(one.fileHistory("3.md").map(({ kind }) => kind)).toEqual([
      "restored",
      "deleted",
      "created",
    ]);
    await one.stop();
    await two.stop();
  });
});
