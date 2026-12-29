import { beforeEach, describe, expect, test } from "vitest";
import type {
  Progress,
  ProgressBytes,
  SyncSettings,
} from "../../src/core/contracts.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import { MemoryLocalStore } from "../helpers/memory-store.js";
import { Clock, Device, settle } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import {
  actAt,
  entryAt,
  killAfter,
  listCommitKeys,
  problemsOf,
  revisionOf,
  sharedPaths,
  storedValue,
  versionsOn,
  waiting,
} from "../helpers/journal.js";
import { Random } from "../helpers/random.js";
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

/**
 * The date of the files that were on the phone before the synchronization.
 */
const OLD = Date.UTC(2020, 4, 3, 10, 20);

/**
 * Start a device that synchronizes, and one that never did.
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
 * Put files on a device, with an old date.
 *
 * @param device The device to fill.
 * @param notes The contents, by path.
 */
function fill(device: Device, notes: Record<string, string>): void {
  for (const [path, text] of Object.entries(notes)) {
    device.vault.put(path, text, OLD);
  }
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
 * Get the number of versions that the phone wrote.
 *
 * @returns The number of versions.
 */
async function sentByPhone(): Promise<number> {
  return (await versionsOn(server)).filter(({ device }) => device === "Phone")
    .length;
}

describe("a vault that already has files", () => {
  test("a file at its last version is adopted without any write", async () => {
    fill(laptop, { "a.md": "A", "dir/b.md": "B" });
    await laptop.sync();
    fill(phone, { "a.md": "A", "dir/b.md": "B" });
    const files = await phone.vault.list();
    const rev = await revisionOf(server);
    await phone.sync();
    expect(await revisionOf(server)).toBe(rev);
    expect(await phone.vault.list()).toEqual(files);
    expect(phone.vault.trash).toEqual([]);
    expect((await entryAt(phone, "a.md"))!.file).toBe(
      (await entryAt(laptop, "a.md"))!.file,
    );
  });

  test("old versions are brought to the last one, as a device that was away", async () => {
    const old = { "edited.md": "one", "moved.md": "M", "gone.md": "G" };
    fill(laptop, { ...old, "k.md": "K" });
    await laptop.sync();
    laptop.vault.put("edited.md", "two");
    laptop.vault.rename("moved.md", "dir/moved.md");
    laptop.vault.delete("gone.md");
    await laptop.sync();
    laptop.vault.put("edited.md", "three");
    await laptop.sync();
    fill(phone, { ...old, "k.md": "K" });
    await phone.sync();
    expect(phone.paths()).toEqual(["dir/moved.md", "edited.md", "k.md"]);
    expect(phone.vault.text("edited.md")).toBe("three");
    expect(phone.vault.trash.map(({ path }) => path)).toEqual(["gone.md"]);
    expect(await sentByPhone()).toBe(0);
  });

  test("many old files deleted elsewhere wait for a decision", async () => {
    const old = Object.fromEntries(
      Array.from({ length: 15 }, (_, i) => [`${i}.md`, `note ${i}`]),
    );
    fill(laptop, { ...old, "k.md": "K" });
    await laptop.sync();
    laptop.settings.confirmMassDeletions = false;
    for (const path of Object.keys(old)) {
      laptop.vault.delete(path);
    }
    await laptop.sync();
    fill(phone, { ...old, "k.md": "K" });
    await phone.sync();
    expect(phone.paths()).toHaveLength(16);
    expect(await storedValue(phone, "held")).toHaveLength(15);
  });

  test("two contents at one path both stay, and the file of the server keeps the path", async () => {
    fill(laptop, { "a.md": "from the laptop" });
    await laptop.sync();
    fill(phone, { "a.md": "from the phone" });
    let known: (string | undefined)[] = [];
    const reached = actAt(
      phone,
      { side: "vault", method: "move", when: "before" },
      async () => {
        known = (await versionsOn(server)).map(({ device }) => device);
      },
    );
    await phone.sync();
    expect(reached()).toBe(true);
    // The local content was safe before the disk changed.
    expect(known).toEqual(["Laptop", "Phone"]);
    await laptop.sync();
    expect(phone.vault.text("a.md")).toBe("from the laptop");
    const [copyPath] = phone.paths().filter((path) => path !== "a.md");
    expect(copyPath).toMatch(
      /^a \(conflict 2020-05-03 1020 Phone [0-9a-f]{4}\)\.md$/u,
    );
    expect(phone.vault.text(copyPath!)).toBe("from the phone");
    expect(laptop.vault.snapshot()).toEqual(phone.vault.snapshot());
    const [original, copy] = await versionsOn(server);
    expect(copy).toMatchObject({
      origin: "conflict-copy",
      counterpart: original!.file,
    });
    expect(phone.vault.trash).toEqual([]);
  });

  test("a file at a free path is sent as a new one", async () => {
    fill(laptop, { "a.md": "A" });
    await laptop.sync();
    fill(phone, { "mine.md": "mine" });
    await settle([phone, laptop]);
    expect(laptop.paths()).toEqual(["a.md", "mine.md"]);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    const mine = (await versionsOn(server)).find(
      ({ path }) => path === "mine.md",
    );
    expect(mine).toMatchObject({ parents: [], mtime: OLD });
  });

  test("a file of the server is never adopted by two local files", async () => {
    fill(laptop, { "old.md": "same", "k.md": "K" });
    await laptop.sync();
    laptop.vault.rename("old.md", "new.md");
    await laptop.sync();
    fill(phone, { "old.md": "same", "new.md": "same", "k.md": "K" });
    await settle([phone, laptop]);
    expect((await entryAt(phone, "new.md"))!.file).toBe(
      (await entryAt(laptop, "new.md"))!.file,
    );
    expect(await sharedPaths(phone)).toEqual([]);
    expect(phone.paths()).toEqual(["k.md", "new.md", "old.md"]);
    expect(laptop.vault.snapshot()).toEqual(phone.vault.snapshot());
  });

  test("two devices that start together with the same notes make no copy", async () => {
    const notes = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`${i}.md`, `note ${i}`]),
    );
    fill(laptop, notes);
    fill(phone, { ...notes, "3.md": "another text" });
    const reached = actAt(
      laptop,
      { side: "remote", method: "applyWrites", when: "before" },
      async () => {
        await phone.sync();
      },
    );
    await settle([laptop, phone]);
    expect(reached()).toBe(true);
    expect(laptop.vault.snapshot()).toEqual(phone.vault.snapshot());
    expect(laptop.paths()).toHaveLength(31);
    expect(texts(laptop)).toContain("another text");
    expect(texts(laptop)).toContain("note 3");
    const live = new Set(
      [...(await laptop.store.readAll("index")).values()].map(
        ({ file }) => file,
      ),
    );
    expect(live.size).toBe(31);
  });

  test("a large first synchronization shares blobs instead of many requests", async () => {
    for (let i = 0; i < 40; i++) {
      laptop.vault.put(`${i}.md`, new Random(i).hex(100_000));
    }
    const { writes } = server;
    await laptop.sync();
    expect(server.uploads).toBeGreaterThan(0);
    expect(server.writes - writes).toBeLessThanOrEqual(2);
    await phone.sync();
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });
});

describe("an interrupted first synchronization", () => {
  test("it loses and duplicates nothing, wherever it is killed", async () => {
    let rank = 0;
    for (; ; rank++) {
      await open();
      const old = { "edited.md": "one", "moved.md": "M", "gone.md": "G" };
      fill(laptop, { ...old, "same.md": "same", "both.md": "from the laptop" });
      await laptop.sync();
      laptop.vault.put("edited.md", "two");
      laptop.vault.rename("moved.md", "dir/moved.md");
      laptop.vault.delete("gone.md");
      await laptop.sync();
      fill(phone, {
        ...old,
        "same.md": "same",
        "both.md": "from the phone",
        "mine.md": "mine",
      });
      const killed = await killAfter(phone, rank);
      await settle([phone, laptop]);
      const place = `killed after ${rank} places`;
      expect(phone.vault.snapshot(), place).toEqual(laptop.vault.snapshot());
      expect(texts(phone), place).toEqual(
        [
          "M",
          "from the laptop",
          "from the phone",
          "mine",
          "same",
          "two",
        ].sort(),
      );
      expect(phone.vault.text("both.md"), place).toBe("from the laptop");
      expect(await sharedPaths(phone), place).toEqual([]);
      expect(await problemsOf(phone), place).toEqual({});
      if (!killed) {
        break;
      }
    }
    expect(rank).toBeGreaterThan(40);
  });
});

describe("a first synchronization that takes days", () => {
  /**
   * Put a note and an attachment that the server does not accept for now.
   */
  async function startWithoutBlobs(): Promise<void> {
    fill(laptop, { "todo.md": "buy milk" });
    laptop.vault.put("photo.jpg", new Random(3).bytes(900_000), OLD);
    laptop.hook = ({ method, when }) => {
      if (method === "uploadBlob" && when === "before") {
        throw waiting(clock.time + 60 * 60 * 1000, "blobs");
      }
    };
    await laptop.sync();
    expect(await storedValue(laptop, "firstDone")).toBeUndefined();
  }

  for (const how of ["taken out of the trash", "written again"]) {
    test(`a deleted note that is ${how} stays`, async () => {
      await startWithoutBlobs();
      const { file } = (await entryAt(laptop, "todo.md"))!;
      laptop.vault.delete("todo.md");
      await laptop.sync();
      if (how === "written again") {
        laptop.vault.put("todo.md", "buy milk");
      } else {
        laptop.vault.restore("todo.md");
      }
      await laptop.restart();
      await laptop.sync();
      await laptop.sync();
      expect(laptop.paths()).toEqual(["photo.jpg", "todo.md"]);
      expect((await entryAt(laptop, "todo.md"))!.file).toBe(file);
      laptop.hook = undefined;
      await settle([laptop, phone]);
      expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
      expect(await storedValue(laptop, "firstDone")).toBe(true);
      expect(await storedValue(laptop, "initial")).toBeUndefined();
    });
  }

  test("a note taken out of the trash stays next to a file that cannot be read", async () => {
    fill(laptop, { "locked.md": "secret", "todo.md": "buy milk" });
    await laptop.sync();
    fill(phone, { "locked.md": "other" });
    phone.vault.faults.set("locked.md", "read");
    await settle([phone, laptop]);
    phone.vault.delete("todo.md");
    await settle([phone, laptop]);
    phone.vault.restore("todo.md");
    await settle([phone, laptop]);
    expect(phone.paths()).toEqual(["locked.md", "todo.md"]);
    expect(laptop.paths()).toEqual(["locked.md", "todo.md"]);
  });

  test("a file that was there and is read late still counts as an old one", async () => {
    fill(laptop, { "a.md": "one", "gone.md": "G", "k.md": "K" });
    await laptop.sync();
    laptop.vault.put("a.md", "two");
    laptop.vault.delete("gone.md");
    await laptop.sync();
    fill(phone, { "a.md": "one", "gone.md": "G" });
    phone.vault.faults.set("a.md", "read");
    phone.vault.faults.set("gone.md", "read");
    await phone.sync();
    phone.vault.faults.clear();
    await settle([phone, laptop]);
    expect(phone.vault.text("a.md")).toBe("two");
    expect(phone.paths()).toEqual(["a.md", "k.md"]);
    expect(await sentByPhone()).toBe(0);
  });
});

describe("a lost local state", () => {
  test("a text that was not sent yet stays next to the one of the server", async () => {
    fill(laptop, { "a.md": "one", "k.md": "K" });
    await settle([laptop, phone]);
    laptop.vault.put("a.md", "from the laptop");
    await laptop.sync();
    phone.vault.put("a.md", "typed before the purge");
    await phone.forget();
    await settle([phone, laptop]);
    expect(phone.vault.text("a.md")).toBe("from the laptop");
    expect(texts(phone)).toContain("typed before the purge");
    expect(phone.paths()).toHaveLength(3);
    expect(laptop.vault.snapshot()).toEqual(phone.vault.snapshot());
  });

  test("a copy that the journal already has is not sent again", async () => {
    fill(laptop, { "a.md": "from the laptop", "k.md": "K" });
    await laptop.sync();
    fill(phone, { "a.md": "from the phone" });
    // The batch arrives, then the phone loses everything before it knows.
    actAt(
      phone,
      { side: "remote", method: "applyWrites", when: "after" },
      () => {
        throw new Error("The app was killed.");
      },
    );
    await expect(phone.cycle()).rejects.toThrow("The app was killed.");
    phone.hook = undefined;
    const { length } = await versionsOn(server);
    await phone.forget();
    await settle([phone, laptop]);
    expect(await versionsOn(server)).toHaveLength(length);
    expect(phone.paths()).toHaveLength(3);
    expect(texts(phone)).toEqual(["K", "from the laptop", "from the phone"]);
    expect(laptop.vault.snapshot()).toEqual(phone.vault.snapshot());
  });

  test("a device linked to another vault starts empty and deletes nothing", async () => {
    fill(laptop, { "a.md": "A" });
    fill(phone, { "a.md": "A", "b.md": "B" });
    await settle([laptop, phone]);
    const before = phone.vault.snapshot();
    const other = new FakeServer({ now: clock.now });
    await seedKeyring(other);
    const moved = await Device.start(other, clock, { name: "Phone", seed: 7 });
    for (const path of phone.paths()) {
      moved.vault.put(path, phone.vault.bytes(path)!);
    }
    await moved.sync();
    await moved.sync();
    expect(moved.vault.snapshot()).toEqual(before);
    expect((await versionsOn(other)).map(({ path }) => path).sort()).toEqual([
      "a.md",
      "b.md",
    ]);
  });
});

describe("a server that lost commits", () => {
  /**
   * Lose the last commits, and start again from an empty state.
   */
  async function resync(): Promise<void> {
    fill(laptop, { "a.md": "one", "same.md": "same", "k.md": "K" });
    await settle([laptop, phone]);
    const goBack = server.backup();
    phone.vault.put("a.md", "two");
    phone.vault.put("new.md", "new");
    await settle([phone, laptop]);
    phone.vault.put("a.md", "three");
    await settle([phone, laptop]);
    goBack();
    expect((await phone.cycle()).outcome).toMatchObject({
      reason: "history-lost",
    });
    phone.store = new MemoryLocalStore();
    await phone.store.write([{ table: "meta", key: "keepLocal", value: true }]);
    await phone.restart();
  }

  test("the local contents keep their paths, and the ones of the server become copies", async () => {
    await resync();
    expect((await phone.sync()).outcome).toEqual({ kind: "done" });
    expect(phone.vault.text("a.md")).toBe("three");
    expect(phone.vault.text("new.md")).toBe("new");
    expect(phone.vault.text("same.md")).toBe("same");
    expect(phone.paths()).toHaveLength(5);
    const copy = phone.paths().find((path) => path.includes("(conflict"))!;
    expect(phone.vault.text(copy)).toBe("one");
    expect(await storedValue(phone, "keepLocal")).toBeUndefined();
    expect(await storedValue(phone, "firstDone")).toBe(true);

    const tablet = await Device.start(server, clock, {
      name: "Tablet",
      seed: 3,
    });
    await tablet.sync();
    expect(tablet.vault.snapshot()).toEqual(phone.vault.snapshot());
  });

  test("an interruption does not change who keeps the path", async () => {
    let rank = 0;
    for (; ; rank++) {
      await open();
      await resync();
      const killed = await killAfter(phone, rank);
      await phone.sync();
      const place = `killed after ${rank} places`;
      expect(phone.vault.text("a.md"), place).toBe("three");
      expect(texts(phone), place).toEqual(
        ["K", "new", "one", "same", "three"].sort(),
      );
      if (!killed) {
        break;
      }
    }
    expect(rank).toBeGreaterThan(20);
  });
});

describe("the vault on the server", () => {
  test("an empty vault receives everything", async () => {
    fill(laptop, { "a.md": "A", "b.md": "B" });
    const report = await laptop.sync();
    expect(report.outcome).toEqual({ kind: "done" });
    await phone.sync();
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });

  test("a deleted vault stops the synchronization and deletes nothing", async () => {
    fill(laptop, { "a.md": "A", "b.md": "B" });
    await laptop.sync();
    server.deleteSpace();
    fill(phone, { "mine.md": "mine" });
    laptop.vault.put("c.md", "C");
    for (const device of [laptop, phone]) {
      const before = device.vault.snapshot();
      for (let turn = 0; turn < 3; turn++) {
        expect((await device.cycle()).outcome).toMatchObject({
          kind: "stopped",
          reason: "vault-missing",
        });
      }
      expect(device.vault.snapshot()).toEqual(before);
    }
  });
});

describe("the preview", () => {
  /**
   * Prepare a phone that has something of everything.
   */
  async function prepare(): Promise<void> {
    fill(laptop, {
      "same.md": "same",
      "edited.md": "one",
      "gone.md": "G",
      "moved.md": "M",
      "both.md": "from the laptop",
      "new1.md": "12345",
      "new2.md": "1234567",
    });
    await laptop.sync();
    laptop.vault.put("edited.md", "two");
    laptop.vault.delete("gone.md");
    laptop.vault.rename("moved.md", "dir/moved.md");
    await laptop.sync();
    fill(phone, {
      "same.md": "same",
      "edited.md": "one",
      "gone.md": "G",
      "moved.md": "M",
      "both.md": "from the phone",
      "mine.md": "123",
    });
  }

  test("it counts what the first synchronization then does", async () => {
    await prepare();
    expect(await phone.engine.preview()).toEqual({
      send: 2,
      sendBytes: "from the phone".length + 3,
      receive: 3,
      receiveBytes: "from the laptop".length + 12,
      same: 1,
      update: 3,
      both: 1,
      tooLarge: 0,
    });
    const report = await phone.sync();
    expect(report.outcome).toEqual({ kind: "done" });
    expect(await sentByPhone()).toBe(2);
  });

  test("it changes nothing, and its work is kept", async () => {
    await prepare();
    const files = await phone.vault.list();
    const rev = await revisionOf(server);
    await phone.engine.preview();
    expect(await phone.vault.list()).toEqual(files);
    expect(await revisionOf(server)).toBe(rev);
    expect((await phone.store.readAll("index")).size).toBe(0);
    expect((await phone.store.readAll("commits")).size).toBe(
      (await listCommitKeys(server)).length,
    );
    expect((await phone.store.readAll("hashes")).size).toBe(6);
  });

  test("it is the same the second time, and after a restart", async () => {
    await prepare();
    const first = await phone.engine.preview();
    expect(await phone.engine.preview()).toEqual(first);
    await phone.restart();
    expect(await phone.engine.preview()).toEqual(first);
  });

  /**
   * The settings that leave files aside, and the note that they concern.
   */
  const IGNORED: [string, Partial<SyncSettings>, string][] = [
    ["an excluded file", { exclusions: ["x"] }, "small"],
    ["a file that is too large", { maxSize: 10 }, "much larger than that"],
  ];

  for (const [title, settings, text] of IGNORED) {
    test(`${title} is neither sent nor received, and not counted`, async () => {
      fill(laptop, { "x/theirs.md": text, "k.md": "K" });
      await laptop.sync();
      fill(phone, { "x/mine.md": text });
      Object.assign(phone.settings, settings);
      expect(await phone.engine.preview()).toMatchObject({
        send: 0,
        sendBytes: 0,
        receive: 1,
        receiveBytes: 1,
      });
      await phone.sync();
      expect(phone.paths()).toEqual(["k.md", "x/mine.md"]);
      expect(await sentByPhone()).toBe(0);
    });
  }

  test("the files over the maximum size of either side are told apart", async () => {
    fill(laptop, { "theirs.bin": "x".repeat(50), "k.md": "K" });
    await laptop.sync();
    fill(phone, { "mine.bin": "y".repeat(50), "m.md": "M" });
    phone.settings.maxSize = 10;
    expect(await phone.engine.preview()).toMatchObject({
      send: 1,
      receive: 1,
      tooLarge: 2,
    });
    phone.settings.exclusions = ["*.bin"];
    expect((await phone.engine.preview()).tooLarge).toBe(0);
  });
});

/**
 * One mebibyte.
 */
const MB = 1024 * 1024;

describe("the progress of a long sending", () => {
  /**
   * Put two notes, and two attachments that are too large for one batch.
   */
  function fillLarge(): void {
    fill(laptop, { "a.md": "one", "b.md": "two" });
    for (const [seed, path] of ["c.jpg", "d.jpg"].entries()) {
      laptop.vault.put(path, new Random(seed).bytes(9 * 1024 * 1024), OLD);
    }
  }

  /**
   * Get what was told since the last call, without repetitions.
   */
  function told(): string[] {
    return laptop.progress
      .splice(0)
      .map(({ phase, done, total }) => `${phase} ${done}/${total}`)
      .filter((text, i, all) => text !== all[i - 1]);
  }

  /**
   * Get the sizes told since the last call, without repetitions.
   */
  function sizes(): ProgressBytes[] {
    return laptop.progress
      .splice(0)
      .flatMap(({ bytes }) => (bytes ? [bytes] : []))
      .filter(
        ({ done, total }, i, all) =>
          done !== all[i - 1]?.done || total !== all[i - 1]?.total,
      );
  }

  /**
   * Expect sizes that grow up to a total that never changes.
   */
  function expectGrowth(told: ProgressBytes[], total: number): void {
    expect([...new Set(told.map((bytes) => bytes.total))]).toEqual([total]);
    const done = told.map((bytes) => bytes.done);
    expect(done).toEqual([...done].sort((a, b) => a - b));
    expect(done[0]).toBe(0);
    expect(done[done.length - 1]).toBe(total);
  }

  test("the sending is told before the first upload", async () => {
    laptop.vault.put("c.jpg", new Random(1).bytes(1024 * 1024), OLD);
    let before: string[] = [];
    laptop.hook = ({ method, when }) => {
      if (method === "uploadBlob" && when === "before") {
        laptop.hook = undefined;
        before = told();
      }
    };
    await laptop.sync();
    expect(before[before.length - 1]).toBe("sending 0/1");
  });

  test("the count goes on from one batch to the next", async () => {
    // The check of the files tells its progress every hundred files.
    for (let i = 0; i < 120; i++) {
      laptop.vault.put(`old/${i}.md`, `note ${i}`, OLD);
    }
    await laptop.sync();
    told();
    fillLarge();
    const cycles: string[][] = [];
    let again = true;
    while (again) {
      ({ again } = await laptop.cycle());
      cycles.push(told());
    }
    expect(cycles.length).toBeGreaterThan(2);
    expect(cycles[0]![0]).toBe("checking-files 100/124");
    const counts = cycles
      .flat()
      .filter((text) => text.startsWith("sending"))
      .filter((text, i, all) => text !== all[i - 1]);
    expect(counts[0]).toBe("sending 0/4");
    expect(counts[counts.length - 1]).toBe("sending 4/4");
    expect(counts).toEqual([...new Set(counts)].sort());
    // The files are checked again before each batch, which is not told.
    for (const cycle of cycles.slice(1, -1)) {
      expect(cycle.every((text) => text.startsWith("sending"))).toBe(true);
    }
    expect(cycles[cycles.length - 1]).toEqual(["checking-files 100/124"]);
    laptop.vault.put("e.md", "three");
    await laptop.sync();
    expect(told()).toEqual([
      "checking-files 100/125",
      "sending 0/1",
      "sending 1/1",
    ]);
  });

  test("a file whose upload failed stays in the count", async () => {
    await laptop.sync();
    for (const seed of [1, 2, 3]) {
      laptop.vault.put(`${seed}.jpg`, new Random(seed).bytes(1024 * 1024), OLD);
    }
    let failures = 2;
    laptop.hook = ({ method, when }) => {
      if (method === "uploadBlob" && when === "before" && failures > 0) {
        failures -= 1;
        throw new RemoteError("offline", "No network.");
      }
    };
    expect((await laptop.sync()).outcome.kind).toBe("offline");
    const first = told();
    expect(first[0]).toBe("sending 0/3");
    expect(first[first.length - 1]).toBe("sending 2/3");
    await laptop.sync();
    expect(told()).toEqual(["sending 2/3", "sending 3/3"]);
  });

  test("a note edited again and again next to a blocked file counts once", async () => {
    laptop.vault.put("c.jpg", new Random(1).bytes(1024 * 1024), OLD);
    laptop.hook = ({ method, when }) => {
      if (method === "uploadBlob" && when === "before") {
        throw waiting(clock.time + 60 * 60 * 1000, "blobs");
      }
    };
    laptop.vault.put("a.md", "text");
    await laptop.sync();
    expect(told()).toEqual(["sending 0/2", "sending 1/2"]);
    for (let i = 0; i < 3; i++) {
      laptop.vault.put("a.md", `text ${i}`);
      await laptop.sync();
      // The note was sent, so it is left to send again.
      expect(told()).toEqual(["sending 0/2", "sending 1/2"]);
    }
  });

  test("a finished count is not shown at the next sending", async () => {
    laptop.vault.put("c.jpg", new Random(1).bytes(1024 * 1024), OLD);
    expect((await laptop.cycle()).again).toBe(true);
    expect(told().pop()).toBe("sending 1/1");
    laptop.vault.put("a.md", "text");
    await laptop.sync();
    expect(told()).toEqual(["sending 0/1", "sending 1/1"]);
  });

  test("the count goes on after a pause of the server", async () => {
    fillLarge();
    let uploads = 0;
    laptop.hook = ({ method, when }) => {
      if (method === "uploadBlob" && when === "before") {
        uploads += 1;
        if (uploads > 3) {
          throw waiting(clock.time + 60 * 60 * 1000, "blobs");
        }
      }
    };
    const { outcome } = await laptop.sync();
    expect(outcome.kind).toBe("waiting");
    const last = told().pop()!;
    expect(last).toMatch(/^sending [1-3]\/4$/u);
    laptop.hook = undefined;
    clock.pass(60 * 60 * 1000);
    await laptop.sync();
    const next = told();
    expect(next[0]).toBe(last);
    expect(next[next.length - 1]).toBe("sending 4/4");
  });

  test("a batch that a pause left behind is counted once it arrives", async () => {
    await laptop.sync();
    for (let i = 0; i < 1100; i++) {
      laptop.vault.put(`${i}.md`, String(i).padStart(10), OLD);
    }
    let requests = 0;
    laptop.hook = ({ method, when }) => {
      if (method === "applyWrites" && when === "before" && ++requests === 2) {
        throw waiting(clock.time + 60 * 60 * 1000, "writes");
      }
    };
    expect((await laptop.sync()).outcome.kind).toBe("waiting");
    const first = laptop.progress.splice(0);
    clock.pass(60 * 60 * 1000);
    await laptop.sync();
    const all = [...first, ...laptop.progress.splice(0)].filter(
      ({ phase }) => phase === "sending",
    );
    laptop.progress.push(...all);
    expect(told()).toEqual([
      "sending 0/1100",
      "sending 500/1100",
      "sending 1000/1100",
      "sending 1100/1100",
    ]);
    laptop.progress.push(...all);
    expectGrowth(sizes(), 11_000);
  });

  test("a sending that failed does not hide the reading of the history", async () => {
    for (let i = 0; i < 120; i++) {
      laptop.vault.put(`${i}.md`, `note ${i}`, OLD);
    }
    await laptop.sync();
    await phone.sync();
    laptop.vault.put("a.md", "text");
    laptop.hook = ({ method, when }) => {
      if (method === "applyWrites" && when === "before") {
        laptop.hook = undefined;
        throw new RemoteError("offline", "No network.");
      }
    };
    expect((await laptop.sync()).outcome.kind).toBe("offline");
    told();
    // The commits are read page by page from fifty.
    for (let i = 0; i < 60; i++) {
      phone.vault.put("b.md", `text ${i}`);
      await phone.sync();
    }
    await laptop.sync();
    const next = told();
    expect(next[0]).toMatch(/^reading-history /u);
    expect(next.filter((text) => !text.startsWith("reading-history"))).toEqual([
      "sending 0/1",
      "sending 1/1",
      "checking-files 100/121",
      "receiving 0/1",
      "receiving 1/1",
    ]);
  });

  test("a long history to read between two batches is told", async () => {
    for (let i = 0; i < 120; i++) {
      laptop.vault.put(`${i}.md`, `note ${i}`, OLD);
    }
    await laptop.sync();
    await phone.sync();
    fillLarge();
    let { again } = await laptop.cycle();
    while (again && !told().includes("sending 3/4")) {
      ({ again } = await laptop.cycle());
    }
    expect(again).toBe(true);
    for (let i = 0; i < 60; i++) {
      phone.vault.put("e.md", `text ${i}`);
      await phone.sync();
    }
    await laptop.sync();
    const next = told();
    const read = next.findIndex((text) => text.startsWith("reading-history"));
    expect(next.slice(0, read)).toEqual(["sending 3/4"]);
    expect(
      next.slice(read).filter((text) => !text.startsWith("reading-history")),
    ).toEqual([
      "checking-files 100/124",
      "sending 3/4",
      "sending 4/4",
      "receiving 0/1",
      "receiving 1/1",
      "checking-files 100/125",
    ]);
  });

  test("a refused batch is not taken for one that is still leaving", async () => {
    for (let i = 0; i < 120; i++) {
      laptop.vault.put(`${i}.md`, `note ${i}`, OLD);
    }
    await laptop.sync();
    laptop.vault.put("c.jpg", new Random(1).bytes(MB), OLD);
    laptop.vault.put("d.jpg", new Random(2).bytes(MB), OLD);
    let failures = 2;
    laptop.hook = ({ method, when }) => {
      if (method === "uploadBlob" && when === "before" && failures > 0) {
        failures -= 1;
        throw new RemoteError("offline", "No network.");
      }
      if (method === "applyWrites" && when === "before") {
        throw new RemoteError("request", "Refused.");
      }
    };
    expect((await laptop.sync()).outcome.kind).toBe("offline");
    expect(told()).not.toContain("sending 1/2");
    laptop.hook = undefined;
    await laptop.sync();
    expect(told()[0]).toBe("checking-files 100/122");
  });

  test("the size sent grows while a single large file leaves", async () => {
    laptop.vault.put("c.jpg", new Random(1).bytes(5 * MB), OLD);
    await laptop.sync();
    const told = sizes();
    expectGrowth(told, 5 * MB);
    // The file leaves in three packs.
    expect(told).toHaveLength(4);
  });

  test("the size sent goes on from one batch to the next", async () => {
    fillLarge();
    await laptop.sync();
    // The two notes have three bytes each.
    expectGrowth(sizes(), 18 * MB + 6);
  });

  test("what was uploaded before a pause is not counted twice", async () => {
    fillLarge();
    let uploads = 0;
    laptop.hook = ({ method, when }) => {
      if (method === "uploadBlob" && when === "before" && ++uploads > 3) {
        throw waiting(clock.time + 60 * 60 * 1000, "blobs");
      }
    };
    expect((await laptop.sync()).outcome.kind).toBe("waiting");
    const first = sizes();
    expect(first[first.length - 1]!.done).toBeGreaterThan(4 * MB);
    laptop.hook = undefined;
    clock.pass(60 * 60 * 1000);
    await laptop.sync();
    expectGrowth([...first, ...sizes()], 18 * MB + 6);
  });

  test("notes that leave in records after an upload are not counted twice", async () => {
    for (let i = 0; i < 30; i++) {
      laptop.vault.put(`${i}.jpg`, new Random(i).bytes(MB / 10), OLD);
    }
    let uploads = 0;
    laptop.hook = ({ method, when }) => {
      if (method === "uploadBlob" && when === "before" && ++uploads > 1) {
        throw waiting(clock.time + 60 * 60 * 1000, "blobs");
      }
    };
    await laptop.sync();
    expect(uploads).toBe(2);
    expect(laptop.progress[laptop.progress.length - 1]).toMatchObject({
      done: 30,
      total: 30,
    });
    expectGrowth(sizes(), 30 * Math.floor(MB / 10));
  });

  test("a file that grows while it leaves never goes beyond the total", async () => {
    laptop.vault.put("c.jpg", new Random(1).bytes(3 * MB), OLD);
    laptop.vault.put("d.jpg", new Random(2).bytes(3 * MB), OLD);
    laptop.hook = ({ method, when }) => {
      if (method === "uploadBlob" && when === "before") {
        laptop.hook = undefined;
        laptop.vault.put("d.jpg", new Random(3).bytes(8 * MB));
      }
    };
    await laptop.sync();
    const told = sizes();
    expect(told.filter(({ done, total }) => done > total)).toEqual([]);
    expect(told[told.length - 1]).toEqual({ done: 11 * MB, total: 11 * MB });
  });

  test("a content that the server has is not counted", async () => {
    const photo = new Random(1).bytes(MB);
    laptop.vault.put("c.jpg", photo, OLD);
    laptop.vault.put("copy.jpg", photo, OLD);
    await laptop.sync();
    expectGrowth(sizes(), MB);
    laptop.vault.put("again.jpg", photo, OLD);
    await laptop.sync();
    expect(sizes()).toEqual([{ done: 0, total: 0 }]);
  });
});

describe("the progress of a receiving", () => {
  test("the files and their size are told from the first download", async () => {
    laptop.vault.put("c.jpg", new Random(1).bytes(3 * MB), OLD);
    laptop.vault.put("d.jpg", new Random(2).bytes(MB), OLD);
    await laptop.sync();
    let before: Progress | undefined;
    phone.hook = ({ method, when }) => {
      if (method === "getBlob" && when === "before") {
        before ??= phone.progress[phone.progress.length - 1];
      }
    };
    await phone.sync();
    const total = 4 * MB;
    const start = {
      phase: "receiving",
      done: 0,
      total: 2,
      bytes: { done: 0, total },
    };
    expect(before).toEqual(start);
    const told = phone.progress.filter(({ phase }) => phase === "receiving");
    expect(told[0]).toEqual(start);
    expect([3 * MB, MB]).toContain(
      told.find(({ done }) => done === 1)!.bytes!.done,
    );
    expect(told[told.length - 1]).toEqual({
      ...start,
      done: 2,
      bytes: { done: total, total },
    });
  });

  test("the size received grows while a single large file arrives", async () => {
    laptop.vault.put("c.jpg", new Random(1).bytes(5 * MB), OLD);
    await laptop.sync();
    await phone.sync();
    const told = phone.progress.filter(({ phase }) => phase === "receiving");
    // It comes in three packs, a little smaller than 2 MB, and only counts as
    // a file once it is written.
    expect(
      told.map(({ done, bytes }) => [done, Math.round(bytes!.done / MB)]),
    ).toEqual([
      [0, 0],
      [0, 2],
      [0, 4],
      [1, 5],
    ]);
    expect(told.every(({ bytes }) => bytes!.total === 5 * MB)).toBe(true);
  });

  test("the parts of a large file add up to the files before it", async () => {
    for (const [seed, path] of ["c.jpg", "d.jpg"].entries()) {
      laptop.vault.put(path, new Random(seed).bytes(5 * MB), OLD);
    }
    await laptop.sync();
    await phone.sync();
    const sizes = phone.progress
      .filter(({ phase }) => phase === "receiving")
      .map(({ bytes }) => bytes!.done);
    expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
    expect(new Set(sizes).size).toBe(sizes.length);
    expect(sizes[sizes.length - 1]).toBe(10 * MB);
    expect(sizes.length).toBeGreaterThan(5);
  });

  test("what arrived of a file whose download fails is not kept", async () => {
    laptop.vault.put("c.jpg", new Random(1).bytes(5 * MB), OLD);
    await laptop.sync();
    let downloads = 0;
    phone.hook = ({ method, when }) => {
      if (method === "getBlob" && when === "before" && ++downloads === 2) {
        throw new RemoteError("offline", "No network.");
      }
    };
    await phone.cycle();
    const told = phone.progress.splice(0);
    expect(told.some(({ bytes }) => bytes && bytes.done > MB)).toBe(true);
    const last = { phase: "receiving", done: 0, total: 0 };
    const nothing = { done: 0, total: 0 };
    expect(told[told.length - 1]).toEqual({ ...last, bytes: nothing });
    await phone.sync();
    const { done, bytes } = phone.progress[phone.progress.length - 1]!;
    expect([done, bytes]).toEqual([1, { done: 5 * MB, total: 5 * MB }]);
  });

  test("a file that could not be downloaded is not counted as received", async () => {
    laptop.vault.put("c.jpg", new Random(1).bytes(3 * MB), OLD);
    await laptop.sync();
    // Files that leave together can share a pack.
    laptop.vault.put("d.jpg", new Random(2).bytes(MB), OLD);
    await laptop.sync();
    let failures = 1;
    phone.hook = ({ method, when }) => {
      if (method === "getBlob" && when === "before" && failures > 0) {
        failures -= 1;
        throw new RemoteError("offline", "No network.");
      }
    };
    expect((await phone.cycle()).applied).toBe(1);
    const first = phone.progress.splice(0);
    const { done, total, bytes } = first[first.length - 1]!;
    expect([done, total]).toEqual([1, 1]);
    expect(bytes!.done).toBe(bytes!.total);
    await phone.sync();
    const next = phone.progress[phone.progress.length - 1]!;
    expect([next.done, next.total]).toEqual([1, 1]);
    // Each file was counted once, by the cycle that wrote it.
    expect(bytes!.done + next.bytes!.done).toBe(4 * MB);
  });

  test("a content that the disk already has is not counted as received", async () => {
    laptop.vault.put("c.jpg", new Random(1).bytes(MB));
    await laptop.sync();
    await phone.sync();
    phone.vault.put("c.jpg", new Random(2).bytes(2 * MB));
    await phone.sync();
    clock.pass(60_000);
    laptop.vault.put("c.jpg", new Random(3).bytes(3 * MB));
    laptop.progress.splice(0);
    await laptop.sync();
    // Its own version stays, and the one of the phone becomes a copy.
    expect(laptop.vault.snapshot().size).toBe(2);
    const received = laptop.progress.filter(
      ({ phase }) => phase === "receiving",
    );
    expect(received[received.length - 1]!.bytes).toEqual({
      done: 2 * MB,
      total: 2 * MB,
    });
  });

  test("nothing is told when there is nothing to receive", async () => {
    await laptop.sync();
    laptop.progress.splice(0);
    await laptop.sync();
    expect(laptop.progress).toEqual([]);
  });
});
