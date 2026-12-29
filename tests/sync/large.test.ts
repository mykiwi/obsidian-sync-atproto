import { beforeEach, describe, expect, test } from "vitest";
import { LARGEST_FILE } from "../../src/core/app/settings.js";
import { contentHash } from "../../src/core/format/commit.js";
import { PACK_TARGET } from "../../src/core/format/pack.js";
import { Clock, Device, settle } from "../helpers/device.js";
import {
  actAt,
  forgeCommit,
  killAt,
  newId,
  offline,
  PickyServer,
  problemsOf,
  storedValue,
  versionsOn,
} from "../helpers/journal.js";
import { Random } from "../helpers/random.js";
import { seedKeyring } from "../helpers/seed.js";

/**
 * The largest file that the devices hold as a whole.
 */
const WHOLE = 100_000;

/**
 * A content that takes four packs.
 */
const MOVIE = new Random(3).bytes(600_000);

/**
 * Another content of the same size.
 */
const OTHER = new Random(4).bytes(600_000);

/**
 * The time that every device shares.
 */
let clock: Clock;

/**
 * The server of the vault, whose blobs are small.
 */
let server: PickyServer;

/**
 * The device that sends.
 */
let laptop: Device;

/**
 * The device that receives.
 */
let phone: Device;

beforeEach(async () => {
  clock = new Clock();
  server = new PickyServer({ now: clock.now, blobLimit: 160_000 });
  await seedKeyring(server);
  laptop = await Device.start(server, clock, {
    name: "Laptop",
    seed: 1,
    wholeLimit: WHOLE,
  });
  phone = await Device.start(server, clock, {
    name: "Phone",
    seed: 2,
    wholeLimit: WHOLE,
  });
  laptop.vault.put("start.md", "hello");
  await settle([laptop, phone]);
});

/**
 * Check that both devices have a content, and that nothing is left behind.
 *
 * @param bytes The content of the movie.
 */
async function expectBoth(bytes: Uint8Array): Promise<void> {
  await settle([laptop, phone]);
  for (const device of [laptop, phone]) {
    // Comparing the bytes one by one would take most of the time of the test.
    expect(await contentHash(device.vault.bytes("movie.mkv")!)).toBe(
      await contentHash(bytes),
    );
    expect(device.paths()).toEqual(["movie.mkv", "start.md"]);
    expect(await device.vault.partials.list()).toEqual([]);
    expect(await storedValue(device, "receiving")).toBeUndefined();
    expect(await problemsOf(device)).toEqual({});
  }
}

/**
 * Count the downloads of blobs that the server saw.
 *
 * @returns The number of requests.
 */
function downloads(): number {
  return server.requests.filter((method) => method === "getBlob").length;
}

describe("sending a large file", () => {
  test("it leaves and arrives in pieces, never read as a whole", async () => {
    const whole: string[] = [];
    for (const { vault } of [laptop, phone]) {
      const read = vault.read.bind(vault);
      vault.read = (path) => {
        whole.push(path);
        return read(path);
      };
    }
    laptop.vault.put("movie.mkv", MOVIE);
    await expectBoth(MOVIE);
    expect(server.uploads).toBe(4);
    expect(downloads()).toBe(4);
    expect(whole).not.toContain("movie.mkv");
  });

  test("an upload that was cut goes on with the parts that are missing", async () => {
    laptop.vault.put("movie.mkv", MOVIE);
    for (let count = 1; count <= 3; count++) {
      const place = { side: "remote", method: "uploadBlob" } as const;
      expect(await killAt(laptop, { ...place, when: "before", skip: 1 })).toBe(
        true,
      );
      expect(server.uploads).toBe(count);
    }
    await expectBoth(MOVIE);
    expect(server.uploads).toBe(4);
  });

  test("a file that changes while it leaves is sent again from its new content", async () => {
    laptop.vault.put("movie.mkv", MOVIE);
    const place = { side: "remote", method: "uploadBlob" } as const;
    const reached = actAt(laptop, { ...place, when: "after", skip: 1 }, () => {
      laptop.vault.put("movie.mkv", OTHER);
    });
    await laptop.sync();
    expect(reached()).toBe(true);
    await expectBoth(OTHER);
    const versions = await versionsOn(server);
    expect(versions.filter(({ path }) => path === "movie.mkv")).toHaveLength(1);
  });

  test("a part that left with another content is not cited", async () => {
    const date = clock.now();
    laptop.vault.put("movie.mkv", MOVIE, date);
    const place = { side: "remote", method: "uploadBlob" } as const;
    let count = 0;
    laptop.hook = ({ method, when }, side) => {
      if (side !== place.side || method !== place.method || when !== "after") {
        return;
      }
      count += 1;
      // Neither the size nor the date tells it.
      if (count === 1) {
        laptop.vault.put("movie.mkv", OTHER, date);
      } else if (count === 2) {
        laptop.vault.put("movie.mkv", MOVIE, date);
      }
    };
    await expectBoth(MOVIE);
    expect(server.uploads).toBe(5);
  });

  test("a file that the disk stops giving is set aside", async () => {
    laptop.vault.put("movie.mkv", MOVIE);
    laptop.vault.put("note.md", "a note");
    actAt(
      laptop,
      { side: "remote", method: "uploadBlob", when: "after" },
      () => {
        laptop.vault.faults.set("movie.mkv", "read");
      },
    );
    await laptop.sync();
    expect(await problemsOf(laptop)).toEqual({ "movie.mkv": "read-failed" });
    await phone.sync();
    expect(phone.paths()).toEqual(["note.md", "start.md"]);
    laptop.vault.faults.clear();
    laptop.vault.delete("note.md");
    await expectBoth(MOVIE);
  });

  test("a file that changes each time only sends the parts that changed", async () => {
    const bytes = MOVIE.slice();
    laptop.vault.put("movie.mkv", bytes);
    let left = 3;
    laptop.hook = ({ method, when }, side) => {
      if (side === "remote" && method === "uploadBlob" && when === "after") {
        left -= 1;
        if (left >= 0) {
          bytes[bytes.length - 1]! += 1;
          laptop.vault.put("movie.mkv", bytes.slice());
        }
      }
    };
    await expectBoth(bytes);
    expect(left).toBeLessThan(0);
    expect(server.uploads).toBe(4);
  });

  test("a file that changes while it leaves next to another one is sent too", async () => {
    const desk = await Device.start(server, clock, {
      name: "Desk",
      seed: 9,
      wholeLimit: 700_000,
    });
    await desk.sync();
    // The first part of the book ends the pack where the photo ends.
    desk.vault.put("photo.jpg", MOVIE);
    desk.vault.put("the book.pdf", new Random(5).bytes(1_000_000));
    const edited = new Random(6).bytes(1_000_000);
    const place = { side: "remote", method: "uploadBlob" } as const;
    const reached = actAt(desk, { ...place, when: "after", skip: 6 }, () => {
      desk.vault.put("the book.pdf", edited);
    });
    await settle([desk, phone]);
    expect(reached()).toBe(true);
    expect(await contentHash(phone.vault.bytes("the book.pdf")!)).toBe(
      await contentHash(edited),
    );
    expect(phone.vault.snapshot()).toEqual(desk.vault.snapshot());
  });

  test("a file that cannot be read for a moment keeps the parts that left", async () => {
    laptop.vault.put("movie.mkv", MOVIE);
    laptop.hook = ({ method, when }) => {
      if (method === "uploadBlob" && when === "after") {
        clock.pass(61_000);
      }
    };
    await laptop.cycle();
    await laptop.cycle();
    laptop.vault.faults.set("movie.mkv", "read");
    expect((await laptop.cycle()).again).toBe(false);
    laptop.vault.faults.clear();
    laptop.hook = undefined;
    await expectBoth(MOVIE);
    expect(server.uploads).toBe(4);
  });

  test("a large file that waits is not read again at each cycle", async () => {
    laptop.vault.put("movie.mkv", MOVIE);
    await expectBoth(MOVIE);
    laptop.settings.maxSize = 500_000;
    laptop.vault.put("movie.mkv", OTHER);
    clock.pass(60_000);
    let count = 0;
    laptop.hook = ({ method, when }) => {
      count += method === "open" && when === "before" ? 1 : 0;
    };
    for (let i = 0; i < 4; i++) {
      await laptop.cycle();
      clock.pass(60_000);
    }
    expect(count).toBe(1);
    expect(await problemsOf(laptop)).toEqual({ "movie.mkv": "too-large" });
    laptop.settings.maxSize = 50_000_000;
    await expectBoth(OTHER);
  });

  test("a small file that became large since the scan is not read as a whole", async () => {
    let largest = 0;
    const { vault } = laptop;
    const read = vault.read.bind(vault);
    vault.read = async (path) => {
      const bytes = await read(path);
      if (path === "movie.mkv") {
        largest = Math.max(largest, bytes!.length);
        vault.put("movie.mkv", MOVIE);
      }
      return bytes;
    };
    vault.put("movie.mkv", MOVIE.subarray(0, 50_000));
    await expectBoth(MOVIE);
    expect(largest).toBe(50_000);
  });

  test("the notes do not wait for the end of a long upload", async () => {
    laptop.vault.put("movie.mkv", MOVIE);
    laptop.hook = ({ method, when }) => {
      if (method === "uploadBlob" && when === "after") {
        clock.pass(61_000);
        laptop.vault.put("note.md", "written meanwhile");
      }
    };
    expect((await laptop.cycle()).again).toBe(true);
    expect(server.uploads).toBe(1);
    expect((await laptop.cycle()).again).toBe(true);
    const paths = (await versionsOn(server)).map(({ path }) => path);
    expect(paths).toContain("note.md");
    expect(paths).not.toContain("movie.mkv");
    laptop.hook = undefined;
    await laptop.sync();
    laptop.vault.delete("note.md");
    await expectBoth(MOVIE);
    expect(server.uploads).toBe(4);
  });

  test("one commit has room for two versions of the largest file", async () => {
    const parts = Math.ceil(LARGEST_FILE / (PACK_TARGET - 50));
    server = new PickyServer({ now: clock.now, blobLimit: 650 });
    await seedKeyring(server);
    const options = { settings: { maxSize: LARGEST_FILE }, wholeLimit: WHOLE };
    laptop = await Device.start(server, clock, { name: "Laptop", ...options });
    phone = await Device.start(server, clock, { name: "Phone", ...options });
    for (const [at, device] of [laptop, phone].entries()) {
      device.vault.put("movie.mkv", new Random(at).bytes(parts * 600));
    }
    await settle([laptop, phone]);
    expect(server.uploads).toBe(2 * parts);
    for (const device of [laptop, phone]) {
      expect(await problemsOf(device)).toEqual({});
      expect(device.paths()).toHaveLength(2);
    }
    expect(laptop.vault.snapshot()).toEqual(phone.vault.snapshot());
  });
});

describe("receiving a large file", () => {
  beforeEach(async () => {
    laptop.vault.put("movie.mkv", MOVIE);
    await laptop.sync();
  });

  /**
   * Stop the phone after it wrote two parts of the movie.
   */
  async function cut(): Promise<void> {
    const place = { side: "vault", method: "partials.append" } as const;
    expect(await killAt(phone, { ...place, when: "before", skip: 2 })).toBe(
      true,
    );
    expect(await phone.vault.partials.list()).toHaveLength(1);
    expect(phone.paths()).toEqual(["start.md"]);
  }

  test("a download that was cut goes on where it stopped", async () => {
    await cut();
    const before = downloads();
    await expectBoth(MOVIE);
    expect(before).toBe(3);
    expect(downloads()).toBe(5);
  });

  test("a download that was cut in the middle of a part goes on too", async () => {
    const place = { side: "vault", method: "partials.append" } as const;
    expect(await killAt(phone, { ...place, when: "during", skip: 1 })).toBe(
      true,
    );
    await expectBoth(MOVIE);
    expect(downloads()).toBe(5);
  });

  test("a download that ends once the plugin stopped is not written", async () => {
    // The plugin that started again meanwhile works on the same file.
    const place = { side: "remote", method: "getBlob", when: "after" } as const;
    actAt(phone, { ...place, skip: 1 }, () => {
      phone.engine.interrupt();
    });
    await phone.cycle();
    const { partials } = phone.vault;
    const [name] = await partials.list();
    const file = (await partials.open(name!))!;
    expect(file.size).toBeLessThan(MOVIE.length / 3);
    await expectBoth(MOVIE);
  });

  test("what the disk damaged is downloaded again", async () => {
    await cut();
    const { partials } = phone.vault;
    const [name] = await partials.list();
    await partials.remove(name!);
    await partials.append(name!, OTHER.subarray(0, 250_000));
    await expectBoth(MOVIE);
  });

  test("a full disk sets the file aside, and the others arrive", async () => {
    laptop.vault.put("note.md", "a note");
    await laptop.sync();
    phone.vault.faults.set("partials", "write");
    await phone.sync();
    expect(await problemsOf(phone)).toEqual({ "movie.mkv": "write-failed" });
    expect(phone.paths()).toEqual(["note.md", "start.md"]);
    phone.vault.faults.clear();
    phone.vault.delete("note.md");
    // Each attempt may receive a lot for nothing, and waits for longer.
    clock.pass(10 * 60_000);
    await expectBoth(MOVIE);
  });

  test("a file that does not fit on the disk leaves the room to the notes", async () => {
    const { vault } = phone;
    const { partials } = vault;
    const full = "ENOSPC: no space left on device, write";
    const room = async (): Promise<number> => {
      let left = 500_000;
      for (const name of await partials.list()) {
        left -= (await partials.open(name))!.size;
      }
      return left;
    };
    const append = partials.append.bind(partials);
    partials.append = async (name, bytes) => {
      const left = await room();
      await append(name, bytes.subarray(0, left));
      if (bytes.length > left) {
        throw new Error(full);
      }
    };
    const write = vault.write.bind(vault);
    vault.write = async (path, bytes, expected, mtime) =>
      bytes.length > (await room())
        ? { done: false, reason: "failed", detail: full }
        : write(path, bytes, expected, mtime);
    await phone.sync();
    laptop.vault.put("note.md", "a note");
    await laptop.sync();
    const before = downloads();
    clock.pass(5 * 60_000);
    await phone.sync();
    expect(phone.paths()).toEqual(["note.md", "start.md"]);
    expect(await problemsOf(phone)).toEqual({ "movie.mkv": "write-failed" });
    // Each attempt receives a lot for nothing: they are far from each other.
    expect(downloads()).toBe(before);
  });

  test("a full disk is not written again at each cycle", async () => {
    await expectBoth(MOVIE);
    laptop.vault.put("movie.mkv", OTHER);
    await laptop.sync();
    phone.vault.faults.set("movie.mkv", "partial");
    let count = 0;
    phone.hook = ({ method, when }) => {
      count += method === "adopt" && when === "before" ? 1 : 0;
    };
    for (let i = 0; i < 6; i++) {
      await phone.cycle();
      clock.pass(60_000);
    }
    expect(count).toBe(1);
    expect(await problemsOf(phone)).toEqual({ "movie.mkv": "write-failed" });
    phone.vault.faults.clear();
    await phone.engine.retry();
    await expectBoth(OTHER);
  });

  test("closing the app while a file is checked is not a failed try", async () => {
    const place = { side: "vault", method: "adopt", when: "before" } as const;
    for (let i = 0; i < 4; i++) {
      expect(await killAt(phone, place)).toBe(true);
      expect(phone.paths()).toEqual(["start.md"]);
    }
    await expectBoth(MOVIE);
    expect(downloads()).toBe(4);
  });

  test("one failed read of what was received does not stop the others", async () => {
    await expectBoth(MOVIE);
    laptop.vault.put("movie.mkv", OTHER);
    laptop.vault.put("note.md", "a note");
    await laptop.sync();
    const place = { side: "vault", method: "adopt", when: "during" } as const;
    expect(await killAt(phone, { ...place, skip: 1 })).toBe(true);
    const { partials } = phone.vault;
    const open = partials.open.bind(partials);
    let isResumed = false;
    partials.open = (name) => {
      if (isResumed) {
        partials.open = open;
        return Promise.reject(new Error("EIO: i/o error, read"));
      }
      isResumed = true;
      return open(name);
    };
    await phone.cycle();
    expect(phone.paths()).toContain("note.md");
    expect(await problemsOf(phone)).toEqual({ "movie.mkv": "read-failed" });
    laptop.vault.delete("note.md");
    await expectBoth(OTHER);
  });

  for (const speed of ["fast", "slow"]) {
    test(`a content that is not the announced one is a problem on a ${speed} network`, async () => {
      await expectBoth(MOVIE);
      const { size, chunks } = (await versionsOn(server)).find(
        ({ path }) => path === "movie.mkv",
      )!;
      const wrong = { origin: "edit", hash: "ab".repeat(32) } as const;
      await forgeCommit(server, clock.now(), [
        { file: newId(), parents: [], path: "bad.mkv", size, chunks, ...wrong },
      ]);
      phone.hook = ({ method, when }) => {
        if (speed === "slow" && method === "getBlob" && when === "after") {
          clock.pass(61_000);
        }
      };
      let count = 0;
      do {
        // A real movie does not fit in the packs that stay in memory.
        phone.engine.forget();
        count += 1;
      } while ((await phone.cycle()).again && count < 20);
      expect(count).toBeLessThan(20);
      expect(await problemsOf(phone)).toEqual({ "bad.mkv": "content-altered" });
    });
  }

  test("a copy that was cut goes on where it stopped, even after a cycle", async () => {
    await expectBoth(MOVIE);
    laptop.vault.put("movie.mkv", "small now");
    await settle([laptop, phone]);
    const before = downloads();
    let count = 0;
    phone.hook = ({ method, when }) => {
      if (method === "getBlob" && when === "before" && ++count === 3) {
        throw offline();
      }
    };
    phone.engine.forget();
    const hash = await contentHash(MOVIE);
    const save = () => phone.engine.saveAs(hash, "copy.mkv", clock.now());
    await expect(save()).rejects.toThrow();
    await phone.cycle();
    phone.engine.forget();
    expect((await save())?.done).toBe(true);
    expect(downloads() - before).toBe(4);
    expect(await contentHash(phone.vault.bytes("copy.mkv")!)).toBe(hash);
    await phone.cycle();
    expect(await phone.vault.partials.list()).toEqual([]);
  });

  test("what was received of a file whose new name is impossible here is deleted", async () => {
    await cut();
    phone.vault.nameProblem = (path) =>
      path.includes(":") ? "A name cannot have “:”." : null;
    laptop.vault.rename("movie.mkv", "movie: the end.mkv");
    await settle([laptop, phone]);
    expect(await problemsOf(phone)).toEqual({
      "movie: the end.mkv": "name-impossible",
    });
    expect(await phone.vault.partials.list()).toEqual([]);
  });

  test("the copy that a crash left while a file was read is deleted", async () => {
    await expectBoth(MOVIE);
    await phone.vault.partials.append("copy-0011", MOVIE);
    await phone.restart();
    await phone.cycle();
    expect(await phone.vault.partials.list()).toEqual([]);
  });

  test("what was received of a version that is replaced is deleted", async () => {
    await cut();
    laptop.vault.put("movie.mkv", OTHER);
    await laptop.sync();
    await expectBoth(OTHER);
  });

  test("the notes do not wait for the end of a long download", async () => {
    laptop.vault.put("zoo.md", "sent after the movie");
    await laptop.sync();
    phone.hook = ({ method, when }) => {
      if (method === "getBlob" && when === "after") {
        clock.pass(61_000);
        phone.vault.put("note.md", "written meanwhile");
      }
    };
    expect((await phone.cycle()).again).toBe(true);
    expect(phone.paths()).toEqual(["note.md", "start.md", "zoo.md"]);
    expect(downloads()).toBe(1);
    expect((await phone.cycle()).again).toBe(true);
    const paths = (await versionsOn(server)).map(({ path }) => path);
    expect(paths).toContain("note.md");
    expect(phone.paths()).not.toContain("movie.mkv");
    phone.hook = undefined;
    await phone.sync();
    phone.vault.delete("note.md");
    phone.vault.delete("zoo.md");
    await expectBoth(MOVIE);
    expect(downloads()).toBe(4);
  });

  test("what was received of a file that is too large now is deleted", async () => {
    await cut();
    phone.settings.maxSize = 200_000;
    await phone.sync();
    expect(await phone.vault.partials.list()).toEqual([]);
    expect(await storedValue(phone, "receiving")).toBeUndefined();
    phone.settings.maxSize = 50_000_000;
    await expectBoth(MOVIE);
  });

  test("what an operation still has to write is not deleted", async () => {
    await expectBoth(MOVIE);
    laptop.vault.put("movie.mkv", OTHER);
    await laptop.sync();
    phone.vault.faults.set("movie.mkv", "partial");
    await phone.sync();
    const kept = await phone.vault.partials.list();
    expect(kept).toEqual([await contentHash(OTHER)]);
    laptop.vault.put("movie.mkv", "small now");
    await laptop.sync();
    await phone.cycle();
    expect(await phone.vault.partials.list()).toEqual(kept);
    phone.vault.faults.clear();
    // A large file that the disk refused waits before the next try.
    clock.pass(10 * 60_000);
    await settle([phone, laptop]);
    expect(phone.vault.bytes("movie.mkv")!.length).toBe("small now".length);
    expect(await phone.vault.partials.list()).toEqual([]);
  });

  test("what was received of a file that is deleted is deleted too", async () => {
    await cut();
    laptop.vault.delete("movie.mkv");
    await settle([laptop, phone]);
    expect(phone.paths()).toEqual(["start.md"]);
    expect(await phone.vault.partials.list()).toEqual([]);
    expect(await storedValue(phone, "receiving")).toBeUndefined();
  });

  test("a new version takes the place of the old one", async () => {
    await expectBoth(MOVIE);
    phone.vault.put("movie.mkv", OTHER);
    await phone.sync();
    await expectBoth(OTHER);
    laptop.vault.rename("movie.mkv", "film.mkv");
    await settle([laptop, phone]);
    expect(phone.paths()).toEqual(["film.mkv", "start.md"]);
    // The server has every part already.
    expect(server.uploads).toBe(8);
  });
});
