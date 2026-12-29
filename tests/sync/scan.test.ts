import { beforeEach, describe, expect, test } from "vitest";
import { Clock, Device, settle } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import {
  actAt,
  entryAt,
  killAt,
  listPacks,
  offline,
  type Place,
  problemsOf,
  revisionOf,
  type ServerVersion,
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
 * The device whose disk changes.
 */
let laptop: Device;

/**
 * The device that shows what was sent.
 */
let phone: Device;

/**
 * The moment of a scan when the events of Obsidian are applied already.
 */
const LISTED = { side: "vault", method: "list", when: "after" } as const;

beforeEach(async () => {
  clock = new Clock();
  server = new FakeServer({ now: clock.now });
  await seedKeyring(server);
  laptop = await Device.start(server, clock, { name: "Laptop", seed: 1 });
  phone = await Device.start(server, clock, { name: "Phone", seed: 2 });
});

/**
 * Get the file identifier of a note of the laptop.
 *
 * @param path The path on its disk.
 * @returns The identifier, or `undefined` for a file that is not tracked.
 */
async function idOf(path: string): Promise<string | undefined> {
  return (await entryAt(laptop, path))?.file;
}

/**
 * Get the last version that the server has.
 *
 * @returns The version with the greatest key.
 */
async function lastVersion(): Promise<ServerVersion> {
  const versions = await versionsOn(server);
  return versions[versions.length - 1]!;
}

describe("renames", () => {
  test("a rename in Obsidian keeps the history and sends no content", async () => {
    laptop.vault.put("a.md", "content");
    await settle([laptop, phone]);
    const file = await idOf("a.md");
    const packs = await listPacks(server);
    laptop.vault.rename("a.md", "b.md");
    laptop.vault.rename("b.md", "dir/c.md");
    await laptop.cycle();
    expect(await lastVersion()).toMatchObject({ file, path: "dir/c.md" });
    expect(await listPacks(server)).toEqual(packs);
    await phone.sync();
    expect(phone.paths()).toEqual(["dir/c.md"]);
    expect(phone.vault.trash).toEqual([]);
  });

  test("a renamed folder renames each of its files", async () => {
    laptop.vault.put("old/a.md", "A");
    laptop.vault.put("old/sub/b.md", "B");
    laptop.vault.put("c.md", "C");
    await settle([laptop, phone]);
    const files = [await idOf("old/a.md"), await idOf("old/sub/b.md")];
    laptop.vault.rename("old", "new");
    await settle([laptop, phone]);
    expect(phone.paths()).toEqual(["c.md", "new/a.md", "new/sub/b.md"]);
    expect([await idOf("new/a.md"), await idOf("new/sub/b.md")]).toEqual(files);
  });

  test("a file renamed and modified in the same time keeps its history", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const file = await idOf("a.md");
    laptop.vault.rename("a.md", "b.md");
    laptop.vault.put("b.md", "two");
    await settle([laptop, phone]);
    expect(await lastVersion()).toMatchObject({ file, path: "b.md" });
    expect(phone.vault.text("b.md")).toBe("two");
    expect(phone.paths()).toEqual(["b.md"]);
  });

  test("a rename made while Obsidian was closed is recognized by the content", async () => {
    laptop.vault.put("a.md", "content");
    await settle([laptop, phone]);
    const file = await idOf("a.md");
    whileClosed(laptop, (vault) => vault.rename("a.md", "dir/b.md"));
    await laptop.restart();
    await laptop.cycle();
    expect(await lastVersion()).toMatchObject({ file, path: "dir/b.md" });
    await phone.sync();
    expect(phone.paths()).toEqual(["dir/b.md"]);
    expect(phone.vault.trash).toEqual([]);
  });

  test("two missing files are never matched with one new file", async () => {
    laptop.vault.put("a.md", "same");
    laptop.vault.put("b.md", "same");
    await settle([laptop, phone]);
    const files = [await idOf("a.md"), await idOf("b.md")];
    whileClosed(laptop, (vault) => {
      vault.delete("a.md");
      vault.rename("b.md", "c.md");
    });
    await settle([laptop, phone]);
    expect(files).not.toContain(await idOf("c.md"));
    expect(phone.paths()).toEqual(["c.md"]);
    expect(phone.vault.text("c.md")).toBe("same");
  });

  test("one missing file is never matched with two new files", async () => {
    laptop.vault.put("a.md", "same");
    await settle([laptop, phone]);
    const file = await idOf("a.md");
    whileClosed(laptop, (vault) => {
      vault.rename("a.md", "b.md");
      vault.put("c.md", "same");
    });
    await settle([laptop, phone]);
    expect([await idOf("b.md"), await idOf("c.md")]).not.toContain(file);
    expect(phone.paths()).toEqual(["b.md", "c.md"]);
  });

  test("empty files are never matched", async () => {
    laptop.vault.put("a.md", "");
    laptop.vault.put("other.md", "stays");
    await settle([laptop, phone]);
    const file = await idOf("a.md");
    whileClosed(laptop, (vault) => vault.rename("a.md", "b.md"));
    await settle([laptop, phone]);
    expect(await idOf("b.md")).not.toBe(file);
    expect(phone.paths()).toEqual(["b.md", "other.md"]);
    expect(phone.vault.text("b.md")).toBe("");
  });

  test("a new note at the old path of a renamed one is another file", async () => {
    laptop.vault.put("a.md", "first");
    await settle([laptop, phone]);
    const file = await idOf("a.md");
    laptop.vault.rename("a.md", "b.md");
    laptop.vault.put("a.md", "second");
    await settle([laptop, phone]);
    expect(await idOf("b.md")).toBe(file);
    expect(await idOf("a.md")).not.toBe(file);
    expect(phone.vault.text("a.md")).toBe("second");
    expect(phone.vault.text("b.md")).toBe("first");
  });

  for (const closed of [false, true]) {
    test(`a file moved to an excluded path ${closed ? "while Obsidian was closed" : "in Obsidian"} is frozen there, not deleted`, async () => {
      laptop.settings.exclusions = ["private"];
      laptop.vault.put("a.md", "one");
      await settle([laptop, phone]);
      const rev = await revisionOf(server);
      if (closed) {
        whileClosed(laptop, (vault) => vault.rename("a.md", "private/a.md"));
      } else {
        laptop.vault.rename("a.md", "private/a.md");
      }
      await settle([laptop, phone]);
      expect(await revisionOf(server)).toBe(rev);
      expect(phone.vault.text("a.md")).toBe("one");

      phone.vault.put("a.md", "two");
      await settle([phone, laptop]);
      expect(laptop.paths()).toEqual(["private/a.md"]);
      expect(laptop.vault.text("private/a.md")).toBe("one");

      laptop.vault.rename("private/a.md", "a.md");
      await settle([laptop, phone]);
      expect(laptop.paths()).toEqual(["a.md"]);
      expect(laptop.vault.text("a.md")).toBe("two");
      expect(phone.paths()).toEqual(["a.md"]);
    });
  }
});

describe("renames that a cycle did not finish to look at", () => {
  /**
   * Rename a folder by its case only, and run a cycle that something disturbs
   * just after the files were listed.
   *
   * @param disturb What happens there.
   */
  async function renameCase(disturb: () => void): Promise<void> {
    laptop.vault.put("Work/a.md", "a");
    laptop.vault.put("Work/b.md", "b");
    laptop.vault.put("x.md", "x");
    await settle([laptop, phone]);
    laptop.vault.rename("Work", "work");
    const reached = actAt(
      laptop,
      { side: "vault", method: "list", when: "after" },
      disturb,
    );
    await laptop.cycle();
    expect(reached()).toBe(true);
    await laptop.restart();
    await settle([laptop, phone]);
  }

  test("the new case of a folder is sent when another name moves meanwhile", async () => {
    await renameCase(() => laptop.vault.rename("x.md", "y.md"));
    expect(phone.paths()).toEqual(["work/a.md", "work/b.md", "y.md"]);
  });

  test("the new case of a folder is sent after an interruption", async () => {
    await renameCase(() => laptop.engine.interrupt());
    expect(phone.paths()).toEqual(["work/a.md", "work/b.md", "x.md"]);
    // The rename is over: nothing is left to say about it.
    expect((await entryAt(laptop, "work/a.md"))!.renamed).toBeUndefined();
  });
});

describe("deletions", () => {
  /**
   * Exclude a folder of templates, and make a note from one of them.
   */
  async function writeFromTemplate(): Promise<void> {
    for (const device of [laptop, phone]) {
      device.settings.exclusions = ["Templates"];
    }
    laptop.vault.put("Templates/Daily.md", "# Day");
    laptop.vault.put("day.md", "# Day");
    laptop.vault.put("b.md", "stays");
    await settle([laptop, phone]);
    expect(phone.paths()).toEqual(["b.md", "day.md"]);
  }

  test("a deleted note that has the content of an excluded file is deleted everywhere", async () => {
    await writeFromTemplate();
    laptop.vault.delete("day.md");
    await settle([laptop, phone]);
    expect(phone.paths()).toEqual(["b.md"]);
    expect(await problemsOf(laptop)).toEqual({});
  });

  test("the same deletion is found when Obsidian was closed", async () => {
    await writeFromTemplate();
    whileClosed(laptop, (vault) => vault.delete("day.md"));
    await laptop.restart();
    await settle([laptop, phone]);
    expect(phone.paths()).toEqual(["b.md"]);
  });

  for (const count of [1, 2]) {
    test(`${count} notes moved to an excluded folder by another program are not deleted, whatever interrupts the cycle`, async () => {
      await writeFromTemplate();
      for (let i = 0; i < count; i++) {
        laptop.vault.put(`old${i}.md`, "old");
      }
      await settle([laptop, phone]);
      const before = phone.paths();
      whileClosed(laptop, (vault) => {
        for (let i = 0; i < count; i++) {
          vault.rename(`old${i}.md`, `Templates/old${i}.md`);
        }
      });
      const reached = actAt(
        laptop,
        { side: "vault", method: "list", when: "after" },
        () => laptop.engine.interrupt(),
      );
      await laptop.cycle();
      expect(reached()).toBe(true);
      await settle([laptop, phone]);
      expect(phone.paths()).toEqual(before);
    });
  }

  test("a note moved to an excluded folder is not deleted by a state that never listed this folder", async () => {
    await writeFromTemplate();
    await laptop.store.write([
      { table: "meta", key: "ignored", value: undefined },
    ]);
    whileClosed(laptop, (vault) => vault.rename("b.md", "Templates/b.md"));
    await laptop.restart();
    await settle([laptop, phone]);
    expect(phone.paths()).toEqual(["b.md", "day.md"]);
  });

  test("a deletion seen in Obsidian is sent by the next cycle", async () => {
    laptop.vault.put("a.md", "content");
    laptop.vault.put("b.md", "stays");
    await settle([laptop, phone]);
    laptop.vault.delete("a.md");
    await laptop.cycle();
    await phone.sync();
    expect(phone.paths()).toEqual(["b.md"]);
    expect(phone.vault.trash.map(({ path }) => path)).toEqual(["a.md"]);
  });

  test("a deletion seen in Obsidian survives a restart before the cycle", async () => {
    laptop.vault.put("a.md", "content");
    laptop.vault.put("b.md", "stays");
    await settle([laptop, phone]);
    laptop.vault.delete("a.md");
    await laptop.restart();
    await laptop.cycle();
    await phone.sync();
    expect(phone.paths()).toEqual(["b.md"]);
  });

  test("a deletion seen in Obsidian survives the end of the app during the scan", async () => {
    laptop.vault.put("a.md", "content");
    laptop.vault.put("b.md", "stays");
    await settle([laptop, phone]);
    laptop.vault.delete("a.md");
    expect(await killAt(laptop, LISTED)).toBe(true);
    await laptop.cycle();
    await phone.sync();
    expect(phone.paths()).toEqual(["b.md"]);
  });

  test("a note that takes the path of a deleted one after such an end keeps its own history", async () => {
    laptop.vault.put("a.md", "note a");
    await laptop.sync();
    laptop.vault.put("b.md", "note b");
    await settle([laptop, phone]);
    const [a, b] = [await idOf("a.md"), await idOf("b.md")];
    laptop.vault.delete("b.md");
    expect(await killAt(laptop, LISTED)).toBe(true);
    laptop.vault.rename("a.md", "b.md");
    await settle([laptop, phone]);
    const versions = await versionsOn(server);
    const historyOf = (id: string | undefined): unknown[] =>
      versions
        .filter(({ file }) => file === id)
        .map(({ path, deleted }) => [path, deleted ?? false]);
    expect(historyOf(a)).toEqual([
      ["a.md", false],
      ["b.md", false],
    ]);
    expect(historyOf(b)).toEqual([
      ["b.md", false],
      ["b.md", true],
    ]);
    expect(phone.paths()).toEqual(["b.md"]);
    expect(phone.vault.text("b.md")).toBe("note a");
  });

  test("a deleted note that was written again has to be missing twice, like any other", async () => {
    laptop.vault.put("a.md", "content");
    laptop.vault.put("b.md", "stays");
    await settle([laptop, phone]);
    laptop.vault.delete("a.md");
    laptop.vault.put("a.md", "written again");
    const sending: Place = {
      side: "vault",
      method: "read",
      when: "after",
      skip: 1,
    };
    expect(await killAt(laptop, sending)).toBe(true);
    whileClosed(laptop, (vault) => vault.delete("a.md"));
    await laptop.cycle();
    await phone.sync();
    expect(phone.paths()).toEqual(["a.md", "b.md"]);
    await laptop.cycle();
    await phone.sync();
    expect(phone.paths()).toEqual(["b.md"]);
  });

  test("an absence that nobody announced is a deletion only when seen twice", async () => {
    laptop.vault.put("a.md", "content");
    laptop.vault.put("b.md", "stays");
    await settle([laptop, phone]);
    whileClosed(laptop, (vault) => vault.delete("a.md"));
    await laptop.restart();
    await laptop.cycle();
    await phone.sync();
    expect(phone.paths()).toEqual(["a.md", "b.md"]);
    await laptop.restart();
    await laptop.cycle();
    await phone.sync();
    expect(phone.paths()).toEqual(["b.md"]);
  });

  test("a file that comes back between two scans was never deleted", async () => {
    laptop.vault.put("a.md", "content");
    laptop.vault.put("b.md", "stays");
    await settle([laptop, phone]);
    const file = await idOf("a.md");
    const rev = await revisionOf(server);
    for (let turn = 0; turn < 2; turn++) {
      whileClosed(laptop, (vault) => vault.delete("a.md"));
      await laptop.cycle();
      whileClosed(laptop, (vault) => vault.restore("a.md"));
      await laptop.cycle();
    }
    expect(await revisionOf(server)).toBe(rev);
    expect(await idOf("a.md")).toBe(file);
  });

  test("a file that Obsidian does not index but that the disk has is not deleted", async () => {
    laptop.vault.put("a.md", "content");
    laptop.vault.put("b.md", "stays");
    await settle([laptop, phone]);
    const list = laptop.vault.list.bind(laptop.vault);
    laptop.vault.list = async () =>
      (await list()).filter(({ path }) => path !== "a.md");
    for (let turn = 0; turn < 3; turn++) {
      await laptop.cycle();
    }
    await phone.sync();
    expect(phone.paths()).toEqual(["a.md", "b.md"]);
    expect(laptop.vault.text("a.md")).toBe("content");
  });

  test("a file that a cloud service took away is frozen, not deleted", async () => {
    laptop.vault.put("a.md", "one");
    laptop.vault.put("b.md", "stays");
    await settle([laptop, phone]);
    laptop.vault.evict("a.md");
    for (let turn = 0; turn < 3; turn++) {
      await laptop.cycle();
    }
    phone.vault.put("a.md", "two");
    await settle([phone, laptop]);
    expect(phone.vault.text("a.md")).toBe("two");
    expect(laptop.paths()).toEqual(["b.md"]);
    expect(await problemsOf(laptop)).toEqual({ "a.md": "not-downloaded" });

    laptop.vault.download("a.md");
    await settle([laptop, phone]);
    expect(laptop.vault.text("a.md")).toBe("two");
    expect(await problemsOf(laptop)).toEqual({});
  });

  test("a note deleted then written again is a modification", async () => {
    laptop.vault.put("a.md", "one");
    laptop.vault.put("b.md", "stays");
    await settle([laptop, phone]);
    const file = await idOf("a.md");
    laptop.vault.delete("a.md");
    laptop.vault.put("a.md", "two");
    await settle([laptop, phone]);
    expect(await idOf("a.md")).toBe(file);
    expect(phone.vault.text("a.md")).toBe("two");
    expect(phone.paths()).toEqual(["a.md", "b.md"]);
  });

  test("a note taken out of the trash continues its history", async () => {
    laptop.vault.put("a.md", "content");
    laptop.vault.put("b.md", "stays");
    await settle([laptop, phone]);
    const file = await idOf("a.md");
    laptop.vault.delete("a.md");
    await settle([laptop, phone]);
    const packs = await listPacks(server);
    laptop.vault.restore("a.md");
    await settle([laptop, phone]);
    expect(await lastVersion()).toMatchObject({ file, origin: "restore" });
    expect(await listPacks(server)).toEqual(packs);
    expect(phone.vault.text("a.md")).toBe("content");
  });
});

describe("modifications", () => {
  test("a second change in the same instant and of the same size is seen", async () => {
    laptop.vault.put("a.md", "aaaa");
    await laptop.engine.cycle();
    laptop.vault.put("a.md", "bbbb");
    await laptop.sync();
    await phone.sync();
    expect(phone.vault.text("a.md")).toBe("bbbb");
  });

  test("a change between the look at the date and the reading is seen", async () => {
    laptop.vault.put("a.md", "aaaa");
    await settle([laptop, phone]);
    laptop.vault.put("a.md", "bbbb");
    const reached = actAt(
      laptop,
      { side: "vault", method: "read", when: "after" },
      () => laptop.vault.put("a.md", "cccc"),
    );
    await laptop.sync();
    expect(reached()).toBe(true);
    await laptop.sync();
    await phone.sync();
    expect(phone.vault.text("a.md")).toBe("cccc");
  });

  test("a change that kept the date and the size is found within a day", async () => {
    const date = clock.time;
    laptop.vault.put("a.md", "aaaa", date);
    await settle([laptop, phone]);
    laptop.vault.put("a.md", "bbbb", date);
    clock.pass(24 * 60 * 60 * 1000);
    await settle([laptop, phone]);
    expect(phone.vault.text("a.md")).toBe("bbbb");
  });

  test("a file written again with the same content sends nothing", async () => {
    laptop.vault.put("a.md", "same");
    await settle([laptop, phone]);
    const rev = await revisionOf(server);
    laptop.vault.put("a.md", "same");
    await settle([laptop, phone]);
    expect(await revisionOf(server)).toBe(rev);
  });

  test("the case of an existing parent folder is not a modification", async () => {
    const tablet = await Device.start(server, clock, {
      name: "Tablet",
      seed: 3,
      vault: { ignoreCase: true },
    });
    tablet.vault.makeFolder("notes");
    laptop.vault.put("Notes/a.md", "one");
    await settle([laptop, tablet]);
    expect(tablet.paths()).toEqual(["notes/a.md"]);
    expect(await entryAt(tablet, "notes/a.md")).toMatchObject({
      path: "Notes/a.md",
      localPath: "notes/a.md",
    });
    expect(await versionsOn(server)).toHaveLength(1);

    tablet.vault.put("notes/a.md", "two");
    await settle([tablet, laptop]);
    expect(await lastVersion()).toMatchObject({
      path: "Notes/a.md",
      device: "Tablet",
    });
    expect(laptop.paths()).toEqual(["Notes/a.md"]);

    // Renaming the folder on purpose is another matter.
    tablet.vault.rename("notes", "NOTES");
    await settle([tablet, laptop]);
    expect(laptop.paths()).toEqual(["NOTES/a.md"]);
  });
});

describe("what is looked at", () => {
  test("hidden files and the configuration are never sent", async () => {
    laptop.vault.put("a.md", "content");
    laptop.vault.put(".obsidian/app.json", "{}");
    laptop.vault.put(".trash/old.md", "old");
    laptop.vault.put("notes/.hidden/b.md", "hidden");
    await laptop.sync();
    expect((await versionsOn(server)).map(({ path }) => path)).toEqual([
      "a.md",
    ]);
  });

  test("a file that cannot be read is a problem, and the others leave", async () => {
    laptop.vault.put("tracked.md", "one");
    await settle([laptop, phone]);
    laptop.vault.put("tracked.md", "two");
    laptop.vault.put("new.md", "new");
    laptop.vault.put("fine.md", "fine");
    laptop.vault.faults.set("tracked.md", "read");
    laptop.vault.faults.set("new.md", "read");
    expect((await laptop.sync()).outcome).toEqual({ kind: "done" });
    await phone.sync();
    expect(phone.paths()).toEqual(["fine.md", "tracked.md"]);
    expect(await problemsOf(laptop)).toEqual({
      "tracked.md": "read-failed",
      "new.md": "read-failed",
    });

    laptop.vault.faults.clear();
    clock.pass(3 * 60 * 60 * 1000);
    await settle([laptop, phone]);
    expect(await problemsOf(laptop)).toEqual({});
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });
});

describe("the count of what is not on the server", () => {
  test("has the files that cannot be read or compared", async () => {
    for (const name of ["locked", "away", "missing", "same"]) {
      laptop.vault.put(`${name}.md`, name);
    }
    await settle([laptop]);
    expect(await laptop.engine.unsent()).toBe(0);
    laptop.vault.put("locked.md", "changed");
    laptop.vault.faults.set("locked.md", "read");
    laptop.vault.put("new.md", "never sent");
    laptop.vault.faults.set("new.md", "read");
    laptop.vault.evict("away.md");
    whileClosed(laptop, (vault) => vault.delete("missing.md"));
    expect(await laptop.engine.unsent()).toBe(4);
    await laptop.sync();
    expect(await laptop.engine.unsent()).toBe(4);
  });

  for (const isKnown of [true, false]) {
    test(`leaves the renames to the next cycle, for a ${isKnown ? "known" : "new"} note whose sending was cut`, async () => {
      laptop.vault.put("x.md", "x");
      if (isKnown) {
        laptop.vault.put("a.md", "one\n");
      }
      await settle([laptop, phone]);
      laptop.vault.put("a.md", "one\ntwo\n");
      laptop.hook = ({ method, when }) => {
        if (method === "applyWrites" && when === "before") {
          throw offline();
        }
      };
      expect((await laptop.cycle()).outcome.kind).toBe("offline");
      laptop.hook = undefined;
      const [change] = (await storedValue(laptop, "pending"))!.items;
      laptop.vault.rename("a.md", "b.md");
      await laptop.restart();
      expect(await laptop.engine.unsent()).toBe(1);
      laptop.vault.put("b.md", "one\ntwo\nthree\n");
      await settle([laptop, phone]);
      expect(await idOf("b.md")).toBe(change!.file);
      expect(phone.paths()).toEqual(["b.md", "x.md"]);
      expect(phone.vault.text("b.md")).toBe("one\ntwo\nthree\n");
    });
  }
});
