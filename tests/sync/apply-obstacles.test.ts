import { beforeEach, describe, expect, test } from "vitest";
import { Clock, Device, settle } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import type { FakeVaultOptions } from "../helpers/fake-vault.js";
import {
  problemsOf,
  sharedPaths,
  storedValue,
  versionsOn,
} from "../helpers/journal.js";
import { textsOf } from "../helpers/scenes.js";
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
 * The device whose user works.
 */
let laptop: Device;

/**
 * The device whose disk is in an unusual state.
 */
let phone: Device;

/**
 * Start two devices on an empty vault.
 *
 * @param vault The options of the disk of the second one.
 */
async function open(vault: FakeVaultOptions = {}): Promise<void> {
  clock = new Clock();
  server = new FakeServer({ now: clock.now });
  await seedKeyring(server);
  laptop = await Device.start(server, clock, { name: "Laptop", seed: 1 });
  phone = await Device.start(server, clock, { name: "Phone", seed: 2, vault });
}

beforeEach(() => open());

/**
 * Get the codes of the problems that a device lists for a path.
 *
 * @param device The device to look at.
 * @param path The path shown to the user.
 * @returns The codes, sorted: a file and the one that waits for its path are
 *   two problems.
 */
async function codesAt(device: Device, path: string): Promise<string[]> {
  const rows = await device.store.readAll("problems");
  return [...rows.values()]
    .filter((problem) => problem.path === path)
    .map(({ code }) => code)
    .sort();
}

/**
 * Run cycles that must all end without asking for another one.
 *
 * @param device The device whose disk cannot be changed.
 */
async function expectRest(device: Device): Promise<void> {
  for (let turn = 0; turn < 3; turn++) {
    const { outcome, again, applied } = await device.cycle();
    expect({ outcome, again, applied }).toEqual({
      outcome: { kind: "done" },
      again: false,
      applied: 0,
    });
  }
}

describe("a path held by a file that this device does not send", () => {
  for (const first of [true, false]) {
    test(`a file that is too large stays, ${first ? "from the first synchronization" : "later"}`, async () => {
      if (!first) {
        await settle([laptop, phone]);
      }
      laptop.vault.put("clip.bin", "small");
      laptop.vault.put("n.md", "note");
      await laptop.sync();
      phone.settings.maxSize = 100;
      const large = "x".repeat(200);
      phone.vault.put("clip.bin", large);

      await phone.sync();
      expect(await codesAt(phone, "clip.bin")).toEqual([
        "case-clash",
        "too-large",
      ]);
      expect(textsOf(phone)).toEqual({ "clip.bin": large, "n.md": "note" });
      expect(await storedValue(phone, "firstDone")).toBe(true);
      await expectRest(phone);

      phone.vault.rename("clip.bin", "long clip.bin");
      await phone.sync();
      expect(textsOf(phone)).toEqual({
        "clip.bin": "small",
        "long clip.bin": large,
        "n.md": "note",
      });
      expect(await codesAt(phone, "clip.bin")).toEqual([]);
    });
  }

  test("a file that cannot be read stays, then both contents are kept", async () => {
    await settle([laptop, phone]);
    laptop.vault.put("n.md", "from the laptop");
    await laptop.sync();
    phone.vault.put("n.md", "from the phone");
    phone.vault.faults.set("n.md", "read");
    await phone.sync();
    expect(await codesAt(phone, "n.md")).toEqual(["case-clash", "read-failed"]);
    await expectRest(phone);

    phone.vault.faults.clear();
    await settle([phone, laptop]);
    expect(Object.values(textsOf(phone)).sort()).toEqual([
      "from the laptop",
      "from the phone",
    ]);
    expect(textsOf(laptop)).toEqual(textsOf(phone));
    expect(await problemsOf(phone)).toEqual({});
  });
});

describe("a path held by a folder", () => {
  for (const kind of ["new", "renamed"]) {
    test(`a ${kind} file waits, and arrives once the folder is gone`, async () => {
      laptop.vault.put("n.md", "note");
      await settle([laptop, phone]);
      phone.vault.makeFolder("Projects");
      if (kind === "new") {
        laptop.vault.put("Projects", "a file");
      } else {
        laptop.vault.rename("n.md", "Projects");
      }
      await laptop.sync();
      await phone.sync();
      expect(await problemsOf(phone)).toEqual({ Projects: "case-clash" });
      expect(textsOf(phone)).toEqual({ "n.md": "note" });
      await expectRest(phone);

      phone.vault.delete("Projects");
      await phone.sync();
      expect(textsOf(phone)).toEqual(textsOf(laptop));
      expect(await problemsOf(phone)).toEqual({});
    });
  }
});

describe("a path held by another synchronized file", () => {
  test("a new note at the path of one that left for an excluded folder is listed", async () => {
    laptop.vault.put("n.md", "old note");
    await settle([laptop, phone]);
    laptop.settings.exclusions = ["Private"];
    await laptop.sync();
    phone.vault.rename("n.md", "Private/n.md");
    phone.vault.put("n.md", "another note");
    await phone.sync();
    await laptop.sync();
    expect(textsOf(laptop)).toEqual({ "n.md": "old note" });
    // The old note cannot leave, so the new one cannot arrive.
    const problems = [...laptop.engine.state.problems.values()];
    expect(problems.map(({ code }) => code).sort()).toEqual([
      "case-clash",
      "excluded",
    ]);
    await expectRest(laptop);

    laptop.settings.exclusions = [];
    await settle([laptop, phone]);
    expect(textsOf(laptop)).toEqual({
      "Private/n.md": "old note",
      "n.md": "another note",
    });
    expect(await problemsOf(laptop)).toEqual({});
  });

  test("the same notes in two folders that differ by case are never deleted elsewhere", async () => {
    await open({ ignoreCase: true });
    const notes: Record<string, string> = {};
    for (const name of ["a", "b", "c", "d", "e", "f"]) {
      notes[`Notes/${name}.md`] = `template ${name}`;
      notes[`notes/${name}.md`] = `template ${name}`;
    }
    for (const [path, text] of Object.entries(notes)) {
      laptop.vault.put(path, text);
    }
    await laptop.sync();
    const versions = await versionsOn(server);
    await settle([phone, laptop]);
    expect(phone.paths()).toHaveLength(6);
    expect(Object.values(await problemsOf(phone))).toEqual(
      Array.from({ length: 6 }, () => "case-clash"),
    );
    expect(await sharedPaths(phone)).toEqual([]);
    expect(await versionsOn(server)).toEqual(versions);
    expect(textsOf(laptop)).toEqual(notes);
  });

  test("two folders that differ by case give one note, and a problem for the other", async () => {
    await open({ ignoreCase: true });
    laptop.vault.put("Notes/a.md", "upper");
    laptop.vault.put("notes/a.md", "lower");
    await laptop.sync();
    await phone.sync();
    expect(phone.paths()).toHaveLength(1);
    expect(Object.values(await problemsOf(phone))).toEqual(["case-clash"]);
    await expectRest(phone);
    const versions = await versionsOn(server);
    await settle([laptop, phone]);
    expect(await versionsOn(server)).toEqual(versions);
    expect(textsOf(laptop)).toEqual({
      "Notes/a.md": "upper",
      "notes/a.md": "lower",
    });
  });
});
