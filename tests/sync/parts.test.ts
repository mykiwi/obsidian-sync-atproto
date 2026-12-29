import { beforeEach, describe, expect, test } from "vitest";
import { utf8 } from "../../src/core/crypto/bytes.js";
import { contentHash, MAX_BODY } from "../../src/core/format/commit.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import {
  Clock,
  Device,
  type DeviceOptions,
  settle,
} from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import {
  actAfter,
  actAt,
  detailsOf,
  killAfter,
  killAt,
  loseLog,
  offline,
  partsOn,
  problemsOf,
  remoteOf,
  versionsOn,
  whileClosed,
} from "../helpers/journal.js";
import { Random } from "../helpers/random.js";
import { seedKeyring } from "../helpers/seed.js";

/**
 * The largest content of a pack, in bytes.
 */
const PIECE = 110;

/**
 * The size of a part: four packs.
 */
const PART = 4 * PIECE;

/**
 * A content that takes four parts, then three packs.
 */
const MOVIE = new Random(3).bytes(4 * PART + 240);

/**
 * The number of packs of the movie.
 */
const PIECES = 4 * 4 + 3;

/**
 * Another content of the same size.
 */
const OTHER = new Random(4).bytes(MOVIE.length);

/**
 * The time that every device shares.
 */
let clock: Clock;

/**
 * The server of the vault, whose blobs are tiny.
 */
let server: FakeServer;

/**
 * The device that sends.
 */
let laptop: Device;

/**
 * The device that receives.
 */
let phone: Device;

/**
 * Start a device that reads almost every file in pieces.
 *
 * @param name The name of the device.
 * @param seed The number that makes it repeatable.
 * @param options What makes it different from the others.
 * @returns The device, with an empty vault.
 */
function start(
  name: string,
  seed: number,
  options: Partial<DeviceOptions> = {},
): Promise<Device> {
  return Device.start(server, clock, {
    name,
    seed,
    wholeLimit: 100,
    partSize: PART,
    ...options,
  });
}

/**
 * Start two devices that share a note, and that finished their first sync.
 *
 * @param blobLimit The largest blob, in bytes.
 * @param options What makes the devices different from the usual ones.
 */
async function open(
  blobLimit = PIECE + 50,
  options: Partial<DeviceOptions> = {},
): Promise<void> {
  clock = new Clock();
  server = new FakeServer({ now: clock.now, blobLimit });
  await seedKeyring(server);
  laptop = await start("Laptop", 1, options);
  phone = await start("Phone", 2, options);
  laptop.vault.put("start.md", "hello");
  await settle([laptop, phone]);
}

beforeEach(() => open());

/**
 * Get the hash of a file of a device.
 *
 * @param device The device to look at.
 * @param path The path on its disk.
 * @returns The SHA-256, which is faster to compare than the bytes.
 */
async function hashAt(device: Device, path: string): Promise<string | null> {
  const bytes = device.vault.bytes(path);
  return bytes ? contentHash(bytes) : null;
}

/**
 * Check that both devices have a content under one name, and that a device
 * that joins the vault can read every version.
 *
 * @param bytes The content of the movie.
 */
async function expectBoth(bytes: Uint8Array): Promise<void> {
  await settle([laptop, phone], 2);
  const hash = await contentHash(bytes);
  for (const device of [laptop, phone]) {
    expect(await hashAt(device, "movie.mkv")).toBe(hash);
    expect(await problemsOf(device)).toEqual({});
    expect(device.engine.state.ready.size).toBe(0);
  }
  const tablet = await start("Tablet", 7);
  await tablet.sync();
  expect(tablet.vault.snapshot()).toEqual(laptop.vault.snapshot());
  for (const version of await versionsOn(server)) {
    // Nothing is given when the bytes do not have the announced hash.
    expect(await tablet.engine.content(version.hash!)).not.toBeNull();
  }
}

/**
 * Check that the key of each commit is greater than the ones that the laptop
 * wrote before it. No other device may have written anything.
 */
function expectOrder(): void {
  const keys = [...laptop.engine.state.journal.commits.keys()];
  expect(keys).toEqual([...keys].sort());
}

/**
 * Get the versions of a path on the server.
 *
 * @param path The path to look for.
 * @returns The versions, the oldest first.
 */
async function versionsAt(
  path: string,
): Promise<Awaited<ReturnType<typeof versionsOn>>> {
  return (await versionsOn(server)).filter((version) => version.path === path);
}

describe("a file that one commit cannot describe", () => {
  test("leaves and arrives, in commits of a limited size", async () => {
    await open(650, { partSize: 32 * 600 });
    const bytes = new Random(9).bytes(2_600 * 600 + 1);
    laptop.vault.put("movie.mkv", bytes);
    await settle([laptop, phone], 1);
    // The fake server refuses a request over 1,000,000 bytes, as a real one.
    expect(await problemsOf(laptop)).toEqual({});
    expect(await hashAt(phone, "movie.mkv")).toBe(await contentHash(bytes));
    expect(server.uploads).toBe(2_601);
    const parts = await partsOn(server);
    expect(parts).toHaveLength(81);
    for (const { body, blobs } of parts) {
      expect(blobs).toBe(32);
      expect(utf8(JSON.stringify(body)).length).toBeLessThan(MAX_BODY / 50);
      expect(body.changes).toEqual([]);
    }
    const [version] = await versionsAt("movie.mkv");
    expect(version!.after).toBe(parts[80]!.key);
    expect(version!.chunks).toHaveLength(9);
  });

  test("is renamed, copied, restored and merged without any upload", async () => {
    laptop.vault.put("movie.mkv", MOVIE);
    await settle([laptop, phone]);
    expect(server.uploads).toBe(PIECES);
    const [first] = await versionsAt("movie.mkv");
    laptop.vault.rename("movie.mkv", "film.mkv");
    await settle([laptop, phone]);
    laptop.vault.put("copy.mkv", MOVIE);
    await settle([laptop, phone]);
    laptop.vault.put("film.mkv", "short");
    await settle([laptop, phone]);
    await laptop.engine.request({
      kind: "restore",
      file: first!.file,
      commit: first!.commit,
    });
    await settle([laptop, phone]);
    expect(await hashAt(phone, "film.mkv")).toBe(await contentHash(MOVIE));
    // Two devices replace it: the version that loses becomes a copy.
    laptop.vault.put("copy.mkv", "from the laptop");
    clock.pass(60_000);
    phone.vault.put("copy.mkv", "from the phone");
    phone.vault.rename("film.mkv", "copy 2.mkv");
    await settle([laptop, phone]);
    laptop.vault.put("both.mkv", MOVIE);
    await laptop.sync();
    expect(server.uploads).toBe(PIECES);
    expect(await partsOn(server)).toHaveLength(4);
    const same = (await versionsOn(server)).filter(
      ({ hash }) => hash === first!.hash,
    );
    expect(same.length).toBeGreaterThanOrEqual(5);
    for (const { after, chunks } of same) {
      expect({ after, chunks }).toEqual({
        after: first!.after,
        chunks: first!.chunks,
      });
    }
  });

  test("gives a conflict copy that names the same parts", async () => {
    laptop.vault.put("movie.mkv", "the start");
    await settle([laptop, phone]);
    laptop.vault.put("movie.mkv", MOVIE);
    clock.pass(60_000);
    phone.vault.put("movie.mkv", OTHER);
    await laptop.sync();
    await phone.sync();
    await settle([laptop, phone]);
    expect(laptop.vault.snapshot()).toEqual(phone.vault.snapshot());
    expect(laptop.paths()).toHaveLength(3);
    expect(server.uploads).toBe(2 * PIECES);
    expect(await partsOn(server)).toHaveLength(8);
    const [copy] = (await versionsOn(server)).filter(
      ({ origin }) => origin === "conflict-copy",
    );
    const source = (await versionsAt("movie.mkv")).find(
      ({ hash }) => hash === copy!.hash,
    );
    expect(copy!.after).toBeDefined();
    expect(copy!.after).toBe(source!.after);
    expect(copy!.chunks).toEqual(source!.chunks);
  });

  test("has a part only when it is larger than one", async () => {
    laptop.vault.put("one.mkv", MOVIE.subarray(0, PART));
    await laptop.sync();
    expect(await partsOn(server)).toEqual([]);
    const [one] = await versionsAt("one.mkv");
    expect(one).not.toHaveProperty("after");
    expect(one!.chunks).toHaveLength(4);
    laptop.vault.put("more.mkv", MOVIE.subarray(0, PART + 1));
    await laptop.sync();
    expect(await partsOn(server)).toHaveLength(1);
    expect((await versionsAt("more.mkv"))[0]!.chunks).toHaveLength(1);
    await phone.sync();
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });

  test("does not leave with the versions that are planned before it", async () => {
    laptop.vault.put("a.mkv", new Random(5).bytes(300));
    laptop.vault.put("b.mkv", MOVIE);
    laptop.vault.put("c.mkv", new Random(6).bytes(300));
    laptop.vault.rename("start.md", "begin.md");
    await settle([laptop, phone]);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    const keys = (await partsOn(server)).map(({ key }) => key);
    const [version] = await versionsAt("b.mkv");
    expect(version!.after).toBe(keys[3]);
    expectOrder();
  });
});

describe("a long upload that is cut", () => {
  test("goes on without sending anything twice, wherever the app is killed", async () => {
    let isOver = false;
    let count = 0;
    for (let rank = 0; !isOver; rank++, count++) {
      await open();
      laptop.vault.put("movie.mkv", MOVIE);
      isOver = !(await killAfter(laptop, rank));
      const before = server.uploads;
      await settle([laptop, phone], 1);
      expect(await hashAt(phone, "movie.mkv")).toBe(await contentHash(MOVIE));
      expect(await partsOn(server)).toHaveLength(4);
      // The app may die between an upload and the record of it.
      expect(server.uploads - PIECES).toBeLessThanOrEqual(before > 0 ? 1 : 0);
      expect(await problemsOf(laptop)).toEqual({});
    }
    expect(count).toBeGreaterThan(100);
  });

  test("goes on without sending anything twice, whichever request fails", async () => {
    let isOver = false;
    let count = 0;
    for (let rank = 0; !isOver; rank++, count++) {
      await open();
      laptop.vault.put("movie.mkv", MOVIE);
      const fail = (): never => {
        throw offline();
      };
      isOver = !(await actAfter(laptop, rank, fail, "remote"));
      await settle([laptop, phone], 1);
      expect(await hashAt(phone, "movie.mkv")).toBe(await contentHash(MOVIE));
      expect(await partsOn(server)).toHaveLength(4);
      expect(server.uploads - PIECES).toBeLessThanOrEqual(1);
      expect(await problemsOf(laptop)).toEqual({});
    }
    expect(count).toBeGreaterThan(40);
  });

  test("does not read again the parts that left, unless the plugin restarted", async () => {
    let reads = 0;
    laptop.vault.put("movie.mkv", MOVIE);
    laptop.hook = ({ method, when }) => {
      if (method === "applyWrites" && when === "after") {
        clock.pass(61_000);
      }
      if (method === "readPiece" && when === "before") {
        reads += 1;
      }
    };
    expect((await laptop.cycle()).again).toBe(true);
    expect(await partsOn(server)).toHaveLength(1);
    // The scan reads the file by itself, in pieces of its own.
    const scanned = reads - 2 * 4;
    expect((await laptop.cycle()).again).toBe(true);
    expect(await partsOn(server)).toHaveLength(2);
    expect(reads).toBe(scanned + 4 * 4);
    await laptop.restart();
    expect((await laptop.cycle()).again).toBe(true);
    // Two parts are found again, and count as something done.
    expect(await partsOn(server)).toHaveLength(3);
    expect(reads).toBeGreaterThanOrEqual(scanned + 4 * 4 + 2 * 4 + 2 * 4);
    laptop.hook = undefined;
    await expectBoth(MOVIE);
    expect(server.uploads).toBe(PIECES);
    expect(await partsOn(server)).toHaveLength(4);
  });

  test("lets the notes leave between two of its pieces", async () => {
    laptop.vault.put("movie.mkv", MOVIE);
    let count = 0;
    laptop.hook = ({ method, when }) => {
      if (method === "uploadBlob" && when === "after") {
        clock.pass(61_000);
        laptop.vault.put(`note ${count++}.md`, `${count}`);
      }
    };
    while ((await versionsAt("movie.mkv")).length === 0) {
      const before = server.uploads;
      expect((await laptop.cycle()).again).toBe(true);
      expect(server.uploads).toBeLessThanOrEqual(before + 1);
    }
    const paths = (await versionsOn(server)).map(({ path }) => path);
    // All the notes left before the end of the movie, except the last ones.
    expect(paths.indexOf("movie.mkv")).toBeGreaterThan(PIECES - 3);
    laptop.hook = undefined;
    await expectBoth(MOVIE);
    expect(server.uploads).toBe(PIECES);
    expect(await partsOn(server)).toHaveLength(4);
  });
});

describe("a large file that changes", () => {
  for (const isDated of [true, false]) {
    const title = isDated ? "with its date" : "without a new date";
    test(`never leaves with a content that it did not have, ${title}`, async () => {
      let isOver = false;
      // The places between two calls to the disk are looked at one by one.
      for (let rank = 0; !isOver; rank += 3) {
        await open();
        const date = clock.now();
        laptop.vault.put("movie.mkv", MOVIE, date);
        laptop.vault.put("photo.jpg", new Random(5).bytes(300));
        isOver = !(await actAfter(laptop, rank, () => {
          laptop.vault.put("movie.mkv", OTHER, isDated ? date + 1 : date);
        }));
        if (!isDated) {
          // Only the comparison of the contents, once a day, can find it.
          clock.pass(25 * 60 * 60 * 1000);
        }
        await expectBoth(isOver ? MOVIE : OTHER);
        expectOrder();
      }
    });
  }

  test("keeps the parts of its beginning when it grows", async () => {
    laptop.vault.put("movie.mkv", MOVIE);
    await settle([laptop, phone]);
    const parts = await partsOn(server);
    const grown = new Uint8Array(MOVIE.length + PART);
    grown.set(MOVIE);
    grown.set(OTHER.subarray(0, PART), MOVIE.length);
    laptop.vault.put("movie.mkv", grown);
    await expectBoth(grown);
    const after = await partsOn(server);
    expect(after.slice(0, 4)).toEqual(parts);
    expect(after).toHaveLength(5);
    expect(after[4]!.body.part!.after).toBe(parts[3]!.key);
    expect(server.uploads).toBe(PIECES + 4 + 3);
  });

  test("grows while it leaves, and keeps the parts that left", async () => {
    const grown = new Uint8Array(MOVIE.length + 50);
    grown.set(MOVIE);
    laptop.vault.put("movie.mkv", MOVIE);
    const place = { side: "remote", method: "uploadBlob" } as const;
    actAt(laptop, { ...place, when: "after", skip: 9 }, () => {
      laptop.vault.put("movie.mkv", grown);
    });
    await expectBoth(grown);
    expect(await partsOn(server)).toHaveLength(4);
    // 240 bytes and 50 more still take three packs.
    expect(server.uploads).toBe(PIECES);
  });
});

describe("a large file that two devices have", () => {
  for (const [title, skew] of [
    ["the same clock", 0],
    ["a clock that is late", 3_600_000],
    ["a clock that is ahead", -3_600_000],
  ] as const) {
    test(`is finished by the second one, with ${title}`, async () => {
      const desk = await start("Desk", 5, { skew });
      desk.vault.put("film.mkv", MOVIE);
      const place = { side: "remote", method: "applyWrites" } as const;
      // The desk stops after two parts.
      expect(await killAt(desk, { ...place, when: "before", skip: 3 })).toBe(
        true,
      );
      const count = (await partsOn(server)).length;
      expect(count).toBeGreaterThanOrEqual(2);
      const { uploads } = server;
      laptop.vault.put("movie.mkv", MOVIE);
      await laptop.sync();
      expect(await versionsAt("movie.mkv")).toHaveLength(1);
      expect(server.uploads).toBe(uploads + PIECES - 4 * count);
      expect(await partsOn(server)).toHaveLength(4);
      phone.vault.put("again.mkv", MOVIE);
      await settle([desk, laptop, phone]);
      expect(desk.vault.snapshot()).toEqual(phone.vault.snapshot());
      expect(phone.paths()).toEqual([
        "again.mkv",
        "film.mkv",
        "movie.mkv",
        "start.md",
      ]);
      // The part that the desk was about to send arrives after all, with the
      // pieces that were uploaded for it. Nothing needs it anymore.
      expect(await partsOn(server)).toHaveLength(5);
      expect(server.uploads).toBe(uploads + PIECES - 4 * count);
      for (const device of [desk, laptop, phone]) {
        expect(await problemsOf(device)).toEqual({});
      }
    });
  }

  test("is copied after its parts, even when their device was far ahead", async () => {
    const desk = await start("Desk", 5, { skew: 86_400_000 });
    desk.vault.put("film.mkv", MOVIE);
    await desk.sync();
    laptop.vault.put("movie.mkv", MOVIE);
    laptop.vault.put("note.md", "a note");
    await settle([laptop, phone]);
    expect(server.uploads).toBe(PIECES);
    const [version] = await versionsAt("movie.mkv");
    expect(version!.after! < version!.commit).toBe(true);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    expect(phone.paths()).toHaveLength(4);
  });
});

describe("a part that the server does not take", () => {
  test("sets the file aside, and the others leave", async () => {
    laptop.vault.put("movie.mkv", MOVIE);
    laptop.vault.put("photo.jpg", new Random(5).bytes(300));
    laptop.vault.put("note.md", "a note");
    const remote = remoteOf(laptop);
    const apply = remote.applyWrites.bind(remote);
    remote.applyWrites = async (writes) => {
      if (writes.some((w) => w.collection === "commit" && w.blobs.length > 3)) {
        throw new RemoteError("request", "InvalidRecord", { status: 400 });
      }
      return apply(writes);
    };
    await laptop.sync();
    expect(await problemsOf(laptop)).toEqual({ "movie.mkv": "server-refused" });
    expect(await detailsOf(laptop)).toEqual({
      "movie.mkv": "The server refuses this file.",
    });
    await phone.sync();
    expect(phone.paths()).toEqual(["note.md", "photo.jpg", "start.md"]);
    remote.applyWrites = apply;
    await laptop.engine.retry();
    await expectBoth(MOVIE);
  });

  test("is sent again when the server forgot its blobs", async () => {
    laptop.vault.put("movie.mkv", MOVIE);
    const remote = remoteOf(laptop);
    const apply = remote.applyWrites.bind(remote);
    let left = 2;
    remote.applyWrites = async (writes) => {
      left -= 1;
      if (left === 0) {
        throw new RemoteError("blob-missing", "BlobNotFound", { status: 400 });
      }
      return apply(writes);
    };
    await expectBoth(MOVIE);
    expect(await partsOn(server)).toHaveLength(4);
    // The four packs of the second part.
    expect(server.uploads).toBe(PIECES + 4);
  });

  test("is sent again by a device that has the content when its blob is lost", async () => {
    laptop.vault.put("movie.mkv", MOVIE);
    await settle([laptop, phone]);
    const [, second] = await partsOn(server);
    const [packId] = second!.body.part!.chunks[0]!;
    const { cid } = laptop.engine.state.journal.blobOf(packId)!;
    server.dropBlob(cid, false);
    await loseLog(server);
    await settle([laptop, phone]);
    const tablet = await start("Tablet", 7);
    await tablet.sync();
    expect(await hashAt(tablet, "movie.mkv")).toBe(await contentHash(MOVIE));
    // The first part is still good.
    expect(await partsOn(server)).toHaveLength(4 + 3);
  });
});

describe("the progress of a large file", () => {
  /**
   * Check what the laptop told of its sending, from its start to its end.
   *
   * @param size The size of everything that had to leave.
   */
  function expectSteady(size: number): void {
    const told = laptop.progress.flatMap(({ phase, bytes }) =>
      phase === "sending" && bytes ? [bytes] : [],
    );
    expect(told.length).toBeGreaterThan(5);
    for (const [at, { done, total }] of told.entries()) {
      expect(total).toBe(size);
      expect(done).toBeGreaterThanOrEqual(told[at - 1]?.done ?? 0);
    }
    expect(told[told.length - 1]!.done).toBe(size);
  }

  test("goes from nothing to its size, whatever cuts it", async () => {
    for (const pause of [0, 20_000, 61_000]) {
      await open();
      laptop.progress.length = 0;
      laptop.vault.put("movie.mkv", MOVIE);
      laptop.hook = ({ method, when }) => {
        if (method === "uploadBlob" && when === "after") {
          clock.pass(pause);
        }
      };
      await laptop.sync();
      expectSteady(MOVIE.length);
    }
  });

  test("counts the parts that the server has already", async () => {
    laptop.vault.put("movie.mkv", MOVIE);
    await laptop.sync();
    const grown = new Uint8Array(MOVIE.length + PART);
    grown.set(MOVIE);
    laptop.progress.length = 0;
    laptop.vault.put("movie.mkv", grown);
    await laptop.sync();
    expectSteady(grown.length);
  });

  test("counts the pieces that repeat", async () => {
    const { length } = MOVIE;
    laptop.progress.length = 0;
    whileClosed(laptop, (vault) => {
      vault.put("movie.mkv", new Uint8Array(length));
    });
    await laptop.sync();
    expectSteady(length);
    expect(server.uploads).toBeLessThan(PIECES);
    await expectBoth(new Uint8Array(length));
  });

  test("goes on after a lost answer", async () => {
    laptop.progress.length = 0;
    laptop.vault.put("movie.mkv", MOVIE);
    let left = 2;
    laptop.hook = ({ method, when }) => {
      if (method === "applyWrites" && when === "after") {
        left -= 1;
      }
      if (left <= 0 && ["applyWrites", "getCommit"].includes(method)) {
        throw offline();
      }
    };
    expect((await laptop.cycle()).outcome.kind).toBe("offline");
    expect(laptop.engine.state.get("pending")).toBeDefined();
    laptop.hook = undefined;
    await laptop.sync();
    expect(await partsOn(server)).toHaveLength(4);
    expectSteady(MOVIE.length);
  });
});
