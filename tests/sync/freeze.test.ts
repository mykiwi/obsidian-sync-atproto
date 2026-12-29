import { beforeEach, describe, expect, test } from "vitest";
import {
  Clock,
  Device,
  type DeviceOptions,
  settle,
} from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import {
  detailsOf,
  forgeCommit,
  forgeContent,
  newId,
  problemsOf,
  revisionOf,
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

/**
 * A note with room for modifications that do not touch each other.
 */
const BASE = "# Title\n\nfirst\n\nsecond\n\nthird\n";

/**
 * A time after which every failed file is tried again.
 */
const LONG = 3 * 60 * 60 * 1000;

/**
 * Start two devices on an empty vault.
 *
 * @param options What is special about the second one.
 */
async function open(options: Partial<DeviceOptions> = {}): Promise<void> {
  clock = new Clock();
  server = new FakeServer({ now: clock.now });
  await seedKeyring(server);
  laptop = await Device.start(server, clock, { name: "Laptop", seed: 1 });
  phone = await Device.start(server, clock, {
    name: "Phone",
    seed: 2,
    ...options,
  });
}

beforeEach(() => open());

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
 * Get the paths of the versions that a device wrote.
 *
 * @param name The name of the device.
 * @returns The paths, in the order of the commits.
 */
async function writtenBy(name: string): Promise<string[]> {
  return (await versionsOn(server))
    .filter(({ device }) => device === name)
    .map(({ path }) => path);
}

describe("an excluded folder", () => {
  test("a frozen file is not sent, received, deleted or replaced, then catches up", async () => {
    await begin({ "x/a.md": BASE, "x/b.md": "B", "x/n.md": "N", "k.md": "K" });
    phone.settings.exclusions = ["x"];
    laptop.vault.put("x/a.md", BASE.replace("first", "laptop"));
    laptop.vault.delete("x/b.md");
    laptop.vault.put("x/c.md", "C");
    laptop.vault.rename("x/n.md", "x/n2.md");
    laptop.vault.put("k.md", "K, then more");
    await laptop.sync();
    phone.vault.put("x/a.md", BASE.replace("third", "phone"));
    phone.vault.put("x/d.md", "D");
    await settle([phone, laptop]);
    await phone.restart();
    await settle([phone, laptop]);

    expect(phone.paths()).toEqual([
      "k.md",
      "x/a.md",
      "x/b.md",
      "x/d.md",
      "x/n.md",
    ]);
    expect(phone.vault.text("x/a.md")).toBe(BASE.replace("third", "phone"));
    expect(phone.vault.text("k.md")).toBe("K, then more");
    expect(await writtenBy("Phone")).toEqual([]);

    phone.settings.exclusions = [];
    await settle([phone, laptop]);
    expect(phone.paths()).toEqual([
      "k.md",
      "x/a.md",
      "x/c.md",
      "x/d.md",
      "x/n2.md",
    ]);
    expect(phone.vault.text("x/a.md")).toBe(
      BASE.replace("first", "laptop").replace("third", "phone"),
    );
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });

  for (const closed of [false, true]) {
    test(`a file deleted ${closed ? "while Obsidian was closed" : "in Obsidian"} during the freeze comes back at its end`, async () => {
      await begin({ "x/a.md": "one", "k.md": "K" });
      phone.settings.exclusions = ["x"];
      await phone.sync();
      if (closed) {
        whileClosed(phone, (vault) => vault.delete("x/a.md"));
      } else {
        phone.vault.delete("x/a.md");
      }
      await phone.sync();
      await phone.sync();
      await phone.restart();
      await phone.sync();
      expect(phone.paths()).toEqual(["k.md"]);
      phone.settings.exclusions = [];
      await settle([phone, laptop]);
      expect(phone.vault.text("x/a.md")).toBe("one");
      expect(laptop.vault.text("x/a.md")).toBe("one");
      expect(await writtenBy("Phone")).toEqual([]);
    });
  }

  test("a file deleted everywhere during the freeze does not come back", async () => {
    await begin({ "x/a.md": "one", "k.md": "K" });
    phone.settings.exclusions = ["x"];
    await phone.sync();
    phone.vault.delete("x/a.md");
    laptop.vault.delete("x/a.md");
    await settle([laptop, phone]);
    phone.settings.exclusions = [];
    await settle([phone, laptop]);
    expect(phone.paths()).toEqual(["k.md"]);
    expect(laptop.paths()).toEqual(["k.md"]);
  });

  test("a file that did not change goes on as before after the freeze", async () => {
    await begin({ "x/a.md": "one", "k.md": "K" });
    const rev = await revisionOf(server);
    phone.settings.exclusions = ["x"];
    await phone.sync();
    phone.settings.exclusions = [];
    await settle([phone, laptop]);
    expect(await revisionOf(server)).toBe(rev);
    phone.vault.delete("x/a.md");
    await settle([phone, laptop]);
    expect(laptop.paths()).toEqual(["k.md"]);
  });
});

describe("a path that this device cannot use", () => {
  test("a hidden path of the journal is never written", async () => {
    await begin({ "a.md": "one", "k.md": "K" });
    const paths = [
      ".obsidian/plugins/evil/main.js",
      ".OBSIDIAN/app.json",
      ".trash/old.md",
      "notes/.hidden/b.md",
      "notes/.b.md",
    ];
    const { fields } = await forgeContent(server, "evil");
    await forgeCommit(
      server,
      clock.time,
      paths.map((path) => ({ file: newId(), parents: [], path, ...fields })),
    );
    laptop.vault.put("k.md", "K, then more");
    await laptop.sync();
    expect((await phone.sync()).outcome).toEqual({ kind: "done" });
    for (const path of paths) {
      expect(phone.vault.text(path)).toBeNull();
    }
    expect(phone.vault.text("k.md")).toBe("K, then more");
  });

  test("a note that another device moved to a hidden path stays where it is", async () => {
    await begin({ "a.md": "one", "k.md": "K" });
    const [version] = (await versionsOn(server)).filter(
      ({ path }) => path === "a.md",
    );
    const { commit, file, hash, size, chunks } = version!;
    await forgeCommit(server, clock.time, [
      { file, parents: [commit], path: ".trash/a.md", hash, size, chunks },
    ]);
    await phone.sync();
    expect(phone.vault.text("a.md")).toBe("one");
    expect(phone.vault.text(".trash/a.md")).toBeNull();
  });

  test("a name that the system forbids is a problem here, and only here", async () => {
    await open({ vault: { system: "windows" } });
    await begin({ "plan.md": "plan", "k.md": "K" });
    laptop.vault.put("what?.md", "question");
    laptop.vault.put("CON.md", "reserved");
    laptop.vault.put("dir./a.md", "dot");
    laptop.vault.rename("plan.md", "plan: B.md");
    laptop.vault.put("k.md", "K, then more");
    await settle([laptop, phone]);
    expect(phone.paths()).toEqual(["k.md", "plan.md"]);
    expect(phone.vault.text("k.md")).toBe("K, then more");
    expect(await problemsOf(phone)).toEqual({
      "what?.md": "name-impossible",
      "CON.md": "name-impossible",
      "dir./a.md": "name-impossible",
      "plan.md": "name-impossible",
    });
    expect(await problemsOf(laptop)).toEqual({});
    expect(await writtenBy("Phone")).toEqual([]);

    laptop.vault.rename("what?.md", "what.md");
    laptop.vault.rename("CON.md", "console.md");
    laptop.vault.rename("dir./a.md", "dir/a.md");
    laptop.vault.rename("plan: B.md", "plan B.md");
    await settle([laptop, phone]);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    expect(await problemsOf(phone)).toEqual({});
  });

  test("two names that differ only by case do not replace each other", async () => {
    await open({ vault: { ignoreCase: true } });
    laptop.vault.put("Note.md", "upper");
    laptop.vault.put("note.md", "lower");
    laptop.vault.put("k.md", "K");
    await settle([laptop, phone]);
    expect(phone.paths()).toHaveLength(2);
    expect(Object.values(await problemsOf(phone))).toEqual(["case-clash"]);
    const kept = phone.paths().find((path) => path !== "k.md")!;
    expect(phone.vault.text(kept)).toBe(laptop.vault.text(kept));
    await settle([phone, laptop]);
    expect(laptop.vault.text("Note.md")).toBe("upper");
    expect(laptop.vault.text("note.md")).toBe("lower");
    expect(await writtenBy("Phone")).toEqual([]);

    const other = kept === "note.md" ? "Note.md" : "note.md";
    laptop.vault.rename(other, "third.md");
    await settle([laptop, phone]);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    expect(await problemsOf(phone)).toEqual({});
  });

  test("a name that Obsidian would change is never sent", async () => {
    await begin({ "tracked.md": "one", "k.md": "K" });
    laptop.vault.put("with\u00a0space.md", "new");
    laptop.vault.put("back\\slash.md", "new");
    laptop.vault.put(`${"long/".repeat(210)}a.md`, "new");
    laptop.vault.rename("tracked.md", "tracked\u00a0.md");
    laptop.vault.put("k.md", "K, then more");
    await settle([laptop, phone]);
    expect(phone.paths()).toEqual(["k.md", "tracked.md"]);
    expect(phone.vault.text("k.md")).toBe("K, then more");
    expect(Object.values(await problemsOf(laptop))).toEqual(
      Array.from({ length: 4 }, () => "path-invalid"),
    );

    laptop.vault.rename("with\u00a0space.md", "with space.md");
    laptop.vault.rename("tracked\u00a0.md", "tracked 2.md");
    await settle([laptop, phone]);
    expect(phone.paths()).toEqual(["k.md", "tracked 2.md", "with space.md"]);
  });

  test("a name written with separate accents never makes a version that readers refuse", async () => {
    const name = "e\u0301te\u0301.md";
    laptop.vault.put(name, "summer");
    laptop.vault.put("k.md", "K");
    await settle([laptop, phone]);
    laptop.vault.put(name, "summer, then more");
    await settle([laptop, phone]);
    expect(laptop.vault.text(name)).toBe("summer, then more");
    expect(laptop.paths()).toHaveLength(2);
    for (const { path, refused } of await versionsOn(server)) {
      expect(path).toBe(path.normalize("NFC"));
      expect(refused).toBeUndefined();
    }
    expect(await problemsOf(phone)).toEqual({});
  });
});

describe("a file that is too large", () => {
  test("a deletion made elsewhere does not touch it once it changed here", async () => {
    const files = { "a.md": "a".repeat(101), "b.md": "b".repeat(101) };
    // A vault that becomes empty would ask before it deletes anything.
    await begin({ ...files, "k.md": "K" });
    laptop.settings.maxSize = 100;
    laptop.vault.put("a.md", "typed here".repeat(20));
    phone.vault.delete("a.md");
    phone.vault.delete("b.md");
    await settle([phone, laptop]);
    expect(laptop.paths()).toEqual(["a.md", "k.md"]);
    expect(await problemsOf(laptop)).toEqual({ "a.md": "too-large" });
    laptop.settings.maxSize = 1000;
    await settle([laptop, phone]);
    expect(phone.vault.text("a.md")).toBe("typed here".repeat(20));
  });

  test("the copy that a new device already has follows what happens elsewhere", async () => {
    const names = ["deleted.bin", "renamed.bin", "edited.bin"];
    for (const name of names) {
      laptop.vault.put(name, name.repeat(20));
      phone.vault.put(name, name.repeat(20));
    }
    laptop.vault.put("k.md", "K");
    await laptop.sync();
    phone.settings.maxSize = 100;
    await phone.sync();
    laptop.vault.delete("deleted.bin");
    laptop.vault.rename("renamed.bin", "new name.bin");
    laptop.vault.put("edited.bin", "new content".repeat(20));
    await settle([laptop, phone]);
    phone.settings.maxSize = 1000;
    await settle([phone, laptop]);
    expect(laptop.paths()).toEqual(["edited.bin", "k.md", "new name.bin"]);
    expect(laptop.vault.text("edited.bin")).toBe("new content".repeat(20));
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    expect(await problemsOf(phone)).toEqual({});
  });

  test("it is not sent until the limit allows it", async () => {
    await begin({ "tracked.md": "small", "k.md": "K" });
    laptop.settings.maxSize = 100;
    laptop.vault.put("new.md", "n".repeat(101));
    laptop.vault.put("tracked.md", "t".repeat(101));
    laptop.vault.put("fits.md", "f".repeat(100));
    await settle([laptop, phone]);
    expect(phone.paths()).toEqual(["fits.md", "k.md", "tracked.md"]);
    expect(phone.vault.text("tracked.md")).toBe("small");
    expect(await problemsOf(laptop)).toEqual({
      "new.md": "too-large",
      "tracked.md": "too-large",
    });
    expect(await detailsOf(laptop)).toEqual({
      "new.md": "101",
      "tracked.md": "101",
    });
    laptop.settings.maxSize = 101;
    await settle([laptop, phone]);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    expect(await problemsOf(laptop)).toEqual({});
  });

  test("it is not received until the limit allows it", async () => {
    await begin({ "tracked.md": "small", "k.md": "K" });
    phone.settings.maxSize = 100;
    laptop.vault.put("new.md", "n".repeat(101));
    laptop.vault.put("tracked.md", "t".repeat(101));
    laptop.vault.put("fits.md", "f".repeat(100));
    await settle([laptop, phone]);
    expect(phone.paths()).toEqual(["fits.md", "k.md", "tracked.md"]);
    expect(phone.vault.text("tracked.md")).toBe("small");
    expect(await problemsOf(phone)).toEqual({
      "new.md": "too-large",
      "tracked.md": "too-large",
    });
    expect(await detailsOf(phone)).toEqual({
      "new.md": "101",
      "tracked.md": "101",
    });
    phone.settings.maxSize = 101;
    await settle([phone, laptop]);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    expect(await problemsOf(phone)).toEqual({});
  });
});

describe("a content that cannot be trusted", () => {
  test("a content that does not have its announced hash is never written", async () => {
    await begin({ "a.md": "one", "k.md": "K" });
    const [version] = (await versionsOn(server)).filter(
      ({ path }) => path === "a.md",
    );
    const { fields } = await forgeContent(server, "not what was announced");
    const hash = "0".repeat(64);
    await forgeCommit(server, clock.time, [
      {
        file: version!.file,
        parents: [version!.commit],
        path: "a.md",
        ...fields,
        hash,
      },
      { file: newId(), parents: [], path: "new.md", ...fields, hash },
    ]);
    laptop.vault.put("k.md", "K, then more");
    await laptop.sync();
    await phone.sync();
    expect(phone.paths()).toEqual(["a.md", "k.md"]);
    expect(phone.vault.text("a.md")).toBe("one");
    expect(phone.vault.text("k.md")).toBe("K, then more");
    expect(await problemsOf(phone)).toEqual({
      "a.md": "content-altered",
      "new.md": "content-altered",
    });
  });
});

describe("the list of problems", () => {
  test("a failed write is tried again after a growing delay, not at each cycle", async () => {
    await begin({ "k.md": "K" });
    phone.vault.faults.set("a.md", "write");
    laptop.vault.put("a.md", "content");
    await laptop.sync();
    const problem = async () =>
      [...(await phone.store.readAll("problems")).values()][0]!;
    await phone.cycle();
    const first = await problem();
    expect(first).toMatchObject({ path: "a.md", tries: 1 });
    for (let turn = 0; turn < 3; turn++) {
      await phone.cycle();
    }
    expect(await problem()).toEqual(first);
    const gaps: number[] = [];
    for (let last = first; gaps.length < 3;) {
      await phone.cycle();
      const next = await problem();
      if (next.tries > last.tries) {
        gaps.push(next.lastTry - last.lastTry);
        last = next;
      }
    }
    expect(gaps[1]).toBeGreaterThan(gaps[0]!);
    expect(gaps[2]).toBeGreaterThan(gaps[1]!);
    expect((await problem()).since).toBe(first.since);
  });

  test("a solved problem leaves the list", async () => {
    await begin({ "k.md": "K" });
    phone.vault.faults.set("a.md", "write");
    laptop.vault.put("a.md", "content");
    await laptop.sync();
    await phone.sync();
    expect(await problemsOf(phone)).toEqual({ "a.md": "write-failed" });
    phone.vault.faults.clear();
    clock.pass(LONG);
    await phone.sync();
    expect(await problemsOf(phone)).toEqual({});
    expect(phone.vault.text("a.md")).toBe("content");
  });

  test("the user can ask for a new attempt right away", async () => {
    await begin({ "k.md": "K" });
    phone.vault.faults.set("a.md", "write");
    laptop.vault.put("a.md", "content");
    await laptop.sync();
    await phone.sync();
    phone.vault.faults.clear();
    await phone.engine.retry();
    await phone.cycle();
    expect(phone.vault.text("a.md")).toBe("content");
  });
});
