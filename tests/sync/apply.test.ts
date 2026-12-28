import { beforeEach, describe, expect, test } from "vitest";
import { Clock, Device, settle } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import {
  actAfter,
  actAt,
  entryAt,
  forgeCommit,
  killAfter,
  killAt,
  offline,
  problemsOf,
  sharedPaths,
  versionsOn,
  whileClosed,
} from "../helpers/journal.js";
import { Random } from "../helpers/random.js";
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
 * The device whose disk is written.
 */
let phone: Device;

/**
 * A note with room for modifications that do not touch each other.
 */
const BASE = "# Title\n\nfirst\n\nsecond\n\nthird\n";

/**
 * Start two devices on an empty vault.
 */
async function open(): Promise<void> {
  clock = new Clock();
  server = new FakeServer({ now: clock.now });
  await seedKeyring(server);
  laptop = await Device.start(server, clock, { name: "Laptop", seed: 1 });
  phone = await Device.start(server, clock, { name: "Phone", seed: 2 });
}

beforeEach(open);

/**
 * Agree on some notes.
 *
 * @param notes The contents, by path.
 */
async function begin(notes: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(notes)) {
    laptop.vault.put(path, text);
  }
  await settle([laptop, phone]);
}

/**
 * Get the texts of every note of a device.
 *
 * @param device The device to look at.
 * @returns The contents, sorted.
 */
function texts(device: Device): string[] {
  return device
    .paths()
    .map((path) => device.vault.text(path)!)
    .sort();
}

/**
 * Check that both devices have the same files, and sensible indexes.
 */
async function expectAgreement(): Promise<void> {
  expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  expect(await sharedPaths(laptop)).toEqual([]);
  expect(await sharedPaths(phone)).toEqual([]);
}

describe("the order of the operations", () => {
  test("two files that became one never touch the disk", async () => {
    laptop.vault.put("daily.md", "same", 1_700_000_000_000);
    phone.vault.put("daily.md", "same", 1_600_000_000_000);
    await laptop.restart();
    const reached = actAt(
      laptop,
      { side: "remote", method: "applyWrites", when: "before" },
      async () => {
        await phone.cycle();
      },
    );
    await laptop.sync();
    expect(reached()).toBe(true);
    await settle([laptop, phone]);
    const files = (await versionsOn(server)).map(({ file }) => file);
    expect(new Set(files).size).toBe(2);
    expect((await entryAt(phone, "daily.md"))!.file).toBe(
      (await entryAt(laptop, "daily.md"))!.file,
    );
    expect((await laptop.vault.stat("daily.md"))!.mtime).toBe(
      1_700_000_000_000,
    );
    expect((await phone.vault.stat("daily.md"))!.mtime).toBe(1_600_000_000_000);
    expect([...laptop.vault.trash, ...phone.vault.trash]).toEqual([]);
    await expectAgreement();
  });

  test("a chain of renames frees each path before it is taken", async () => {
    await begin({ "a.md": "A", "b.md": "B", "c.md": "C" });
    laptop.vault.rename("c.md", "d.md");
    laptop.vault.rename("b.md", "c.md");
    laptop.vault.rename("a.md", "b.md");
    await laptop.sync();
    await phone.cycle();
    expect(texts(phone)).toEqual(["A", "B", "C"]);
    expect(phone.vault.trash).toEqual([]);
    await expectAgreement();
  });

  test("three files that exchange their names arrive in one cycle", async () => {
    await begin({ "a.md": "A", "b.md": "B", "c.md": "C" });
    laptop.vault.rename("a.md", "t.md");
    laptop.vault.rename("b.md", "a.md");
    laptop.vault.rename("c.md", "b.md");
    laptop.vault.rename("t.md", "c.md");
    await laptop.sync();
    await phone.cycle();
    expect(phone.vault.text("a.md")).toBe("B");
    expect(phone.vault.text("b.md")).toBe("C");
    expect(phone.vault.text("c.md")).toBe("A");
    expect(phone.vault.trash).toEqual([]);
    await expectAgreement();
  });

  test("a rename that only changes the case arrives on a disk without case", async () => {
    phone = await Device.start(server, clock, {
      name: "Mac",
      seed: 5,
      vault: { ignoreCase: true },
    });
    await begin({ "Note.md": "content", "b.md": "B" });
    laptop.vault.rename("Note.md", "note.md");
    await laptop.sync();
    await phone.sync();
    expect(phone.paths()).toEqual(["b.md", "note.md"]);
    expect(phone.vault.trash).toEqual([]);
    expect(await problemsOf(phone)).toEqual({});
  });

  test("a new note at the path of a deleted one replaces it", async () => {
    await begin({ "a.md": "old", "b.md": "stays" });
    const old = (await entryAt(phone, "a.md"))!.file;
    laptop.vault.delete("a.md");
    await laptop.sync();
    laptop.vault.put("a.md", "new");
    await laptop.sync();
    await phone.cycle();
    expect(phone.vault.text("a.md")).toBe("new");
    expect(phone.paths()).toEqual(["a.md", "b.md"]);
    expect((await entryAt(phone, "a.md"))!.file).not.toBe(old);
    await expectAgreement();
  });

  test("a note renamed to the path of a deleted one sends the old one to the trash", async () => {
    await begin({ "a.md": "old", "b.md": "moves" });
    laptop.vault.delete("a.md");
    laptop.vault.rename("b.md", "a.md");
    await laptop.sync();
    await phone.cycle();
    expect(phone.vault.text("a.md")).toBe("moves");
    expect(phone.paths()).toEqual(["a.md"]);
    expect(phone.vault.trash.map(({ path }) => path)).toEqual(["a.md"]);
    await expectAgreement();
  });

  test("a folder that takes the name of a deleted file arrives", async () => {
    await begin({ notes: "a file without extension", "b.md": "B" });
    laptop.vault.delete("notes");
    laptop.vault.rename("b.md", "notes/b.md");
    laptop.vault.put("notes/c.md", "C");
    await laptop.sync();
    await phone.sync();
    clock.pass(60 * 60 * 1000);
    await phone.sync();
    expect(phone.paths()).toEqual(["notes/b.md", "notes/c.md"]);
    await expectAgreement();
  });
});

describe("what the disk is expected to have", () => {
  test("a written file has the content and the date of its version", async () => {
    const date = Date.UTC(2020, 4, 3);
    laptop.vault.put("a.md", "content", date);
    await laptop.sync();
    await phone.sync();
    expect(await phone.vault.stat("a.md")).toEqual({ size: 7, mtime: date });
    const [version] = await versionsOn(server);
    expect(await entryAt(phone, "a.md")).toMatchObject({
      base: version!.commit,
      hash: version!.hash,
    });
  });

  test("the same content already there is adopted without a write", async () => {
    await begin({ "start.md": "start" });
    laptop.vault.put("a.md", "same");
    await laptop.sync();
    const date = Date.UTC(2020, 4, 3);
    const reached = actAt(
      phone,
      { side: "vault", method: "write", when: "before" },
      () => phone.vault.put("a.md", "same", date),
    );
    await phone.cycle();
    expect(reached()).toBe(true);
    expect((await phone.vault.stat("a.md"))!.mtime).toBe(date);
    const [, version] = await versionsOn(server);
    expect(await entryAt(phone, "a.md")).toMatchObject({
      file: version!.file,
      base: version!.commit,
    });
    await settle([laptop, phone]);
    expect(await versionsOn(server)).toHaveLength(2);
  });

  test("another file that appeared at a free path is left alone, and both stay", async () => {
    await begin({ "start.md": "start" });
    laptop.vault.put("a.md", "from the laptop");
    await laptop.sync();
    const reached = actAt(
      phone,
      { side: "vault", method: "write", when: "before" },
      () => phone.vault.put("a.md", "just created"),
    );
    expect((await phone.cycle()).again).toBe(true);
    expect(reached()).toBe(true);
    expect(phone.vault.text("a.md")).toBe("just created");
    await settle([phone, laptop]);
    expect(texts(phone)).toEqual(["from the laptop", "just created", "start"]);
    await expectAgreement();
  });

  test("a file deleted just before its replacement is not created again by it", async () => {
    await begin({ "a.md": "one", "b.md": "stays" });
    laptop.vault.put("a.md", "two");
    await laptop.sync();
    const reached = actAt(
      phone,
      { side: "vault", method: "write", when: "before" },
      () => phone.vault.delete("a.md"),
    );
    expect((await phone.cycle()).again).toBe(true);
    expect(reached()).toBe(true);
    expect(phone.paths()).toEqual(["b.md"]);
    // A modification wins over a deletion, once both are in the journal.
    await settle([phone, laptop]);
    expect(phone.vault.text("a.md")).toBe("two");
    await expectAgreement();
  });

  for (const [when, skip] of [
    ["before", 0],
    ["during", 0],
    ["during", 1],
    ["after", 0],
  ] as const) {
    test(`what is typed ${when} (${skip}) the replacement of a note is kept`, async () => {
      await begin({ "a.md": BASE });
      laptop.vault.put("a.md", BASE.replace("first", "laptop"));
      await laptop.sync();
      const typed =
        when === "after"
          ? BASE.replace("first", "laptop").replace("third", "typed")
          : BASE.replace("third", "typed");
      const reached = actAt(
        phone,
        { side: "vault", method: "write", when, skip },
        () => phone.vault.put("a.md", typed),
      );
      await phone.cycle();
      expect(reached()).toBe(true);
      expect(phone.vault.text("a.md")).toBe(typed);
      await settle([phone, laptop]);
      expect(phone.vault.text("a.md")).toBe(
        BASE.replace("first", "laptop").replace("third", "typed"),
      );
      expect(phone.paths()).toEqual(["a.md"]);
      await expectAgreement();
    });
  }

  test("a change that kept the date and the size is never replaced, moved or deleted", async () => {
    const date = Date.UTC(2020, 4, 3);
    for (const path of ["replaced.md", "moved.md", "deleted.md"]) {
      laptop.vault.put(path, "aaaa", date);
    }
    laptop.vault.put("other.md", "stays");
    await settle([laptop, phone]);
    laptop.vault.put("replaced.md", "from the laptop");
    laptop.vault.rename("moved.md", "elsewhere.md");
    laptop.vault.delete("deleted.md");
    await laptop.sync();
    // The scan cannot see these changes.
    phone.vault.put("replaced.md", "bbb1", date);
    phone.vault.put("moved.md", "bbb2", date);
    phone.vault.put("deleted.md", "bbb3", date);
    await phone.cycle();
    expect(phone.vault.text("replaced.md")).toBe("bbb1");
    expect(phone.vault.text("moved.md")).toBe("bbb2");
    expect(phone.vault.text("deleted.md")).toBe("bbb3");
    expect(phone.vault.trash).toEqual([]);

    await settle([phone, laptop]);
    for (const text of ["bbb1", "bbb2", "bbb3", "from the laptop"]) {
      expect(texts(phone)).toContain(text);
    }
    expect(phone.vault.text("elsewhere.md")).toBe("bbb2");
    await expectAgreement();
  });

  test("a note modified just before its deletion or its move is kept", async () => {
    await begin({ "gone.md": "one", "moved.md": "one", "other.md": "stays" });
    laptop.vault.delete("gone.md");
    laptop.vault.rename("moved.md", "new.md");
    await laptop.sync();
    phone.hook = ({ method, when }, side) => {
      if (side === "vault" && when === "before") {
        if (method === "remove") {
          phone.vault.put("gone.md", "typed 1");
        } else if (method === "move") {
          phone.vault.put("moved.md", "typed 2");
        }
      }
    };
    expect((await phone.cycle()).again).toBe(true);
    phone.hook = undefined;
    expect(phone.vault.text("gone.md")).toBe("typed 1");
    expect(phone.vault.text("moved.md")).toBe("typed 2");
    await settle([phone, laptop]);
    expect(phone.vault.text("gone.md")).toBe("typed 1");
    expect(phone.vault.text("new.md")).toBe("typed 2");
    await expectAgreement();
  });

  test("a move to a path that was just taken overwrites nothing", async () => {
    await begin({ "a.md": "moves", "b.md": "stays" });
    laptop.vault.rename("a.md", "new.md");
    await laptop.sync();
    const reached = actAt(
      phone,
      { side: "vault", method: "move", when: "before" },
      () => phone.vault.put("new.md", "just created"),
    );
    await phone.cycle();
    expect(reached()).toBe(true);
    expect(phone.vault.text("new.md")).toBe("just created");
    expect(phone.vault.text("a.md")).toBe("moves");
    await settle([phone, laptop]);
    expect(texts(phone)).toEqual(["just created", "moves", "stays"]);
    await expectAgreement();
  });
});

describe("a disk that fails", () => {
  test("a refused operation is a problem, tried again later, and the others go on", async () => {
    await begin({ "a.md": "one", "b.md": "one", "c.md": "one", "d.md": "one" });
    laptop.vault.put("a.md", "two");
    laptop.vault.delete("b.md");
    laptop.vault.rename("c.md", "c2.md");
    laptop.vault.put("d.md", "two");
    laptop.vault.put("new.md", "new");
    await laptop.sync();
    for (const path of ["a.md", "b.md", "c.md", "new.md"]) {
      phone.vault.faults.set(path, "write");
    }
    expect((await phone.sync()).outcome).toEqual({ kind: "done" });
    expect(phone.paths()).toEqual(["a.md", "b.md", "c.md", "d.md"]);
    expect(phone.vault.text("d.md")).toBe("two");
    expect(new Set(Object.values(await problemsOf(phone)))).toEqual(
      new Set(["write-failed"]),
    );
    expect(Object.keys(await problemsOf(phone))).toHaveLength(4);

    phone.vault.faults.clear();
    clock.pass(3 * 60 * 60 * 1000);
    await phone.sync();
    await expectAgreement();
    expect(await problemsOf(phone)).toEqual({});
    expect(
      (await versionsOn(server)).filter(({ device }) => device === "Phone"),
    ).toEqual([]);
  });

  for (const existing of [false, true]) {
    test(`a disk that fills up while a ${existing ? "known" : "new"} note is written never sends the half of it`, async () => {
      await begin({ "b.md": "B", ...(existing ? { "a.md": "short" } : {}) });
      const long = new Random(1).hex(10_000);
      laptop.vault.put("a.md", long);
      await laptop.sync();
      const { length } = await versionsOn(server);
      phone.vault.faults.set("a.md", "partial");
      for (let turn = 0; turn < 3; turn++) {
        await phone.sync();
      }
      expect(await versionsOn(server)).toHaveLength(length);

      phone.vault.faults.clear();
      clock.pass(3 * 60 * 60 * 1000);
      await settle([phone, laptop]);
      expect(phone.vault.text("a.md")).toBe(long);
      expect(laptop.vault.text("a.md")).toBe(long);
      expect(await versionsOn(server)).toHaveLength(length);
    });
  }
});

describe("an interrupted operation", () => {
  /**
   * What the user of the laptop did, by what the phone has to do.
   */
  const SCENARIOS: Record<string, () => void> = {
    "a creation": () => laptop.vault.put("new.md", "a new note"),
    "a replacement": () => laptop.vault.put("a.md", "A, then more"),
    "a move": () => laptop.vault.rename("a.md", "dir/a2.md"),
    "a move with another content": () => {
      laptop.vault.rename("a.md", "dir/a2.md");
      laptop.vault.put("dir/a2.md", "A, then more");
    },
    "a deletion": () => laptop.vault.delete("a.md"),
    "a swap": () => {
      laptop.vault.rename("a.md", "t.md");
      laptop.vault.rename("b.md", "a.md");
      laptop.vault.rename("t.md", "b.md");
    },
    "a swap with other contents": () => {
      laptop.vault.rename("a.md", "t.md");
      laptop.vault.rename("b.md", "a.md");
      laptop.vault.rename("t.md", "b.md");
      laptop.vault.put("a.md", "B, then more");
      laptop.vault.put("b.md", "A, then more");
    },
    "another note at the path of a deleted one": () => {
      laptop.vault.delete("a.md");
      laptop.vault.rename("b.md", "a.md");
    },
  };

  for (const [title, act] of Object.entries(SCENARIOS)) {
    test(`${title}, killed at any place, ends as if nothing happened`, async () => {
      let rank = 0;
      for (; ; rank++) {
        await open();
        await begin({ "a.md": "A", "b.md": "B", "c.md": "C" });
        act();
        await laptop.sync();
        const { length } = await versionsOn(server);
        const killed = await killAfter(phone, rank);
        await phone.sync();
        const place = `killed after ${rank} places`;
        expect(phone.vault.snapshot(), place).toEqual(laptop.vault.snapshot());
        expect(await sharedPaths(phone), place).toEqual([]);
        expect(await problemsOf(phone), place).toEqual({});
        expect((await phone.store.readAll("intents")).size, place).toBe(0);
        await laptop.sync();
        // The phone only received: whatever happened, it has nothing to say.
        expect(await versionsOn(server), place).toHaveLength(length);
        if (!killed) {
          break;
        }
      }
      expect(rank).toBeGreaterThan(8);
    });
  }

  test("a cycle that sends, merges and writes loses nothing, wherever it is killed", async () => {
    let rank = 0;
    for (; ; rank++) {
      await open();
      await begin({ "a.md": BASE, "b.md": BASE, "c.md": "C", "d.md": "D" });
      laptop.vault.put("a.md", BASE.replace("first", "laptop"));
      laptop.vault.put("b.md", BASE.replace("second", "laptop"));
      laptop.vault.rename("c.md", "c2.md");
      laptop.vault.put("new.md", "from the laptop");
      await laptop.sync();
      phone.vault.put("a.md", BASE.replace("third", "phone"));
      phone.vault.put("b.md", BASE.replace("second", "phone"));
      phone.vault.put("new.md", "from the phone");
      phone.vault.delete("d.md");
      const killed = await killAfter(phone, rank);
      await settle([phone, laptop]);
      const place = `killed after ${rank} places`;
      expect(phone.vault.snapshot(), place).toEqual(laptop.vault.snapshot());
      expect(phone.vault.text("a.md"), place).toBe(
        BASE.replace("first", "laptop").replace("third", "phone"),
      );
      expect(phone.paths(), place).toHaveLength(6);
      expect(
        texts(phone).filter((text) => text.startsWith("from")),
        place,
      ).toEqual(["from the laptop", "from the phone"]);
      expect(
        texts(phone).filter(
          (text) =>
            text === BASE.replace("second", "laptop") ||
            text === BASE.replace("second", "phone"),
        ),
        place,
      ).toHaveLength(2);
      expect(await sharedPaths(phone), place).toEqual([]);
      if (!killed) {
        break;
      }
    }
    expect(rank).toBeGreaterThan(30);
  });

  test("an app killed twice in a row ends as if nothing happened", async () => {
    for (const [title, act] of Object.entries(SCENARIOS)) {
      for (let first = 6; ; first += 3) {
        let killed = false;
        for (const second of [3, 6, 9, 12, 15]) {
          await open();
          await begin({ "a.md": "A", "b.md": "B", "c.md": "C" });
          act();
          await laptop.sync();
          const { length } = await versionsOn(server);
          killed = await killAfter(phone, first);
          await killAfter(phone, second);
          await phone.sync();
          // A write that was cut twice waits for the user.
          await phone.engine.retry();
          await phone.sync();
          const place = `${title}, killed after ${first} then ${second} places`;
          expect(phone.vault.snapshot(), place).toEqual(
            laptop.vault.snapshot(),
          );
          expect(await sharedPaths(phone), place).toEqual([]);
          expect(await problemsOf(phone), place).toEqual({});
          expect(await versionsOn(server), place).toHaveLength(length);
        }
        if (!killed) {
          break;
        }
      }
    }
  });

  test("a request that fails at any place delays the work, and nothing else", async () => {
    for (let rank = 0; ; rank++) {
      await open();
      await begin({ "a.md": BASE, "c.md": "C", "d.md": "D" });
      laptop.vault.put("a.md", BASE.replace("first", "laptop"));
      laptop.vault.rename("c.md", "c2.md");
      laptop.vault.put("theirs.md", "from the laptop");
      await laptop.sync();
      phone.vault.put("a.md", BASE.replace("third", "phone"));
      phone.vault.put("mine.md", "from the phone");
      phone.vault.put("photo.png", new Random(1).bytes(600_000));
      phone.vault.delete("d.md");
      const failed = await actAfter(
        phone,
        rank,
        () => {
          throw offline();
        },
        "remote",
      );
      expect(await problemsOf(phone)).toEqual({});
      await settle([phone, laptop]);
      const place = `failed after ${rank} places`;
      expect(phone.vault.snapshot(), place).toEqual(laptop.vault.snapshot());
      expect(phone.paths(), place).toEqual([
        "a.md",
        "c2.md",
        "mine.md",
        "photo.png",
        "theirs.md",
      ]);
      expect(phone.vault.text("a.md"), place).toBe(
        BASE.replace("first", "laptop").replace("third", "phone"),
      );
      // The first notes, then each change once, and one merge.
      expect(await versionsOn(server), place).toHaveLength(3 + 3 + 4 + 1);
      if (!failed) {
        expect(rank).toBeGreaterThan(10);
        break;
      }
    }
  });

  test("what is typed at any place of a cycle is kept, once", async () => {
    for (let rank = 0; ; rank++) {
      await open();
      await begin({ "a.md": BASE, "k.md": "K" });
      laptop.vault.put("a.md", BASE.replace("first", "laptop"));
      await laptop.sync();
      let cut = false;
      const typed = await actAfter(phone, rank, () => {
        const text = phone.vault.text("a.md")!;
        // Nobody types in the half of a note.
        cut = !text.includes("third");
        if (!cut) {
          phone.vault.put("a.md", text.replace("third", "typed"));
        }
      });
      await settle([phone, laptop]);
      const place = `typed after ${rank} places`;
      const merged = BASE.replace("first", "laptop");
      expect(phone.vault.text("a.md"), place).toBe(
        cut || !typed ? merged : merged.replace("third", "typed"),
      );
      expect(phone.paths(), place).toEqual(["a.md", "k.md"]);
      expect(laptop.vault.snapshot(), place).toEqual(phone.vault.snapshot());
      if (!typed) {
        expect(rank).toBeGreaterThan(10);
        break;
      }
    }
  });

  test("a rename at any place of a cycle is kept, with the content received", async () => {
    for (let rank = 0; ; rank++) {
      await open();
      await begin({ "a.md": BASE, "k.md": "K" });
      laptop.vault.put("a.md", BASE.replace("first", "laptop"));
      await laptop.sync();
      let cut = false;
      const renamed = await actAfter(phone, rank, () => {
        cut = !phone.vault.text("a.md")!.includes("third");
        if (!cut) {
          phone.vault.rename("a.md", "dir/r.md");
        }
      });
      await settle([phone, laptop]);
      const place = `renamed after ${rank} places`;
      const path = cut || !renamed ? "a.md" : "dir/r.md";
      expect(phone.paths(), place).toEqual([path, "k.md"].sort());
      expect(phone.vault.text(path), place).toBe(
        BASE.replace("first", "laptop"),
      );
      expect(laptop.vault.snapshot(), place).toEqual(phone.vault.snapshot());
      expect(await sharedPaths(phone), place).toEqual([]);
      if (!renamed) {
        expect(rank).toBeGreaterThan(10);
        break;
      }
    }
  });

  test("a deletion at any place of a cycle never leaves half a note", async () => {
    for (let rank = 0; ; rank++) {
      await open();
      await begin({ "a.md": BASE, "k.md": "K" });
      laptop.vault.put("a.md", BASE.replace("first", "laptop"));
      await laptop.sync();
      const deleted = await actAfter(phone, rank, () =>
        phone.vault.delete("a.md"),
      );
      await settle([phone, laptop]);
      const place = `deleted after ${rank} places`;
      expect(laptop.vault.snapshot(), place).toEqual(phone.vault.snapshot());
      // The deletion wins only when the new version was already on the disk.
      expect([null, BASE.replace("first", "laptop")], place).toContain(
        phone.vault.text("a.md"),
      );
      expect(phone.vault.text("k.md"), place).toBe("K");
      if (!deleted) {
        expect(rank).toBeGreaterThan(10);
        break;
      }
    }
  });

  test("a finished creation is adopted, and not written again", async () => {
    await begin({ "b.md": "B" });
    laptop.vault.put("a.md", "content");
    await laptop.sync();
    await killAt(phone, { side: "vault", method: "write", when: "after" });
    const written = actAt(
      phone,
      { side: "vault", method: "write", when: "before" },
      () => undefined,
    );
    await phone.sync();
    expect(written()).toBe(false);
    const [, version] = await versionsOn(server);
    expect((await entryAt(phone, "a.md"))!.base).toBe(version!.commit);
  });

  test("another content at the path of an interrupted creation stays next to it", async () => {
    await begin({ "b.md": "B" });
    laptop.vault.put("a.md", "from the laptop");
    await laptop.sync();
    await killAt(phone, { side: "vault", method: "write", when: "during" });
    phone.vault.put("a.md", "typed after the restart");
    await settle([phone, laptop]);
    expect(texts(phone)).toEqual([
      "B",
      "from the laptop",
      "typed after the restart",
    ]);
    await expectAgreement();
  });

  test("another content after an interrupted replacement is a modification of the old version", async () => {
    await begin({ "a.md": BASE });
    laptop.vault.put("a.md", BASE.replace("first", "laptop"));
    await laptop.sync();
    await killAt(phone, { side: "vault", method: "write", when: "during" });
    phone.vault.put("a.md", BASE.replace("third", "typed"));
    await settle([phone, laptop]);
    const versions = await versionsOn(server);
    const mine = versions.find(({ device }) => device === "Phone")!;
    expect(mine.parents).toEqual([versions[0]!.commit]);
    expect(phone.vault.text("a.md")).toBe(
      BASE.replace("first", "laptop").replace("third", "typed"),
    );
    expect(phone.paths()).toEqual(["a.md"]);
    await expectAgreement();
  });

  test("a file deleted after an interrupted replacement is left to the scan", async () => {
    await begin({ "a.md": "one", "b.md": "stays" });
    laptop.vault.put("a.md", "two");
    await laptop.sync();
    await killAt(phone, { side: "vault", method: "write", when: "before" });
    whileClosed(phone, (vault) => vault.delete("a.md"));
    await phone.cycle();
    expect(phone.paths()).toEqual(["b.md"]);
    expect((await phone.store.readAll("intents")).size).toBe(0);
    await settle([phone, laptop]);
    expect(phone.vault.text("a.md")).toBe("two");
    await expectAgreement();
  });

  test("another content after an interrupted deletion is kept", async () => {
    await begin({ "a.md": "one", "b.md": "stays" });
    laptop.vault.delete("a.md");
    await laptop.sync();
    await killAt(phone, { side: "vault", method: "remove", when: "before" });
    phone.vault.put("a.md", "typed after the restart");
    await settle([phone, laptop]);
    expect(texts(phone)).toEqual(["stays", "typed after the restart"]);
    await expectAgreement();
  });

  test("the temporary file of a swap is never sent, even when the user modified it", async () => {
    await begin({ "a.md": "A", "b.md": "B" });
    laptop.vault.rename("a.md", "t.md");
    laptop.vault.rename("b.md", "a.md");
    laptop.vault.rename("t.md", "b.md");
    await laptop.sync();
    await killAt(phone, { side: "vault", method: "move", when: "after" });
    const temporary = phone
      .paths()
      .find((path) => path !== "a.md" && path !== "b.md")!;
    const kept = phone.vault.text(temporary)!;
    phone.vault.put(temporary, `${kept}, typed`);
    await settle([phone, laptop]);
    expect(phone.paths()).toEqual(["a.md", "b.md"]);
    expect(texts(phone)).toContain(`${kept}, typed`);
    expect(
      (await versionsOn(server)).filter(({ path }) => path === temporary),
    ).toEqual([]);
    await expectAgreement();
  });

  test("the temporary file of a swap whose record is lost is shown, not sent", async () => {
    await begin({ "a.md": "A", "b.md": "B" });
    laptop.vault.rename("a.md", "t.md");
    laptop.vault.rename("b.md", "a.md");
    laptop.vault.rename("t.md", "b.md");
    await laptop.sync();
    await killAt(phone, { side: "vault", method: "move", when: "after" });
    const temporary = phone
      .paths()
      .find((path) => path !== "a.md" && path !== "b.md")!;
    await phone.forget();
    await settle([phone, laptop]);
    expect(phone.paths()).toEqual([temporary, "a.md", "b.md"].sort());
    expect(await problemsOf(phone)).toEqual({
      [temporary]: "move-interrupted",
    });
    expect(textsOf(laptop)).toEqual({ "a.md": "B", "b.md": "A" });
    phone.vault.delete(temporary);
    await settle([phone, laptop]);
    expect(await problemsOf(phone)).toEqual({});
    await expectAgreement();
  });

  test("a folder that the user renames in the middle of a swap never shares a temporary name", async () => {
    await begin({ "Dir/a.md": "A", "Dir/b.md": "B" });
    laptop.vault.rename("Dir/a.md", "Dir/t.md");
    laptop.vault.rename("Dir/b.md", "Dir/a.md");
    laptop.vault.rename("Dir/t.md", "Dir/b.md");
    await laptop.sync();
    const place = { side: "vault", method: "move", when: "before" } as const;
    actAt(phone, { ...place, skip: 1 }, () => {
      phone.vault.rename("Dir", "Moved");
    });
    await phone.cycle();
    await settle([phone, laptop]);
    expect(texts(phone)).toEqual(["A", "B"]);
    expect(await problemsOf(phone)).toEqual({});
    expect(
      (await versionsOn(server)).filter(({ path }) =>
        path.endsWith(".sync-move"),
      ),
    ).toEqual([]);
    await expectAgreement();
  });

  test("a change of case that the disk did in two steps ends after a stop between them", async () => {
    await begin({ "a.md": "A", "b.md": "B" });
    laptop.vault.rename("a.md", "A.md");
    await laptop.sync();
    await killAt(phone, { side: "vault", method: "move", when: "before" });
    whileClosed(phone, (vault) => vault.rename("a.md", "A.md.sync-move"));
    await settle([phone, laptop]);
    expect(phone.paths()).toEqual(["A.md", "b.md"]);
    expect((await versionsOn(server)).map(({ path }) => path)).not.toContain(
      "A.md.sync-move",
    );
    await expectAgreement();
  });

  for (const [title, prevent] of Object.entries({
    "whose content cannot be fetched": () =>
      server.failNext(offline(), "getPack"),
    "whose file cannot be read": () =>
      actAt(phone, { side: "vault", method: "read", when: "before" }, () => {
        throw new Error("locked");
      }),
  })) {
    test(`a move ${title} after a stop is not taken for one of the user`, async () => {
      await begin({ "a.md": "A", "b.md": "B" });
      laptop.vault.rename("a.md", "dir/n.md");
      laptop.vault.put("dir/n.md", "A, then more");
      await laptop.sync();
      const { length } = await versionsOn(server);
      await killAt(phone, { side: "vault", method: "move", when: "after" });
      prevent();
      await phone.cycle();
      await settle([phone, laptop]);
      expect(textsOf(phone)).toEqual({
        "b.md": "B",
        "dir/n.md": "A, then more",
      });
      expect(await versionsOn(server)).toHaveLength(length);
      expect(await problemsOf(phone)).toEqual({});
    });
  }

  test("a download that fails leaves the disk as it is, and starts again", async () => {
    await begin({ "a.md": "one" });
    laptop.vault.put("a.md", "two");
    await laptop.sync();
    server.failNext(offline(), "getPack");
    expect((await phone.cycle()).outcome.kind).toBe("offline");
    expect(phone.vault.text("a.md")).toBe("one");
    await phone.sync();
    expect(phone.vault.text("a.md")).toBe("two");
  });
});

describe("a write that was cut twice", () => {
  for (const existing of [false, true]) {
    const kind = existing ? "known" : "new";

    /**
     * Kill the phone twice while it writes the same note.
     *
     * @returns The content that the note should have.
     */
    const cutTwice = async (): Promise<string> => {
      await begin({ "b.md": "B", ...(existing ? { "a.md": "short" } : {}) });
      const long = "a long note\n".repeat(100);
      laptop.vault.put("a.md", long);
      await laptop.sync();
      for (let turn = 0; turn < 2; turn++) {
        expect(
          await killAt(phone, {
            side: "vault",
            method: "write",
            when: "during",
            skip: 1,
          }),
        ).toBe(true);
      }
      return long;
    };

    test(`a ${kind} note is frozen, never sent, and written when the user asks`, async () => {
      const long = await cutTwice();
      const { length } = await versionsOn(server);
      laptop.vault.put("b.md", "B, then more");
      await laptop.sync();
      for (let turn = 0; turn < 3; turn++) {
        await phone.sync();
        await phone.restart();
      }
      expect(phone.vault.text("a.md")).toBe(long.slice(0, long.length / 2));
      expect(phone.vault.text("b.md")).toBe("B, then more");
      expect(await problemsOf(phone)).toEqual({ "a.md": "write-interrupted" });
      expect(await versionsOn(server)).toHaveLength(length + 1);

      const subject = (await versionsOn(server)).find(
        ({ path }) => path === "a.md",
      )!.file;
      await phone.engine.retry(subject);
      await phone.sync();
      expect(phone.vault.text("a.md")).toBe(long);
      expect(await problemsOf(phone)).toEqual({});
      await expectAgreement();
    });

    test(`what is typed in the incomplete ${kind} note becomes a copy, and the note is written`, async () => {
      const long = await cutTwice();
      await phone.sync();
      const typed = `${phone.vault.text("a.md")}typed in the half`;
      phone.vault.put("a.md", typed);
      await settle([phone, laptop]);
      expect(phone.vault.text("a.md")).toBe(long);
      expect(phone.paths()).toHaveLength(3);
      expect(texts(phone)).toContain(typed);
      await expectAgreement();
    });
  }
});

describe("a cut write that something else follows", () => {
  test("a note cut twice still says so once it has a newer version", async () => {
    await begin({ "a.md": BASE, "k.md": "K" });
    laptop.vault.put("a.md", BASE.replace("first", "laptop"));
    await laptop.sync();
    const place = { side: "vault", method: "write", when: "during" } as const;
    expect(await killAt(phone, place)).toBe(true);
    laptop.vault.put("a.md", BASE.replace("first", "laptop again"));
    await laptop.sync();
    expect(await killAt(phone, place)).toBe(true);
    await phone.sync();
    expect(await problemsOf(phone)).toEqual({ "a.md": "write-interrupted" });
    await phone.engine.retry();
    await settle([phone, laptop]);
    expect(phone.vault.text("a.md")).toBe(
      BASE.replace("first", "laptop again"),
    );
    expect(await problemsOf(phone)).toEqual({});
    await expectAgreement();
  });

  for (const existing of [false, true]) {
    test(`a ${existing ? "known" : "new"} note cut twice still says so once it is deleted elsewhere`, async () => {
      await begin({ "k.md": "K", ...(existing ? { "a.md": BASE } : {}) });
      laptop.vault.put("a.md", BASE.replace("first", "laptop"));
      await laptop.sync();
      const place = { side: "vault", method: "write", when: "during" } as const;
      expect(await killAt(phone, place)).toBe(true);
      expect(await killAt(phone, place)).toBe(true);
      laptop.vault.delete("a.md");
      await laptop.sync();
      await phone.sync();
      expect(await problemsOf(phone)).toEqual({ "a.md": "write-interrupted" });
      await phone.engine.retry();
      await settle([phone, laptop]);
      expect(textsOf(phone)).toEqual({ "k.md": "K" });
      expect(await problemsOf(phone)).toEqual({});
      await expectAgreement();
    });
  }

  for (const text of ["", "whole"]) {
    test(`a new ${text === "" ? "empty " : ""}note that the disk took and refused does not survive its deletion`, async () => {
      await begin({ "k.md": "K" });
      laptop.vault.put("a.md", text);
      await laptop.sync();
      const { vault } = phone;
      const write = vault.write.bind(vault);
      vault.write = async (...args) => {
        await write(...args);
        return { done: false, reason: "failed", detail: "Not seen yet." };
      };
      await phone.cycle();
      vault.write = write;
      expect(phone.vault.text("a.md")).toBe(text);
      laptop.vault.delete("a.md");
      await laptop.sync();
      await settle([phone, laptop]);
      expect(textsOf(phone)).toEqual({ "k.md": "K" });
      await expectAgreement();
    });
  }
});

describe("what reaches the server before the disk changes", () => {
  test("the local version is on the server before a merge is written", async () => {
    await begin({ "a.md": BASE });
    laptop.vault.put("a.md", BASE.replace("first", "laptop"));
    await laptop.sync();
    phone.vault.put("a.md", BASE.replace("third", "phone"));
    let known: string[] = [];
    let base: string | null = null;
    const reached = actAt(
      phone,
      { side: "vault", method: "write", when: "before" },
      async () => {
        known = (await versionsOn(server)).map(({ device }) => device);
        base = (await entryAt(phone, "a.md"))!.base;
      },
    );
    await phone.cycle();
    expect(reached()).toBe(true);
    const mine = (await versionsOn(server)).find(
      ({ device }) => device === "Phone",
    )!;
    expect(known).toContain("Phone");
    // The base is the version that was read on this disk, never the merge
    // that the disk does not have yet.
    expect(base).toBe(mine.commit);
    expect((await entryAt(phone, "a.md"))!.base).not.toBe(mine.commit);
  });

  test("a restored version never drops what was typed before", async () => {
    await begin({ "a.md": "one" });
    laptop.vault.put("a.md", "two");
    await settle([laptop, phone]);
    const [first] = await versionsOn(server);
    phone.vault.put("a.md", "typed just before");
    await phone.engine.request({
      kind: "restore",
      file: first!.file,
      commit: first!.commit,
    });
    await settle([phone, laptop]);
    expect(phone.vault.text("a.md")).toBe("one");
    const typed = (await versionsOn(server)).find(
      ({ device }) => device === "Phone",
    )!;
    expect(await laptop.engine.content(typed.hash!)).toEqual(
      new TextEncoder().encode("typed just before"),
    );
    await expectAgreement();
  });

  test("a resolution never drops what was typed before", async () => {
    await begin({ "a.md": BASE });
    laptop.vault.put("a.md", BASE.replace("second", "laptop"));
    phone.vault.put("a.md", BASE.replace("second", "phone"));
    await settle([laptop, phone]);
    const copyPath = phone.paths().find((path) => path !== "a.md")!;
    const other = phone.vault.text(copyPath)!;
    const { file: copy } = (await entryAt(phone, copyPath))!;
    phone.vault.put("a.md", "typed just before\n");
    await phone.engine.request({ kind: "resolve", copy, action: "take-other" });
    await settle([phone, laptop]);
    expect(phone.paths()).toEqual(["a.md"]);
    expect(phone.vault.text("a.md")).toBe(other);
    const hashes = (await versionsOn(server)).map(({ hash }) => hash);
    const found: string[] = [];
    for (const hash of hashes) {
      const bytes = hash && (await laptop.engine.content(hash));
      found.push(bytes ? new TextDecoder().decode(bytes) : "");
    }
    expect(found).toContain("typed just before\n");
    await expectAgreement();
  });

  test("a deletion that does not follow the version of the disk deletes nothing", async () => {
    await begin({ "a.md": "one", "b.md": "stays" });
    const { file } = (await entryAt(phone, "a.md"))!;
    await forgeCommit(server, clock.time, [
      { file, parents: [], path: "a.md", deleted: true },
    ]);
    await settle([phone, laptop]);
    expect(phone.vault.text("a.md")).toBe("one");
    expect(phone.vault.trash).toEqual([]);
    await expectAgreement();
  });
});
