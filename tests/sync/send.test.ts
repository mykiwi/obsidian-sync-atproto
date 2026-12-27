import { beforeEach, describe, expect, test } from "vitest";
import { commitTime } from "../../src/core/format/commit.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import { Clock, Device, settle } from "../helpers/device.js";
import {
  actAt,
  entryAt,
  killAt,
  listCommitKeys,
  listPacks,
  offline,
  PickyServer,
  problemsOf,
  revisionOf,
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
 * The server of the vault, which refuses nothing unless a test asks for it.
 */
let server: PickyServer;

/**
 * The device that sends.
 */
let laptop: Device;

/**
 * The device that shows what arrived.
 */
let phone: Device;

/**
 * A note with room for modifications that do not touch each other.
 */
const BASE = "# Title\n\nfirst\n\nsecond\n\nthird\n";

beforeEach(async () => {
  clock = new Clock();
  server = new PickyServer({ now: clock.now });
  await seedKeyring(server);
  laptop = await Device.start(server, clock, { name: "Laptop", seed: 1 });
  phone = await Device.start(server, clock, { name: "Phone", seed: 2 });
});

/**
 * Agree on a first note, so that nothing is a first synchronization anymore.
 */
async function begin(): Promise<void> {
  laptop.vault.put("start.md", BASE);
  await settle([laptop, phone]);
}

/**
 * Get a text that does not compress much.
 *
 * @param seed The number that makes the text repeatable.
 * @param length The number of characters.
 * @returns The text.
 */
function noise(seed: number, length: number): string {
  return new Random(seed).hex(length);
}

/**
 * Get the versions of the notes that have a path.
 *
 * @param path The path to look for.
 * @returns The versions, oldest first.
 */
async function versionsAt(
  path: string,
): Promise<Awaited<ReturnType<typeof versionsOn>>> {
  return (await versionsOn(server)).filter((version) => version.path === path);
}

/**
 * Give a new device everything, and compare it with the laptop.
 */
async function expectReadable(): Promise<void> {
  const tablet = await Device.start(server, clock, { name: "Tablet", seed: 9 });
  await tablet.sync();
  expect(await problemsOf(tablet)).toEqual({});
  expect(tablet.vault.snapshot()).toEqual(laptop.vault.snapshot());
}

describe("batches", () => {
  test("the changes of one cycle leave in one atomic write", async () => {
    await begin();
    const { writes } = server;
    laptop.vault.put("a.md", "A");
    laptop.vault.put("b.md", "B");
    laptop.vault.put("photo.png", new Random(3).bytes(1000));
    laptop.vault.rename("start.md", "renamed.md");
    await laptop.sync();
    expect(server.writes).toBe(writes + 1);
  });

  test("contents that compress and contents that do not never share a pack", async () => {
    await begin();
    laptop.vault.put("a.md", "A");
    laptop.vault.put("b.md", "B");
    laptop.vault.put("photo.png", new Random(3).bytes(1000));
    await laptop.sync();
    const packOf = async (path: string): Promise<string> =>
      (await versionsAt(path))[0]!.chunks![0]![0];
    expect(await packOf("a.md")).toBe(await packOf("b.md"));
    expect(await packOf("photo.png")).not.toBe(await packOf("a.md"));
  });

  test("more notes than a request can hold leave in several requests that the server accepts", async () => {
    await begin();
    for (let i = 0; i < 12; i++) {
      laptop.vault.put(`${i}.md`, noise(i, 200_000));
    }
    const { writes, uploads } = server;
    const requests = server.requests.length;
    await laptop.sync();
    const sent = server.requests
      .slice(requests)
      .filter((method) => method === "applyWrites").length;
    expect(sent).toBeGreaterThan(1);
    expect(server.writes - writes).toBe(sent);
    expect(server.uploads).toBe(uploads);
    await expectReadable();
  });

  test("more than 500 changes leave in several commits", async () => {
    await begin();
    for (let i = 0; i < 1100; i++) {
      laptop.vault.put(`n/${i}.md`, `note ${i}`);
    }
    await laptop.sync();
    const sizes = new Map<string, number>();
    for (const { commit } of await versionsOn(server)) {
      sizes.set(commit, (sizes.get(commit) ?? 0) + 1);
    }
    expect(Math.max(...sizes.values())).toBeLessThanOrEqual(500);
    await phone.sync();
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });

  test("notes leave before the files that need a blob, in another batch", async () => {
    await begin();
    laptop.vault.put("a-movie.mp4", new Random(3).bytes(900_000));
    laptop.vault.put("z.md", "a note");
    expect((await laptop.cycle()).again).toBe(true);
    const [note] = await versionsAt("z.md");
    const [movie] = await versionsAt("a-movie.mp4");
    expect(movie!.commit > note!.commit).toBe(true);
    await expectReadable();
  });

  test("the reception passes between two large files", async () => {
    await begin();
    laptop.vault.put("one.mp4", new Random(3).bytes(17 * 1024 * 1024));
    laptop.vault.put("two.mp4", new Random(4).bytes(1024 * 1024));
    expect((await laptop.cycle()).again).toBe(true);
    phone.vault.put("start.md", "from the phone");
    await phone.cycle();
    expect((await laptop.cycle()).outcome).toEqual({ kind: "done" });
    expect(laptop.vault.text("start.md")).toBe("from the phone");
    await settle([laptop, phone], 1);
    await expectReadable();
  });

  test("a file larger than a pack is cut, one part by pack", async () => {
    await begin();
    laptop.vault.put("movie.mp4", new Random(3).bytes(5 * 1024 * 1024));
    await laptop.sync();
    const [version] = await versionsAt("movie.mp4");
    const packs = version!.chunks!.map(([packId]) => packId);
    expect(packs).toHaveLength(3);
    expect(new Set(packs).size).toBe(3);
    await expectReadable();
  });

  test("a content that the journal has is never sent again", async () => {
    await begin();
    laptop.vault.put("photo.png", new Random(3).bytes(700_000));
    await laptop.sync();
    const packs = await listPacks(server);
    const { uploads } = server;
    laptop.vault.put("copy.png", new Random(3).bytes(700_000));
    laptop.vault.put("start.md", BASE + "more");
    await laptop.sync();
    laptop.vault.put("start.md", BASE);
    laptop.vault.delete("photo.png");
    await laptop.sync();
    expect(server.uploads).toBe(uploads);
    expect(await listPacks(server)).toHaveLength(packs.length + 1);
    await expectReadable();
  });

  test("an empty file travels without any pack", async () => {
    await begin();
    const packs = await listPacks(server);
    laptop.vault.put("empty.md", "");
    await laptop.sync();
    expect(await listPacks(server)).toEqual(packs);
    expect((await versionsAt("empty.md"))[0]).toMatchObject({
      size: 0,
      chunks: [],
    });
    await expectReadable();
  });

  test("a merge and its conflict copies are in the same commit", async () => {
    await begin();
    laptop.vault.put("start.md", BASE.replace("second", "laptop"));
    phone.vault.put("start.md", BASE.replace("second", "phone"));
    await laptop.sync();
    const report = await phone.sync();
    const versions = await versionsOn(server);
    const merge = versions.find(({ origin }) => origin === "merge")!;
    const copy = versions.find(({ origin }) => origin === "conflict-copy")!;
    expect(copy.commit).toBe(merge.commit);
    expect(merge.conflicts).toEqual([
      { loser: expect.any(String) as string, copy: copy.file },
    ]);
    expect(report.outcome).toEqual({ kind: "done" });
  });

  test("a resolved conflict and the deletion of its copy are in the same commit", async () => {
    await begin();
    laptop.vault.put("start.md", BASE.replace("second", "laptop"));
    phone.vault.put("start.md", BASE.replace("second", "phone"));
    await settle([laptop, phone]);
    const copyPath = phone.paths().find((path) => path !== "start.md")!;
    const other = phone.vault.text(copyPath);
    const { file: copy } = (await entryAt(phone, copyPath))!;
    await phone.engine.request({ kind: "resolve", copy, action: "take-other" });
    await settle([phone, laptop]);
    const versions = await versionsOn(server);
    const gone = versions.find(({ deleted }) => deleted)!;
    expect(gone.file).toBe(copy);
    expect(
      versions.filter(({ commit }) => commit === gone.commit),
    ).toHaveLength(2);
    expect(laptop.paths()).toEqual(["start.md"]);
    expect(laptop.vault.text("start.md")).toBe(other);
  });

  test("the version of the disk comes before the merge that replaces it", async () => {
    await begin();
    laptop.vault.put("start.md", BASE.replace("first", "laptop"));
    phone.vault.put("start.md", BASE.replace("third", "phone"));
    await laptop.sync();
    await phone.sync();
    const versions = await versionsAt("start.md");
    const mine = versions.find(({ device }) => device === "Phone")!;
    const merge = versions.find(({ origin }) => origin === "merge")!;
    expect(mine.origin).toBe("edit");
    expect(mine.commit < merge.commit).toBe(true);
    expect(merge.parents).toContain(mine.commit);
  });
});

describe("the content of a version", () => {
  test("a file changed between the scan and the send is sent as it was read last", async () => {
    await begin();
    laptop.vault.put("a.md", "seen by the scan");
    const reached = actAt(
      laptop,
      { side: "vault", method: "read", when: "before", skip: 1 },
      () => laptop.vault.put("a.md", "typed during the cycle"),
    );
    await laptop.sync();
    expect(reached()).toBe(true);
    await expectReadable();
    const versions = await versionsAt("a.md");
    expect(versions).toHaveLength(1);
    expect(versions[0]!.size).toBe("typed during the cycle".length);
  });

  test("a merge waits when the file changed since the scan, and keeps everything", async () => {
    await begin();
    phone.vault.put("start.md", BASE.replace("third", "phone"));
    await phone.sync();
    laptop.vault.put("start.md", BASE.replace("first", "laptop"));
    let reads = 0;
    laptop.hook = ({ method, when }, side) => {
      if (side === "vault" && method === "read" && when === "before") {
        reads += 1;
        if (reads === 3) {
          laptop.vault.put("start.md", BASE.replace("first", "laptop again"));
        }
      }
    };
    await laptop.sync();
    expect(reads).toBeGreaterThanOrEqual(3);
    await settle([laptop, phone]);
    const merged = BASE.replace("first", "laptop again").replace(
      "third",
      "phone",
    );
    expect(laptop.vault.text("start.md")).toBe(merged);
    expect(phone.vault.text("start.md")).toBe(merged);
    expect(laptop.paths()).toEqual(["start.md"]);
  });

  test("what is typed while the batch travels becomes the next version", async () => {
    await begin();
    laptop.vault.put("start.md", BASE + "one\n");
    const reached = actAt(
      laptop,
      { side: "remote", method: "applyWrites", when: "after" },
      () => laptop.vault.put("start.md", BASE + "one\ntwo\n"),
    );
    await laptop.sync();
    await laptop.sync();
    expect(reached()).toBe(true);
    const [, first, second] = await versionsAt("start.md");
    expect(first!.size).toBe((BASE + "one\n").length);
    expect(second!.parents).toEqual([first!.commit]);
    await expectReadable();
  });
});

describe("two notes that exchange their names between the scan and the send", () => {
  test("never take the text of each other", async () => {
    await begin();
    laptop.vault.put("a.md", "text of a");
    laptop.vault.put("b.md", "text of b");
    await laptop.sync();
    laptop.vault.put("a.md", "text of a, more");
    laptop.vault.put("b.md", "text of b, more");
    let reads = 0;
    laptop.hook = ({ method, when }, side) => {
      reads +=
        side === "vault" && method === "read" && when === "before" ? 1 : 0;
      // The scan read both, and the first one is about to be sent.
      if (reads === 3) {
        laptop.hook = undefined;
        laptop.vault.rename("a.md", "t.md");
        laptop.vault.rename("b.md", "a.md");
        laptop.vault.rename("t.md", "b.md");
      }
    };
    await laptop.sync();
    await laptop.sync();
    expect(reads).toBe(3);
    expect(laptop.vault.text("a.md")).toBe("text of b, more");
    expect(laptop.vault.text("b.md")).toBe("text of a, more");
    const texts = new Map<string, Set<string>>();
    for (const { file, hash } of await versionsOn(server)) {
      const bytes = await laptop.engine.content(hash!);
      const start = new TextDecoder().decode(bytes!).slice(0, 9);
      texts.set(file, (texts.get(file) ?? new Set()).add(start));
    }
    expect([...texts.values()].every(({ size }) => size === 1)).toBe(true);
    await expectReadable();
  });
});

describe("a lost answer", () => {
  test("a batch that arrived without an answer is not sent twice", async () => {
    await begin();
    laptop.vault.put("a.md", "A");
    laptop.vault.put("start.md", BASE + "more\n");
    const { writes } = server;
    actAt(
      laptop,
      { side: "remote", method: "applyWrites", when: "after" },
      () => {
        throw offline();
      },
    );
    expect((await laptop.cycle()).outcome).toEqual({ kind: "done" });
    expect(await storedValue(laptop, "pending")).toBeUndefined();
    await settle([laptop, phone]);
    expect(server.writes).toBe(writes + 1);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });

  test("a batch whose fate is unknown is found again by the next cycle", async () => {
    await begin();
    laptop.vault.put("a.md", "A");
    const { writes } = server;
    laptop.hook = ({ method, when }, side) => {
      if (
        side === "remote" &&
        ((method === "applyWrites" && when === "after") ||
          (method === "getCommit" && when === "before"))
      ) {
        throw offline();
      }
    };
    expect((await laptop.cycle()).outcome.kind).toBe("offline");
    laptop.hook = undefined;
    await laptop.restart();
    laptop.vault.put("a.md", "A, then more");
    await laptop.sync();
    expect(server.writes).toBe(writes + 2);
    const versions = await versionsAt("a.md");
    expect(versions).toHaveLength(2);
    expect(versions[1]!.parents).toEqual([versions[0]!.commit]);
    await expectReadable();
  });

  test("a batch that did not arrive is sent again with exactly the same bytes", async () => {
    await begin();
    laptop.vault.put("a.md", "A");
    server.failNext(offline(), "applyWrites");
    expect((await laptop.cycle()).outcome.kind).toBe("offline");
    const pending = (await storedValue(laptop, "pending"))!;
    await laptop.restart();
    laptop.vault.put("a.md", "A, then more");
    await laptop.sync();
    for (const write of pending.writes) {
      const stored =
        write.collection === "pack"
          ? await server.connect().getPack(write.key)
          : (await server.connect().getCommit(write.key))?.body;
      expect(stored).toEqual(
        write.collection === "pack" ? write.data : write.body,
      );
    }
    expect(await versionsAt("a.md")).toHaveLength(2);
    await expectReadable();
  });

  test("a late arrival of the pending batch is recognized", async () => {
    await begin();
    laptop.vault.put("a.md", "A");
    server.failNext(offline(), "applyWrites");
    await laptop.cycle();
    const pending = (await storedValue(laptop, "pending"))!;
    // The first request was only slow: it lands after we looked for it.
    const reached = actAt(
      laptop,
      { side: "remote", method: "applyWrites", when: "before" },
      async () => {
        await server.connect().applyWrites(pending.writes);
      },
    );
    expect((await laptop.sync()).outcome).toEqual({ kind: "done" });
    expect(reached()).toBe(true);
    expect(await versionsAt("a.md")).toHaveLength(1);
    expect(await problemsOf(laptop)).toEqual({});
    await expectReadable();
  });

  test("a merge that arrived without an answer is written on the disk, and typing is kept", async () => {
    await begin();
    phone.vault.put("start.md", BASE.replace("third", "phone"));
    await phone.sync();
    laptop.vault.put("start.md", BASE.replace("first", "laptop"));
    await killAt(laptop, {
      side: "remote",
      method: "applyWrites",
      when: "after",
    });
    expect((await entryAt(laptop, "start.md"))!.base).toBe(
      (await versionsAt("start.md"))[0]!.commit,
    );
    laptop.vault.put("start.md", BASE.replace("first", "laptop and more"));
    await settle([laptop, phone]);
    const merged = BASE.replace("first", "laptop and more").replace(
      "third",
      "phone",
    );
    expect(laptop.vault.text("start.md")).toBe(merged);
    expect(phone.vault.text("start.md")).toBe(merged);
    expect(laptop.paths()).toEqual(["start.md"]);
  });

  for (const [method, when] of [
    ["applyWrites", "before"],
    ["applyWrites", "after"],
    ["uploadBlob", "before"],
    ["uploadBlob", "after"],
  ] as const) {
    test(`an app killed ${when} ${method} creates no duplicate and loses nothing`, async () => {
      await begin();
      laptop.vault.put("start.md", BASE + "more\n");
      laptop.vault.put("new.md", "new");
      laptop.vault.put("photo.png", new Random(3).bytes(700_000));
      expect(await killAt(laptop, { side: "remote", method, when })).toBe(true);
      await settle([laptop, phone]);
      expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
      expect(await versionsAt("start.md")).toHaveLength(2);
      expect(await versionsAt("new.md")).toHaveLength(1);
      expect(await versionsAt("photo.png")).toHaveLength(1);
      expect(laptop.paths()).toEqual(["new.md", "photo.png", "start.md"]);
    });
  }
});

describe("uploaded blobs", () => {
  test("the blobs of an interrupted send are used by the next one", async () => {
    await begin();
    laptop.vault.put("movie.mp4", new Random(3).bytes(7 * 1024 * 1024));
    await killAt(laptop, {
      side: "remote",
      method: "uploadBlob",
      when: "after",
      skip: 2,
    });
    // The third upload has no recorded answer: only two are known.
    const { uploads } = server;
    expect(uploads).toBe(3);
    await laptop.sync();
    expect(server.uploads).toBe(5);
    await expectReadable();
  });

  test("the blobs of a content that changed meanwhile are forgotten", async () => {
    await begin();
    laptop.vault.put("photo.png", new Random(3).bytes(700_000));
    await killAt(laptop, {
      side: "remote",
      method: "applyWrites",
      when: "before",
    });
    await laptop.store.write([
      { table: "meta", key: "pending", value: undefined },
    ]);
    await laptop.restart();
    expect((await laptop.store.readAll("ready")).size).toBe(1);
    laptop.vault.put("photo.png", new Random(4).bytes(700_000));
    await laptop.sync();
    await laptop.sync();
    await expectReadable();
    expect((await laptop.store.readAll("ready")).size).toBe(0);
  });

  test("a blob that the server forgot makes the whole batch start again", async () => {
    await begin();
    laptop.vault.put("photo.png", new Random(3).bytes(700_000));
    let dropped = "";
    const reached = actAt(
      laptop,
      { side: "remote", method: "applyWrites", when: "before" },
      async () => {
        const [ready] = (await laptop.store.readAll("ready")).values();
        dropped = ready!.packId;
        server.dropBlob(ready!.blob.cid);
      },
    );
    expect((await laptop.sync()).outcome).toEqual({ kind: "done" });
    expect(reached()).toBe(true);
    const versions = await versionsAt("photo.png");
    expect(versions).toHaveLength(1);
    expect(versions[0]!.chunks![0]![0]).not.toBe(dropped);
    expect((await laptop.store.readAll("ready")).size).toBe(0);
    await expectReadable();
  });

  test("a blob refused for its size makes smaller packs, and freezes nothing", async () => {
    await begin();
    laptop.vault.put("movie.mp4", new Random(3).bytes(3 * 1024 * 1024));
    server.failNext(
      new RemoteError("too-large", "PayloadTooLarge", { status: 413 }),
      "uploadBlob",
    );
    expect((await laptop.sync()).outcome).toEqual({ kind: "done" });
    expect(await storedValue(laptop, "packTarget")).toBe(1024 * 1024);
    expect((await versionsAt("movie.mp4"))[0]!.chunks).toHaveLength(4);
    expect(await problemsOf(laptop)).toEqual({});
    await expectReadable();
  });

  test("packs never go over the limit that the server announces", async () => {
    server = new PickyServer({ now: clock.now, blobLimit: 800_000 });
    await seedKeyring(server);
    laptop = await Device.start(server, clock, { name: "Laptop", seed: 1 });
    laptop.vault.put("movie.mp4", new Random(3).bytes(2_000_000));
    await laptop.sync();
    expect((await versionsAt("movie.mp4"))[0]!.chunks).toHaveLength(3);
    await expectReadable();
  });
});

describe("refusals", () => {
  for (const [title, error] of [
    ["413", new RemoteError("too-large", "PayloadTooLarge", { status: 413 })],
    ["unknown 400", new RemoteError("request", "Whatever", { status: 400 })],
  ] as const) {
    test(`a ${title} on a batch cuts it in two and freezes nothing`, async () => {
      await begin();
      for (let i = 0; i < 8; i++) {
        laptop.vault.put(`${i}.md`, `note ${i}`);
      }
      const { writes } = server;
      server.failNext(error, "applyWrites");
      expect((await laptop.sync()).outcome).toEqual({ kind: "done" });
      expect(server.writes).toBeGreaterThan(writes + 1);
      expect(await problemsOf(laptop)).toEqual({});
      expect((await laptop.store.readAll("refusals")).size).toBe(0);
      await expectReadable();
      expect(await versionsOn(server)).toHaveLength(9);
    });
  }

  test("a new file that the server refuses even alone is frozen, and the others pass", async () => {
    await begin();
    server.refuses = ({ path }) => path === "bad.md";
    for (let i = 0; i < 6; i++) {
      laptop.vault.put(`${i}.md`, `note ${i}`);
    }
    laptop.vault.put("bad.md", "refused");
    expect((await laptop.sync()).outcome).toEqual({ kind: "done" });
    expect(await problemsOf(laptop)).toEqual({ "bad.md": "server-refused" });
    await phone.sync();
    expect(phone.paths()).toEqual(
      laptop.paths().filter((path) => path !== "bad.md"),
    );
    expect(laptop.vault.text("bad.md")).toBe("refused");

    // The refusal is remembered: the server is not asked again.
    const { refused } = server;
    await laptop.restart();
    await laptop.sync();
    expect(server.refused).toBe(refused);
    expect(await problemsOf(laptop)).toEqual({ "bad.md": "server-refused" });
  });

  test("a refused file is tried again once its content changed", async () => {
    await begin();
    laptop.vault.put("bad.md", "one");
    laptop.vault.put("fine.md", "one");
    await settle([laptop, phone]);
    server.refuses = ({ size }) => size === "refused".length;
    laptop.vault.put("bad.md", "refused");
    laptop.vault.put("fine.md", "two");
    await laptop.sync();
    await phone.sync();
    expect(phone.vault.text("bad.md")).toBe("one");
    expect(phone.vault.text("fine.md")).toBe("two");
    expect(laptop.vault.text("bad.md")).toBe("refused");
    expect(await problemsOf(laptop)).toEqual({ "bad.md": "server-refused" });

    laptop.vault.put("bad.md", "accepted now");
    await settle([laptop, phone]);
    expect(phone.vault.text("bad.md")).toBe("accepted now");
    expect(await problemsOf(laptop)).toEqual({});
  });

  test("a refused file is tried again when the user asks for it", async () => {
    await begin();
    server.refuses = ({ path }) => path === "bad.md";
    laptop.vault.put("bad.md", "content");
    await laptop.sync();
    server.refuses = () => false;
    await laptop.sync();
    expect(await versionsAt("bad.md")).toEqual([]);
    await laptop.engine.retry("bad.md");
    await laptop.sync();
    await phone.sync();
    expect(phone.vault.text("bad.md")).toBe("content");
    expect(await problemsOf(laptop)).toEqual({});
  });
});

describe("a server that cannot answer", () => {
  test("a pause on blobs lets the notes leave and the disk be written", async () => {
    await begin();
    phone.vault.put("start.md", BASE.replace("third", "from the phone"));
    phone.vault.put("theirs.md", "from the phone");
    await phone.sync();
    laptop.vault.put("photo.png", new Random(3).bytes(900_000));
    laptop.vault.put("mine.md", "from the laptop");
    const until = clock.time + 60_000;
    laptop.hook = ({ method, when }, side) => {
      if (side === "remote" && method === "uploadBlob" && when === "before") {
        throw waiting(until, "blobs");
      }
    };
    expect((await laptop.cycle()).outcome).toEqual({
      kind: "waiting",
      until,
      budget: "blobs",
    });
    expect(laptop.vault.text("theirs.md")).toBe("from the phone");
    expect(laptop.vault.text("start.md")).toContain("from the phone");
    await phone.sync();
    expect(phone.vault.text("mine.md")).toBe("from the laptop");

    laptop.hook = undefined;
    await settle([laptop, phone]);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });

  test("a pause on blobs lets the notes of a first synchronization leave", async () => {
    for (let i = 0; i < 12; i++) {
      laptop.vault.put(`${i}.md`, noise(i, 250_000));
    }
    laptop.hook = ({ method, when }, side) => {
      if (side === "remote" && method === "uploadBlob" && when === "before") {
        throw waiting(clock.time + 60_000, "blobs");
      }
    };
    for (let turn = 0; turn < 10; turn++) {
      await laptop.cycle();
    }
    expect(await versionsOn(server)).toHaveLength(12);
  });

  test("a pause on writes keeps the batch and lets the disk be written", async () => {
    await begin();
    phone.vault.put("theirs.md", "from the phone");
    await phone.sync();
    laptop.vault.put("mine.md", "from the laptop");
    const until = clock.time + 60_000;
    server.failNext(waiting(until, "writes"), "applyWrites");
    expect((await laptop.cycle()).outcome).toEqual({
      kind: "waiting",
      until,
      budget: "writes",
    });
    expect(laptop.vault.text("theirs.md")).toBe("from the phone");
    await settle([laptop, phone]);
    expect(await versionsAt("mine.md")).toHaveLength(1);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });

  test("a pause on reads ends the cycle with its date", async () => {
    await begin();
    phone.vault.put("theirs.md", "from the phone");
    await phone.sync();
    const until = clock.time + 60_000;
    server.failNext(waiting(until, "other"), "listOps");
    expect((await laptop.cycle()).outcome).toEqual({
      kind: "waiting",
      until,
      budget: "other",
    });
    await laptop.sync();
    expect(laptop.vault.text("theirs.md")).toBe("from the phone");
  });

  /**
   * The failures that end a cycle, and what the user sees.
   */
  const ENDS: [string, RemoteError, object][] = [
    [
      "a network failure",
      offline(),
      { kind: "offline", detail: "NetworkError" },
    ],
    [
      "an expired session",
      new RemoteError("session", "InvalidToken", { status: 401 }),
      { kind: "session", detail: "InvalidToken" },
    ],
    [
      "a missing vault",
      new RemoteError("stopped", "RepoNotFound", { reason: "vault-missing" }),
      { kind: "stopped", reason: "vault-missing", detail: "RepoNotFound" },
    ],
    [
      "a suspended account",
      new RemoteError("stopped", "RepoSuspended", {
        reason: "account-unavailable",
      }),
      {
        kind: "stopped",
        reason: "account-unavailable",
        detail: "RepoSuspended",
      },
    ],
    [
      "a refused app",
      new RemoteError("stopped", "AppNotAuthorized", {
        reason: "app-refused",
      }),
      { kind: "stopped", reason: "app-refused", detail: "AppNotAuthorized" },
    ],
  ];

  for (const [title, error, outcome] of ENDS) {
    for (const method of ["getHead", "applyWrites"]) {
      test(`${title} at ${method} ends the cycle, and nothing is lost`, async () => {
        await begin();
        phone.vault.put("theirs.md", "from the phone");
        await phone.sync();
        laptop.vault.put("start.md", BASE + "more\n");
        server.failNext(error, method);
        expect((await laptop.cycle()).outcome).toEqual(outcome);
        expect(laptop.vault.text("start.md")).toBe(BASE + "more\n");
        expect(await problemsOf(laptop)).toEqual({});
        await laptop.restart();
        await settle([laptop, phone]);
        expect(await versionsAt("start.md")).toHaveLength(2);
        expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
      });
    }
  }

  test("a failure while a content is downloaded freezes nothing", async () => {
    await begin();
    laptop.vault.put("a.md", "A");
    await laptop.sync();
    server.failNext(offline(), "getPack");
    expect((await phone.cycle()).outcome.kind).toBe("offline");
    expect(await problemsOf(phone)).toEqual({});
    expect(phone.paths()).toEqual(["start.md"]);
    await phone.sync();
    expect(phone.vault.text("a.md")).toBe("A");
  });

  test("a failure while a merge is prepared sends the version of the disk first", async () => {
    await begin();
    phone.vault.put("start.md", BASE.replace("third", "phone"));
    await phone.sync();
    await laptop.restart();
    laptop.vault.put("start.md", BASE.replace("first", "laptop"));
    server.failNext(offline(), "getPack");
    await laptop.cycle();
    expect(laptop.vault.text("start.md")).toBe(BASE.replace("first", "laptop"));
    expect(
      (await versionsAt("start.md")).filter(
        ({ device }) => device === "Laptop",
      ),
    ).toHaveLength(2);
    await settle([laptop, phone]);
    expect(laptop.vault.text("start.md")).toBe(
      BASE.replace("first", "laptop").replace("third", "phone"),
    );
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });
});

describe("clocks", () => {
  const HOUR = 60 * 60 * 1000;
  for (const skew of [-72 * HOUR, -HOUR, HOUR, 72 * HOUR]) {
    test(`a device whose clock is ${skew / HOUR} hours off keeps the order of the versions`, async () => {
      const tablet = await Device.start(server, clock, {
        name: "Tablet",
        seed: 3,
        skew,
      });
      laptop.vault.put("a.md", BASE);
      laptop.vault.put("b.md", "stays");
      await settle([laptop, tablet]);
      for (let turn = 0; turn < 3; turn++) {
        tablet.vault.put("a.md", BASE + `tablet ${turn}\n`);
        await settle([tablet, laptop], 1);
        expect(laptop.vault.text("a.md")).toBe(BASE + `tablet ${turn}\n`);
        laptop.vault.put("a.md", BASE + `laptop ${turn}\n`);
        await settle([laptop, tablet], 1);
        expect(tablet.vault.text("a.md")).toBe(BASE + `laptop ${turn}\n`);
      }
      const last = laptop.vault.text("a.md")!;
      laptop.vault.put("a.md", last.replace("first", "laptop"));
      tablet.vault.put("a.md", last.replace("second", "tablet"));
      await settle([laptop, tablet]);
      expect(laptop.vault.text("a.md")).toBe(
        last.replace("first", "laptop").replace("second", "tablet"),
      );
      expect(laptop.vault.snapshot()).toEqual(tablet.vault.snapshot());
      for (const { commit, parents } of await versionsOn(server)) {
        expect(parents.every((parent) => parent < commit)).toBe(true);
      }
      tablet.vault.delete("a.md");
      await settle([tablet, laptop]);
      expect(laptop.paths()).toEqual(["b.md"]);
    });
  }

  test("a clock that goes back does not reuse a commit time", async () => {
    await begin();
    const [last] = (await listCommitKeys(server)).slice(-1);
    clock.time -= 10 * HOUR;
    laptop.vault.put("start.md", BASE + "after\n");
    await laptop.sync();
    const [next] = (await listCommitKeys(server)).slice(-1);
    expect(commitTime(next!.key)).toBeGreaterThan(commitTime(last!.key));
    await phone.sync();
    expect(phone.vault.text("start.md")).toBe(BASE + "after\n");
  });
});

describe("rest", () => {
  test("two cycles without any change write nothing, on the server or on the disks", async () => {
    await begin();
    laptop.vault.put("start.md", BASE.replace("second", "laptop"));
    phone.vault.put("start.md", BASE.replace("second", "phone"));
    laptop.vault.put("photo.png", new Random(3).bytes(700_000));
    laptop.vault.put("same.md", "same");
    phone.vault.put("same.md", "same");
    await settle([laptop, phone]);
    const rev = await revisionOf(server);
    const { uploads } = server;
    const files = [await laptop.vault.list(), await phone.vault.list()];
    const index = [
      await laptop.store.readAll("index"),
      await phone.store.readAll("index"),
    ];
    await settle([laptop, phone], 2);
    expect(await revisionOf(server)).toBe(rev);
    expect(server.uploads).toBe(uploads);
    expect([await laptop.vault.list(), await phone.vault.list()]).toEqual(
      files,
    );
    expect([
      await laptop.store.readAll("index"),
      await phone.store.readAll("index"),
    ]).toEqual(index);
  });
});

describe("a file that was looked at, then cannot be read when it leaves", () => {
  test("a note is a problem, and does not hold back the attachments", async () => {
    laptop.vault.put("note.md", "hello");
    laptop.vault.put("photo.jpg", noise(3, 900_000));
    clock.pass(60_000);
    await laptop.engine.preview();
    laptop.vault.faults.set("note.md", "read");
    const report = await laptop.sync();
    expect(report.outcome).toEqual({ kind: "done" });
    expect((await versionsOn(server)).map(({ path }) => path)).toEqual([
      "photo.jpg",
    ]);
    expect(await problemsOf(laptop)).toEqual({ "note.md": "read-failed" });

    laptop.vault.faults.clear();
    await settle([laptop, phone]);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    expect(await problemsOf(laptop)).toEqual({});
  });

  test("an attachment that waited for its turn is a problem", async () => {
    for (const i of [1, 2]) {
      laptop.vault.put(`p${i}.jpg`, new Random(i).bytes(10_000_000));
    }
    clock.pass(60_000);
    await laptop.cycle();
    const [sent] = await versionsOn(server);
    const left = ["p1.jpg", "p2.jpg"].find((path) => path !== sent!.path)!;
    laptop.vault.faults.set(left, "read");
    expect((await laptop.sync()).outcome).toEqual({ kind: "done" });
    expect(await problemsOf(laptop)).toEqual({ [left]: "read-failed" });
    expect(await versionsOn(server)).toHaveLength(1);
  });

  test("a note deleted before it leaves does not hold back the attachments", async () => {
    laptop.vault.put("note.md", "hello");
    laptop.vault.put("photo.jpg", noise(3, 900_000));
    clock.pass(60_000);
    // From here on, the first reading is the one of the note that leaves.
    await laptop.engine.preview();
    const reached = actAt(
      laptop,
      { side: "vault", method: "read", when: "before" },
      () => laptop.vault.delete("note.md"),
    );
    await laptop.cycle();
    expect(reached()).toBe(true);
    expect((await versionsOn(server)).map(({ path }) => path)).toEqual([
      "photo.jpg",
    ]);
    await laptop.sync();
    expect(await problemsOf(laptop)).toEqual({});
  });
});
