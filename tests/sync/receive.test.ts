import { beforeEach, describe, expect, test } from "vitest";
import { commitKey, commitTime } from "../../src/core/format/commit.js";
import { Clock, Device, settle } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import {
  actAt,
  entryAt,
  forgeCommit,
  forgeContent,
  killAt,
  listCommitKeys,
  listPacks,
  loseLog,
  newId,
  offline,
  problemsOf,
  revisionOf,
  storedValue,
  versionsOn,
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
 * The device that writes most of the notes.
 */
let laptop: Device;

/**
 * The device that receives them.
 */
let phone: Device;

/**
 * Start two devices on an empty vault.
 *
 * @param pageSize The most items in a page of the server.
 */
async function open(pageSize?: number): Promise<void> {
  clock = new Clock();
  server = new FakeServer({
    now: clock.now,
    ...(pageSize === undefined ? {} : { pageSize }),
  });
  await seedKeyring(server);
  laptop = await Device.start(server, clock, { name: "Laptop", seed: 1 });
  phone = await Device.start(server, clock, { name: "Phone", seed: 2 });
}

/**
 * Start a device whose vault is empty.
 *
 * @returns The device, which knows nothing of the journal.
 */
async function newDevice(): Promise<Device> {
  return Device.start(server, clock, { name: "Tablet", seed: 3 });
}

/**
 * Get the file identifier and the base of a note.
 *
 * @param path The path on the disk of the phone.
 * @returns The identifier, and the commit of the version on the disk.
 */
async function fileOf(path: string): Promise<{ file: string; base: string }> {
  const entry = await entryAt(phone, path);
  return { file: entry!.file, base: entry!.base! };
}

beforeEach(() => open());

describe("reading a commit", () => {
  /**
   * The commits that nobody may trust, by what is wrong with them.
   */
  const UNREADABLE = [
    ["is not authentic", { sealed: new Uint8Array(300).fill(1) }],
    ["is not valid JSON", { plain: "{ not json" }],
    ["does not have the time of its key", { body: { at: 12 } }],
  ] as const;

  for (const [title, options] of UNREADABLE) {
    test(`a commit that ${title} is set aside, and the rest arrives`, async () => {
      laptop.vault.put("before.md", "before");
      await laptop.sync();
      const evil = await forgeContent(server, "evil");
      const key = await forgeCommit(
        server,
        clock.time,
        [{ file: newId(), parents: [], path: "evil.md", ...evil.fields }],
        options,
      );
      laptop.vault.put("after.md", "after");
      expect((await laptop.sync()).outcome).toEqual({ kind: "done" });
      expect((await phone.sync()).outcome).toEqual({ kind: "done" });
      expect(phone.paths()).toEqual(["after.md", "before.md"]);
      expect(await problemsOf(phone)).toEqual({ [key]: "commit-unreadable" });

      await phone.restart();
      await phone.sync();
      expect([...(await phone.store.readAll("aside")).keys()]).toEqual([key]);
      expect(phone.paths()).toEqual(["after.md", "before.md"]);
    });
  }

  test("a commit of a newer format stops everything until the plugin is updated", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    laptop.vault.put("a.md", "two");
    laptop.vault.put("b.md", "new");
    await laptop.sync();
    await forgeCommit(server, clock.time, [], { body: { v: 2 } });
    phone.vault.put("local.md", "typed here");
    const rev = await revisionOf(server);

    expect((await phone.cycle()).outcome).toEqual({ kind: "update" });
    await phone.restart();
    expect((await phone.cycle()).outcome).toEqual({ kind: "update" });
    expect(await revisionOf(server)).toBe(rev);
    expect(phone.paths()).toEqual(["a.md", "local.md"]);
    expect(phone.vault.text("a.md")).toBe("one");
  });

  test("a commit set aside is read again by another version of the plugin", async () => {
    laptop.vault.put("a.md", "readable after the update");
    await laptop.sync();
    const [{ key, cid }] = (await listCommitKeys(server)) as [
      { key: string; cid: string },
    ];
    await phone.store.write([
      {
        table: "aside",
        key,
        value: { key, cid, reason: "old", newer: true, reader: "0.9.0" },
      },
    ]);
    await phone.restart();
    expect((await phone.sync()).outcome).toEqual({ kind: "done" });
    expect(phone.vault.text("a.md")).toBe("readable after the update");
    expect((await phone.store.readAll("aside")).size).toBe(0);
  });

  test("a commit set aside is read again during a full comparison", async () => {
    laptop.vault.put("start.md", "start");
    await settle([laptop, phone]);
    laptop.vault.put("a.md", "readable");
    await laptop.sync();
    const { key, cid } = (await listCommitKeys(server))[1]!;
    await phone.store.write([
      {
        table: "aside",
        key,
        value: { key, cid, reason: "old", newer: false, reader: "1.0.0" },
      },
    ]);
    await phone.restart();
    await phone.sync();
    expect(phone.paths()).toEqual(["start.md"]);
    laptop.vault.put("b.md", "not in the log");
    await laptop.sync();
    await loseLog(server);
    await phone.sync();
    expect(phone.vault.text("b.md")).toBe("not in the log");
    expect(phone.vault.text("a.md")).toBe("readable");
  });

  test("a change with a refused path freezes its file, and the others pass", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const { file, base } = await fileOf("a.md");
    const evil = await forgeContent(server, "evil");
    const good = await forgeContent(server, "good");
    await forgeCommit(server, clock.time, [
      { file, parents: [base], path: "../evil.md", ...evil.fields },
      { file: newId(), parents: [], path: "good.md", ...good.fields },
    ]);
    await phone.sync();
    phone.vault.put("a.md", "typed on the frozen file");
    await phone.sync();
    expect(phone.paths()).toEqual(["a.md", "good.md"]);
    expect(phone.vault.text("a.md")).toBe("typed on the frozen file");
    expect(await problemsOf(phone)).toEqual({ "a.md": "change-invalid" });
    expect(
      (await versionsOn(server)).filter(({ device }) => device === "Phone"),
    ).toEqual([]);
  });

  test("a change without its content fields freezes its file only", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const { file, base } = await fileOf("a.md");
    const good = await forgeContent(server, "good");
    await forgeCommit(server, clock.time, [
      { file, parents: [base], path: "a.md" },
      { file: newId(), parents: [], path: "good.md", ...good.fields },
    ]);
    await phone.sync();
    expect(phone.vault.text("a.md")).toBe("one");
    expect(phone.vault.text("good.md")).toBe("good");
    expect(await problemsOf(phone)).toEqual({ "a.md": "change-invalid" });
  });

  test("an unknown field and an unknown origin change nothing", async () => {
    const { fields } = await forgeContent(server, "from later");
    await forgeCommit(
      server,
      clock.time,
      [
        {
          file: newId(),
          parents: [],
          path: "a.md",
          origin: "teleport",
          color: "red",
          ...fields,
        },
      ],
      { body: { mood: "good" } },
    );
    await phone.sync();
    expect(phone.vault.text("a.md")).toBe("from later");
    expect(await problemsOf(phone)).toEqual({});
  });
});

describe("reading a pack", () => {
  test("a pack with an unknown codec concerns its own files only", async () => {
    const later = await forgeContent(server, "of a later version", 0x07);
    const good = await forgeContent(server, "good");
    await forgeCommit(server, clock.time, [
      { file: newId(), parents: [], path: "later.md", ...later.fields },
      { file: newId(), parents: [], path: "good.md", ...good.fields },
    ]);
    expect((await phone.sync()).outcome).toEqual({ kind: "done" });
    expect(phone.paths()).toEqual(["good.md"]);
    expect(Object.keys(await problemsOf(phone))).toEqual(["later.md"]);
    // The pack is fine: nobody has to send its content again.
    const packs = await phone.store.readAll("packs");
    expect(packs.get(later.packId)?.available).not.toBe(false);
  });

  test("the content of an ignored file is never downloaded", async () => {
    laptop.vault.put("big/a.md", "not for the phone");
    await laptop.sync();
    phone.settings.exclusions = ["big"];
    await phone.sync();
    expect(server.requests).not.toContain("getPack");
    expect(phone.paths()).toEqual([]);
  });
});

describe("a missing parent", () => {
  /**
   * Write a version of a note that replaces a commit nobody has.
   *
   * @param file The file identifier.
   * @param parents The other commits that it replaces.
   * @returns The key of the missing commit, and the one of the version.
   */
  async function forgeOrphan(
    file: string,
    parents: string[] = [],
  ): Promise<{ missing: string; orphan: string }> {
    const missing = commitKey(clock.time - 1000, new Uint8Array(8).fill(9));
    const { fields } = await forgeContent(server, "after the gap");
    const orphan = await forgeCommit(server, clock.time, [
      { file, parents: [...parents, missing], path: "a.md", ...fields },
    ]);
    return { missing, orphan };
  }

  test("a parent that the server has is read, and the file goes on", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const { file, base } = await fileOf("a.md");
    const at = clock.time - 1000;
    const key = commitKey(at, new Uint8Array(8).fill(9));
    const between = await forgeContent(server, "between");
    const last = await forgeContent(server, "last");
    // The parent lands after the end of the reception, just before the read.
    const reached = actAt(
      phone,
      { side: "remote", method: "getCommit", when: "before", skip: 1 },
      async () => {
        await forgeCommit(
          server,
          at,
          [{ file, parents: [base], path: "a.md", ...between.fields }],
          { key },
        );
      },
    );
    await forgeCommit(server, clock.time, [
      { file, parents: [key], path: "a.md", ...last.fields },
    ]);
    await phone.sync();
    expect(reached()).toBe(true);
    expect(phone.vault.text("a.md")).toBe("last");
    expect(await problemsOf(phone)).toEqual({});
  });

  test("a network failure on the parent delays the file, without freezing it", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const { file, base } = await fileOf("a.md");
    const at = clock.time - 1000;
    const key = commitKey(at, new Uint8Array(8).fill(9));
    const between = await forgeContent(server, "between");
    const last = await forgeContent(server, "last");
    await forgeCommit(server, clock.time, [
      { file, parents: [key], path: "a.md", ...last.fields },
    ]);
    actAt(
      phone,
      { side: "remote", method: "getCommit", when: "before", skip: 1 },
      async () => {
        await forgeCommit(
          server,
          at,
          [{ file, parents: [base], path: "a.md", ...between.fields }],
          { key },
        );
        throw offline();
      },
    );
    expect((await phone.cycle()).outcome.kind).toBe("offline");
    expect(phone.vault.text("a.md")).toBe("one");
    expect(await problemsOf(phone)).toEqual({});
    await phone.sync();
    expect(phone.vault.text("a.md")).toBe("last");
  });

  test("a parent that nobody has freezes its file, and nothing else", async () => {
    laptop.vault.put("a.md", "one");
    laptop.vault.put("b.md", "one");
    await settle([laptop, phone]);
    const { file } = await fileOf("a.md");
    await forgeOrphan(file);
    laptop.vault.put("b.md", "two");
    await laptop.sync();
    await phone.sync();
    phone.vault.put("a.md", "typed on the frozen file");
    await phone.sync();
    expect(phone.vault.text("b.md")).toBe("two");
    expect(phone.vault.text("a.md")).toBe("typed on the frozen file");
    expect(phone.paths()).toEqual(["a.md", "b.md"]);
    expect(await problemsOf(phone)).toEqual({ "a.md": "history-incomplete" });
    expect(
      (await versionsOn(server)).filter(({ device }) => device === "Phone"),
    ).toEqual([]);
  });

  test("a parent that was set aside freezes its file until it can be read", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const { file, base } = await fileOf("a.md");
    const between = await forgeContent(server, "between");
    const last = await forgeContent(server, "last");
    const key = await forgeCommit(server, clock.time - 1000, [
      { file, parents: [base], path: "a.md", ...between.fields },
    ]);
    await forgeCommit(server, clock.time, [
      { file, parents: [key], path: "a.md", ...last.fields },
    ]);
    const { cid } = (await listCommitKeys(server)).find(
      (commit) => commit.key === key,
    )!;
    const aside = { key, cid, reason: "unknown", newer: false };
    await phone.store.write([
      { table: "aside", key, value: { ...aside, reader: "1.0.0" } },
    ]);
    await phone.restart();
    await phone.sync();
    expect(phone.vault.text("a.md")).toBe("one");
    expect(await problemsOf(phone)).toEqual({
      [key]: "commit-unreadable",
      "a.md": "history-incomplete",
    });

    // The plugin was updated.
    await phone.store.write([
      { table: "aside", key, value: { ...aside, reader: "0.9.0" } },
    ]);
    await phone.restart();
    await phone.sync();
    expect(phone.vault.text("a.md")).toBe("last");
    expect(await problemsOf(phone)).toEqual({});
  });

  test("continuing from the newest version unfreezes the file on every device", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const { file, base } = await fileOf("a.md");
    const { missing, orphan } = await forgeOrphan(file);
    await settle([laptop, phone]);
    expect(await problemsOf(laptop)).toEqual({ "a.md": "history-incomplete" });
    await phone.engine.request({ kind: "continue", file });
    await settle([phone, laptop]);
    const versions = await versionsOn(server);
    const last = versions[versions.length - 1]!;
    expect(last.parents).toEqual([base, orphan, missing].sort());
    for (const device of [laptop, phone]) {
      expect(device.vault.text("a.md")).toBe("after the gap");
      expect(device.paths()).toEqual(["a.md"]);
      expect(await problemsOf(device)).toEqual({});
    }
  });

  test("continuing records what the disk has before it is replaced", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const { file, base } = await fileOf("a.md");
    await forgeOrphan(file);
    await phone.sync();
    phone.vault.put("a.md", "typed on the frozen file");
    await phone.sync();
    await phone.engine.request({ kind: "continue", file });
    await settle([phone, laptop]);
    const mine = (await versionsOn(server)).filter(
      ({ device }) => device === "Phone",
    );
    expect(mine[0]!.parents).toEqual([base]);
    expect(await phone.engine.content(mine[0]!.hash!)).toEqual(
      new TextEncoder().encode("typed on the frozen file"),
    );
    expect(laptop.vault.snapshot()).toEqual(phone.vault.snapshot());
    expect(await problemsOf(phone)).toEqual({});
    expect(await problemsOf(laptop)).toEqual({});
  });
});

describe("a content whose chunks are in several commits", () => {
  /**
   * Cut a text in a part and in the end of a version, without writing them.
   *
   * @returns The part, the changes that need it, and the key that it has.
   */
  async function cutText(): Promise<{
    part: object;
    changes: object[];
    key: string;
  }> {
    const [start, end, whole] = await Promise.all(
      ["the start, ", "the end", "the start, the end"].map((text) =>
        forgeContent(server, text),
      ),
    );
    const key = commitKey(clock.time - 1000, new Uint8Array(8).fill(9));
    const { hash, size } = whole!.fields;
    const { chunks } = end!.fields;
    const { size: _, ...part } = start!.fields;
    return {
      part,
      changes: [
        { file: newId(), parents: [], path: "a.md", hash, size, chunks },
        { file: newId(), parents: [], path: "b.md", ...end!.fields },
      ].map((change, at) => (at === 0 ? { ...change, after: key } : change)),
      key,
    };
  }

  /**
   * Write the commit of the part.
   *
   * @param key The commit key.
   * @param part The part, valid or not.
   */
  async function writePart(key: string, part: unknown): Promise<void> {
    await forgeCommit(server, commitTime(key), [], { key, body: { part } });
  }

  test("arrives as a whole", async () => {
    const { part, changes, key } = await cutText();
    await writePart(key, part);
    await forgeCommit(server, clock.time, changes);
    await phone.sync();
    expect(phone.vault.text("a.md")).toBe("the start, the end");
    expect(phone.vault.text("b.md")).toBe("the end");
    expect(await problemsOf(phone)).toEqual({});
  });

  test("is asked for again when its part comes later than the log says", async () => {
    await phone.sync();
    const { part, changes, key } = await cutText();
    await forgeCommit(server, clock.time, changes);
    const reached = actAt(
      phone,
      { side: "remote", method: "getCommit", when: "before", skip: 1 },
      () => writePart(key, part),
    );
    await phone.sync();
    expect(reached()).toBe(true);
    expect(phone.vault.text("a.md")).toBe("the start, the end");
    expect(await problemsOf(phone)).toEqual({});
  });

  for (const title of ["is not there", "is not valid", "is too short"]) {
    test(`is a problem for its file alone when a part ${title}`, async () => {
      const { part, changes, key } = await cutText();
      if (title === "is not valid") {
        await writePart(key, { ...part, chunks: [] });
      } else if (title === "is too short") {
        const { fields } = await forgeContent(server, "the");
        await writePart(key, { ...part, chunks: fields.chunks });
      }
      await forgeCommit(server, clock.time, changes);
      expect((await phone.sync()).outcome).toEqual({ kind: "done" });
      expect(phone.paths()).toEqual(["b.md"]);
      expect(await problemsOf(phone)).toEqual({ "a.md": "content-missing" });
    });
  }

  test("is asked for again when the server lost a pack of its part", async () => {
    const { part, changes, key } = await cutText();
    await writePart(key, part);
    await forgeCommit(server, clock.time, changes);
    const [[packId]] = (part as { chunks: [string][] }).chunks as [[string]];
    const lost = await server.connect().getPack(packId);
    server.dropRecord("pack", packId);
    await phone.sync();
    expect(phone.paths()).toEqual(["b.md"]);
    expect(await problemsOf(phone)).toEqual({ "a.md": "content-missing" });
    await server
      .connect()
      .applyWrites([{ collection: "pack", key: packId, data: lost! }]);
    // A file with a problem waits before the next try.
    clock.pass(3 * 60 * 60 * 1000);
    await phone.sync();
    expect(phone.vault.text("a.md")).toBe("the start, the end");
    expect(await problemsOf(phone)).toEqual({});
  });
});

describe("following the log", () => {
  test("commits arrive whole even when a page ends in the middle of a batch", async () => {
    await open(3);
    for (let i = 0; i < 4; i++) {
      laptop.vault.put(`${i}.md`, `note ${i}`);
      laptop.vault.put(`${i}.png`, new Random(i).bytes(100));
      await laptop.sync();
    }
    await phone.sync();
    for (let i = 4; i < 9; i++) {
      laptop.vault.put(`${i}.md`, `note ${i}`);
      laptop.vault.put(`${i}.png`, new Random(i).bytes(100));
      await laptop.sync();
    }
    await phone.sync();
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    expect(phone.paths()).toHaveLength(18);
  });

  test("more than 50 unknown commits arrive", async () => {
    await open(7);
    laptop.vault.put("a.md", "first");
    await settle([laptop, phone]);
    for (let i = 0; i < 55; i++) {
      laptop.vault.put(`${i}.md`, `note ${i}`);
      await laptop.cycle();
    }
    expect((await listCommitKeys(server)).length).toBeGreaterThan(50);
    await phone.sync();
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });

  test("a send does not move the reception forward", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const cursor = await storedValue(phone, "cursor");
    expect(cursor).toBe(await revisionOf(server));
    phone.vault.put("mine.md", "from the phone");
    await phone.cycle();
    expect(await revisionOf(server)).not.toBe(cursor);
    expect(await storedValue(phone, "cursor")).toBe(cursor);
  });

  test("what another device writes between our reception and our send is received", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    phone.vault.put("mine.md", "from the phone");
    const reached = actAt(
      phone,
      { side: "remote", method: "applyWrites", when: "before" },
      async () => {
        laptop.vault.put("theirs.md", "from the laptop");
        await laptop.sync();
      },
    );
    await phone.cycle();
    expect(reached()).toBe(true);
    await phone.sync();
    expect(phone.vault.text("theirs.md")).toBe("from the laptop");
    await laptop.sync();
    expect(laptop.vault.text("mine.md")).toBe("from the phone");
  });

  for (const [method, when, skip] of [
    ["getHead", "after", 0],
    ["listOps", "before", 0],
    ["listOps", "after", 0],
    ["listOps", "after", 1],
    ["getCommit", "before", 0],
    ["getCommit", "after", 2],
  ] as const) {
    test(`an app killed at ${method} (${when}, ${skip}) misses nothing afterwards`, async () => {
      await open(3);
      laptop.vault.put("a.md", "one");
      await settle([laptop, phone]);
      for (let i = 0; i < 4; i++) {
        laptop.vault.put(`${i}.md`, `note ${i}`);
        await laptop.cycle();
      }
      expect(await killAt(phone, { side: "remote", method, when, skip })).toBe(
        true,
      );
      expect((await phone.sync()).outcome).toEqual({ kind: "done" });
      expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    });
  }
});

describe("the first reading", () => {
  /**
   * Fill a vault with one commit for each note, on a server with short pages.
   */
  async function fill(): Promise<void> {
    await open(5);
    for (let i = 0; i < 22; i++) {
      laptop.vault.put(`${i}.md`, `note ${i}`);
      await laptop.cycle();
    }
  }

  test("an interrupted reading resumes where it stopped", async () => {
    await fill();
    const pages = (): number =>
      server.requests.filter((method) => method === "listCommits").length;
    expect(
      await killAt(phone, {
        side: "remote",
        method: "listCommits",
        when: "before",
        skip: 3,
      }),
    ).toBe(true);
    expect((await phone.store.readAll("commits")).size).toBe(15);
    const before = pages();
    await phone.sync();
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    expect(pages() - before).toBe(2);
  });

  test("what is written during the reading is received too", async () => {
    await fill();
    const reached = actAt(
      phone,
      { side: "remote", method: "listCommits", when: "after", skip: 1 },
      async () => {
        laptop.vault.put("late.md", "late");
        laptop.vault.put("3.md", "modified late");
        await laptop.sync();
      },
    );
    await phone.sync();
    expect(reached()).toBe(true);
    expect(phone.vault.text("late.md")).toBe("late");
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });

  test("what is written while the reading is interrupted is received too", async () => {
    await fill();
    await killAt(phone, {
      side: "remote",
      method: "listCommits",
      when: "before",
      skip: 2,
    });
    laptop.vault.put("late.md", "late");
    laptop.vault.delete("0.md");
    await laptop.sync();
    await phone.sync();
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });
});

describe("the integrity of the journal", () => {
  test("a commit that the log never gave is still received", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    laptop.vault.put("b.md", "two");
    await laptop.sync();
    await loseLog(server);
    expect((await phone.sync()).outcome).toEqual({ kind: "done" });
    expect(phone.vault.text("b.md")).toBe("two");
  });

  test("a server that goes back without losing a commit is accepted", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const goBack = server.backup();
    await forgeContent(server, "an orphan pack");
    await settle([laptop, phone]);
    goBack();
    laptop.vault.put("b.md", "two");
    expect((await laptop.sync()).outcome).toEqual({ kind: "done" });
    expect((await phone.sync()).outcome).toEqual({ kind: "done" });
    expect(phone.vault.text("b.md")).toBe("two");
  });

  /**
   * The ways in which a server loses or changes a commit.
   */
  const LOSSES: [string, (key: string) => void][] = [
    ["is lost", (key) => server.dropRecord("commit", key)],
    ["is deleted", (key) => server.deleteRecord("commit", key)],
    [
      "is replaced",
      (key) => server.alterRecord("commit", key, new Uint8Array(300)),
    ],
  ];

  for (const [title, lose] of LOSSES) {
    test(`a commit that ${title} on the server stops the synchronization, and nothing is deleted`, async () => {
      laptop.vault.put("a.md", "one");
      laptop.vault.put("b.md", "one");
      await settle([laptop, phone]);
      const [first] = await listCommitKeys(server);
      lose(first!.key);
      phone.vault.put("mine.md", "typed since");
      const before = phone.vault.snapshot();
      const rev = await revisionOf(server);
      for (let turn = 0; turn < 2; turn++) {
        expect((await phone.cycle()).outcome).toMatchObject({
          kind: "stopped",
          reason: "history-lost",
        });
        await phone.restart();
      }
      expect(phone.vault.snapshot()).toEqual(before);
      expect(await revisionOf(server)).toBe(rev);
    });
  }

  test("a server restored from an old backup stops the synchronization", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const goBack = server.backup();
    laptop.vault.put("b.md", "two");
    await settle([laptop, phone]);
    goBack();
    expect((await phone.cycle()).outcome).toMatchObject({
      kind: "stopped",
      reason: "history-lost",
    });
    expect(phone.paths()).toEqual(["a.md", "b.md"]);
  });

  /**
   * The ways in which a server loses a pack stored as a record.
   */
  const PACK_LOSSES: [string, (packId: string) => void][] = [
    ["is lost", (packId) => server.dropRecord("pack", packId)],
    ["is deleted", (packId) => server.deleteRecord("pack", packId)],
    [
      "is replaced",
      (packId) => server.alterRecord("pack", packId, new Uint8Array(200)),
    ],
  ];

  for (const [title, lose] of PACK_LOSSES) {
    test(`a pack that ${title} is sent again by a device that has the content`, async () => {
      laptop.vault.put("a.md", "still on the laptop");
      await settle([laptop, phone]);
      const [packId] = await listPacks(server);
      lose(packId!);
      await settle([laptop, phone]);

      const versions = await versionsOn(server);
      expect(versions).toHaveLength(2);
      expect(versions[1]).toMatchObject({
        parents: [versions[0]!.commit],
        path: "a.md",
        hash: versions[0]!.hash,
      });
      expect(versions[1]!.chunks![0]![0]).not.toBe(packId);
      const tablet = await newDevice();
      await tablet.sync();
      expect(tablet.vault.text("a.md")).toBe("still on the laptop");
      expect(await problemsOf(tablet)).toEqual({});
    });
  }

  test("a pack that never could be decrypted is a problem until it is sent again", async () => {
    laptop.vault.put("a.md", "on the laptop");
    await laptop.sync();
    const [packId] = await listPacks(server);
    server.alterRecord("pack", packId!, new Uint8Array(200));
    const { fields } = await forgeContent(server, "good");
    await forgeCommit(server, clock.time, [
      { file: newId(), parents: [], path: "good.md", ...fields },
    ]);
    expect((await phone.sync()).outcome).toEqual({ kind: "done" });
    expect(phone.paths()).toEqual(["good.md"]);
    expect(await problemsOf(phone)).toEqual({ "a.md": "content-missing" });
    await laptop.sync();
    clock.pass(3 * 60 * 60 * 1000);
    await phone.sync();
    expect(phone.vault.text("a.md")).toBe("on the laptop");
    expect(await problemsOf(phone)).toEqual({});
  });

  test("a content that nobody has anymore is listed, and deletes nothing", async () => {
    laptop.vault.put("a.md", "lost for ever");
    laptop.vault.put("b.png", new Random(1).bytes(100));
    await laptop.sync();
    const lost = (await versionsOn(server)).find(
      ({ path }) => path === "a.md",
    )!;
    server.dropRecord("pack", lost.chunks![0]![0]);
    const rev = await revisionOf(server);
    expect((await phone.sync()).outcome).toEqual({ kind: "done" });
    expect(phone.paths()).toEqual(["b.png"]);
    expect(await problemsOf(phone)).toEqual({ "a.md": "content-missing" });
    expect(await revisionOf(server)).toBe(rev);
  });

  test("a pack lost before its author received anything else is sent again", async () => {
    laptop.vault.put("a.md", "on the laptop");
    await laptop.sync();
    const [packId] = await listPacks(server);
    server.dropRecord("pack", packId!);
    await laptop.sync();
    await phone.sync();
    expect(phone.vault.text("a.md")).toBe("on the laptop");
    expect(await problemsOf(phone)).toEqual({});
  });

  test("a blob that the server lost is sent again by a device that has the content", async () => {
    laptop.vault.put("photo.png", new Random(8).bytes(700_000));
    await settle([laptop, phone]);
    const [cid] = (await server.connect().listBlobs()).items;
    server.dropBlob(cid!, false);
    phone.vault.put("b.md", "not in the log");
    await phone.sync();
    await loseLog(server);
    await settle([laptop, phone]);
    const tablet = await newDevice();
    await tablet.sync();
    expect(tablet.vault.snapshot()).toEqual(laptop.vault.snapshot());
    expect(await problemsOf(tablet)).toEqual({});
  });

  test("a revision that moves without any operation makes the device compare everything", async () => {
    laptop.vault.put("photo.png", new Random(8).bytes(700_000));
    await settle([laptop, phone]);
    const [cid] = (await server.connect().listBlobs()).items;
    // The account moved to another host, which has the records but not the
    // blob: the digest of the records cannot tell.
    server.dropBlob(cid!, false);
    await loseLog(server);
    await settle([laptop, phone]);
    const tablet = await newDevice();
    await tablet.sync();
    expect(tablet.vault.snapshot()).toEqual(laptop.vault.snapshot());
    expect(await problemsOf(tablet)).toEqual({});
  });

  test("two devices that send the same lost content again agree on one history", async () => {
    laptop.vault.put("a.md", "on both");
    await settle([laptop, phone]);
    const [packId] = await listPacks(server);
    server.dropRecord("pack", packId!);
    const reached = actAt(
      laptop,
      { side: "remote", method: "applyWrites", when: "before" },
      async () => {
        await phone.sync();
      },
    );
    await laptop.sync();
    expect(reached()).toBe(true);
    await settle([laptop, phone]);
    const rev = await revisionOf(server);
    await settle([laptop, phone]);
    expect(await revisionOf(server)).toBe(rev);
    expect(laptop.paths()).toEqual(["a.md"]);
    expect(phone.paths()).toEqual(["a.md"]);
  });

  test("a replaced keyring is announced", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const store = server.connect();
    const { record } = (await store.getKeyring())!;
    await store.replaceKeyring({ ...record, info: new Uint8Array(50) }, 1);
    expect((await phone.cycle()).keyringMoved).toBe(true);
    expect((await phone.cycle()).keyringMoved).toBe(false);
  });

  test("a keyring that changed or disappeared without a trace is announced", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const known = (await server.connect().getKeyring())!;
    await phone.store.write([
      { table: "meta", key: "keyring", value: { ...known, gen: 1 } },
    ]);
    await phone.restart();
    server.alterRecord("keyring", "self", new Uint8Array(50));
    expect((await phone.cycle()).keyringMoved).toBe(true);
    server.dropRecord("keyring", "self");
    expect((await phone.cycle()).keyringMoved).toBe(true);
  });
});
