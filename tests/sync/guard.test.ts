import { beforeEach, describe, expect, test } from "vitest";
import { Clock, Device, settle } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import {
  actAt,
  killAt,
  revisionOf,
  storedValue,
  versionsOn,
  whileClosed,
} from "../helpers/journal.js";
import { seedKeyring } from "../helpers/seed.js";

/**
 * The time that every device shares.
 */
let clock: Clock;

/**
 * The server of the vault.
 */
let server: FakeServer;

/**
 * The first device.
 */
let laptop: Device;

/**
 * The second device.
 */
let phone: Device;

beforeEach(async () => {
  clock = new Clock();
  server = new FakeServer({ now: clock.now });
  await seedKeyring(server);
  laptop = await Device.start(server, clock, { name: "Laptop", seed: 1 });
  phone = await Device.start(server, clock, { name: "Phone", seed: 2 });
});

/**
 * Agree on numbered notes.
 *
 * @param count The number of notes.
 */
async function begin(count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    laptop.vault.put(`${i}.md`, `note ${i}`);
  }
  await settle([laptop, phone], 2);
}

/**
 * Delete the first notes in Obsidian.
 *
 * @param device The device of the user.
 * @param count The number of notes to delete.
 * @param from The number of the first one.
 */
function remove(device: Device, count: number, from = 0): void {
  for (let i = from; i < from + count; i++) {
    device.vault.delete(`${i}.md`);
  }
}

/**
 * Get the paths of the deletions that wait for a decision.
 *
 * @param device The device that asks.
 * @returns The paths, in the order of the question.
 */
async function heldBy(device: Device): Promise<string[]> {
  return ((await storedValue(device, "held")) ?? []).map(({ path }) => path);
}

/**
 * Name the first notes.
 *
 * @param count The number of notes.
 * @returns The paths, sorted.
 */
function names(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${i}.md`).sort();
}

describe("the thresholds", () => {
  /**
   * The number of tracked files, the number of deletions, and the decision.
   */
  const CASES: [total: number, deleted: number, asks: boolean][] = [
    [20, 9, false],
    [40, 10, true],
    [41, 10, false],
    [500, 99, false],
    [500, 100, true],
  ];

  for (const [total, deleted, asks] of CASES) {
    const verb = asks ? "wait" : "pass";

    test(`${deleted} deletions of ${total} files made here ${verb}`, async () => {
      await begin(total);
      remove(laptop, deleted);
      await laptop.sync();
      expect(await heldBy(laptop)).toEqual(asks ? names(deleted) : []);
      const gone = (await versionsOn(server)).filter((v) => v.deleted);
      expect(gone).toHaveLength(asks ? 0 : deleted);
    });

    test(`${deleted} deletions of ${total} files made elsewhere ${verb}`, async () => {
      await begin(total);
      laptop.settings.confirmMassDeletions = false;
      remove(laptop, deleted);
      await laptop.sync();
      await phone.sync();
      expect(await heldBy(phone)).toEqual(asks ? names(deleted) : []);
      expect(phone.paths()).toHaveLength(asks ? total : total - deleted);
    });
  }

  test("a vault that looks empty always waits, whatever the number of files", async () => {
    await begin(3);
    whileClosed(laptop, (vault) => {
      for (const path of laptop.paths()) {
        vault.delete(path);
      }
    });
    for (let turn = 0; turn < 3; turn++) {
      await laptop.sync();
    }
    expect(await heldBy(laptop)).toEqual(names(3));
    await phone.sync();
    expect(phone.paths()).toEqual(names(3));
  });

  test("nothing waits when the user turned the question off", async () => {
    await begin(20);
    laptop.settings.confirmMassDeletions = false;
    phone.settings.confirmMassDeletions = false;
    remove(laptop, 15);
    await settle([laptop, phone], 1);
    expect(phone.paths()).toHaveLength(5);
  });

  test("files that became one on both devices are not deletions", async () => {
    for (const device of [laptop, phone]) {
      for (let i = 0; i < 15; i++) {
        device.vault.put(`${i}.md`, `note ${i}`);
      }
    }
    const reached = actAt(
      laptop,
      { side: "remote", method: "applyWrites", when: "before" },
      async () => {
        await phone.cycle();
      },
    );
    await settle([laptop, phone]);
    expect(reached()).toBe(true);
    const files = (await versionsOn(server)).map(({ file }) => file);
    expect(new Set(files).size).toBe(30);
    expect(await heldBy(laptop)).toEqual([]);
    expect(await heldBy(phone)).toEqual([]);
    expect(laptop.paths()).toEqual(names(15));
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });
});

describe("while the question is open", () => {
  test("everything else goes on, in both directions", async () => {
    await begin(20);
    remove(laptop, 12);
    laptop.vault.put("12.md", "modified");
    laptop.vault.rename("13.md", "renamed.md");
    laptop.vault.put("new.md", "new");
    phone.vault.put("14.md", "modified on the phone");
    await settle([laptop, phone]);
    expect(await heldBy(laptop)).toEqual(names(12));
    expect(phone.vault.text("12.md")).toBe("modified");
    expect(phone.vault.text("renamed.md")).toBe("note 13");
    expect(phone.vault.text("new.md")).toBe("new");
    expect(laptop.vault.text("14.md")).toBe("modified on the phone");
    expect(phone.paths()).toHaveLength(21);
    expect(laptop.paths()).toHaveLength(9);
  });

  test("deciding later changes nothing, even after a restart", async () => {
    await begin(20);
    remove(laptop, 12);
    await laptop.sync();
    const held = await storedValue(laptop, "held");
    const rev = await revisionOf(server);
    for (let turn = 0; turn < 3; turn++) {
      await laptop.restart();
      await laptop.sync();
      await phone.sync();
    }
    expect(await storedValue(laptop, "held")).toEqual(held);
    expect(await revisionOf(server)).toBe(rev);
    expect(phone.paths()).toHaveLength(20);
    expect(laptop.paths()).toHaveLength(8);
  });

  test("one more deletion joins the question", async () => {
    await begin(20);
    remove(laptop, 12);
    await laptop.sync();
    remove(laptop, 1, 12);
    await laptop.sync();
    expect(await heldBy(laptop)).toEqual(names(13));
    await phone.sync();
    expect(phone.paths()).toHaveLength(20);
  });

  test("a file that came back leaves the question", async () => {
    await begin(20);
    remove(laptop, 12);
    await laptop.sync();
    laptop.vault.restore("3.md");
    await settle([laptop, phone]);
    expect(await heldBy(laptop)).toEqual(
      names(12).filter((path) => path !== "3.md"),
    );
    expect(laptop.vault.text("3.md")).toBe("note 3");
    expect(phone.paths()).toHaveLength(20);
  });
});

describe("the answers to deletions made here", () => {
  test("deleting sends them all, and asks nothing again", async () => {
    await begin(20);
    remove(laptop, 12);
    await laptop.sync();
    await laptop.engine.decide("delete");
    await laptop.sync();
    expect(await heldBy(laptop)).toEqual([]);
    expect(
      (await versionsOn(server)).filter(({ deleted }) => deleted),
    ).toHaveLength(12);
    expect(await storedValue(laptop, "approved")).toEqual([]);
  });

  test("restoring writes the files again, and sends nothing", async () => {
    await begin(20);
    const before = laptop.vault.snapshot();
    const rev = await revisionOf(server);
    remove(laptop, 12);
    await laptop.sync();
    await laptop.engine.decide("restore");
    await laptop.sync();
    expect(laptop.vault.snapshot()).toEqual(before);
    expect(await heldBy(laptop)).toEqual([]);
    expect(await revisionOf(server)).toBe(rev);
    await laptop.sync();
    expect(await heldBy(laptop)).toEqual([]);
  });

  test("a file modified elsewhere while it waited survives the deletion", async () => {
    await begin(20);
    remove(laptop, 12);
    await laptop.sync();
    phone.vault.put("5.md", "modified on the phone");
    await phone.sync();
    await laptop.sync();
    await laptop.engine.decide("delete");
    phone.settings.confirmMassDeletions = false;
    await settle([laptop, phone]);
    expect(phone.vault.text("5.md")).toBe("modified on the phone");
    expect(phone.paths()).toHaveLength(9);
    expect(laptop.vault.snapshot()).toEqual(phone.vault.snapshot());
  });

  test("an approval covers several batches and a restart, without a new question", async () => {
    await begin(700);
    remove(laptop, 620);
    await laptop.sync();
    expect(await heldBy(laptop)).toHaveLength(620);
    await laptop.engine.decide("delete");
    expect(
      await killAt(laptop, {
        side: "remote",
        method: "applyWrites",
        when: "before",
        skip: 1,
      }),
    ).toBe(true);
    const gone = async (): Promise<number> =>
      (await versionsOn(server)).filter(({ deleted }) => deleted).length;
    expect(await gone()).toBeGreaterThan(0);
    expect(await gone()).toBeLessThan(620);
    await laptop.sync();
    expect(await heldBy(laptop)).toEqual([]);
    expect(await gone()).toBe(620);
  });

  test("a deletion outside of the approved ones is counted on its own", async () => {
    await begin(40);
    remove(laptop, 12);
    await laptop.sync();
    await laptop.engine.decide("delete");
    remove(laptop, 11, 12);
    await laptop.sync();
    expect(await heldBy(laptop)).toEqual(
      names(23).filter((path) => Number.parseInt(path) >= 12),
    );
    expect(
      (await versionsOn(server)).filter(({ deleted }) => deleted),
    ).toHaveLength(12);
  });
});

describe("the answers to deletions made elsewhere", () => {
  /**
   * Delete notes on the laptop, and let the phone ask.
   *
   * @param total The number of notes.
   * @param count The number of deletions.
   */
  async function ask(total: number, count: number): Promise<void> {
    await begin(total);
    laptop.settings.confirmMassDeletions = false;
    remove(laptop, count);
    await laptop.sync();
    await phone.sync();
    expect(await heldBy(phone)).toHaveLength(count);
    expect(phone.paths()).toHaveLength(total);
  }

  test("deleting moves the files to the trash", async () => {
    await ask(20, 12);
    await phone.engine.decide("delete");
    await phone.sync();
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    expect(phone.vault.trash).toHaveLength(12);
    expect(await heldBy(phone)).toEqual([]);
    expect(await storedValue(phone, "approved")).toEqual([]);
  });

  test("an interrupted deletion goes on without a new question", async () => {
    await ask(20, 12);
    await phone.engine.decide("delete");
    expect(
      await killAt(phone, {
        side: "vault",
        method: "remove",
        when: "after",
        skip: 1,
      }),
    ).toBe(true);
    await phone.sync();
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    expect(await heldBy(phone)).toEqual([]);
  });

  test("restoring brings the files back on every device", async () => {
    await ask(20, 12);
    const before = phone.vault.snapshot();
    await phone.engine.decide("restore");
    await settle([phone, laptop]);
    expect(phone.vault.snapshot()).toEqual(before);
    expect(laptop.vault.snapshot()).toEqual(before);
    expect(phone.vault.trash).toEqual([]);
    expect(await heldBy(phone)).toEqual([]);
    expect(
      (await versionsOn(server)).filter(({ origin }) => origin === "restore"),
    ).toHaveLength(12);
  });

  test("a held file modified here is kept", async () => {
    await ask(20, 12);
    phone.vault.put("5.md", "still useful");
    await settle([phone, laptop]);
    expect(laptop.vault.text("5.md")).toBe("still useful");
    await phone.engine.decide("delete");
    await settle([phone, laptop]);
    expect(phone.vault.text("5.md")).toBe("still useful");
    expect(phone.paths()).toHaveLength(9);
  });
});
