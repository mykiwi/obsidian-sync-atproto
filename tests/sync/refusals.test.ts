import { beforeEach, describe, expect, test } from "vitest";
import { RemoteError } from "../../src/core/remote/errors.js";
import {
  detailsOf,
  entryAt,
  offline,
  problemsOf,
  remoteOf,
  waiting,
} from "../helpers/journal.js";
import { Random } from "../helpers/random.js";
import { Clock, Device, settle } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import { seedKeyring } from "../helpers/seed.js";

/**
 * The time of the devices and of the server.
 */
let clock: Clock;

/**
 * The server of the vault.
 */
let server: FakeServer;

/**
 * The device that often writes first.
 */
let laptop: Device;

/**
 * The device that often receives.
 */
let phone: Device;

/**
 * Start again with an empty vault and two devices.
 *
 * @param options What makes the server different.
 */
async function open(options: { blobLimit?: number } = {}): Promise<void> {
  clock = new Clock();
  server = new FakeServer({ now: clock.now, ...options });
  await seedKeyring(server);
  laptop = await Device.start(server, clock, { name: "Laptop", seed: 1 });
  phone = await Device.start(server, clock, { name: "Phone", seed: 2 });
}

beforeEach(() => open());

/**
 * Make the server refuse everything that a device writes.
 *
 * @param device The device to refuse.
 * @returns How many times it tried.
 */
function refuse(device: Device): () => number {
  let tries = 0;
  remoteOf(device).applyWrites = () => {
    tries += 1;
    return Promise.reject(
      new RemoteError("request", "InvalidRequest", { status: 400 }),
    );
  };
  return () => tries;
}

describe("a server that refuses the writes", () => {
  test("is not asked without end for a restoration", async () => {
    laptop.vault.put("a.md", "one");
    await laptop.sync();
    const { base, file } = (await entryAt(laptop, "a.md"))!;
    laptop.vault.put("a.md", "two2");
    await laptop.sync();
    await laptop.engine.request({ kind: "restore", file, commit: base! });
    const tries = refuse(laptop);
    const report = await laptop.cycle();
    expect(tries()).toBeLessThan(10);
    expect(report.again).toBe(false);
    expect(Object.values(await problemsOf(laptop))).toHaveLength(1);
  });

  test("is not asked without end when nothing passes", async () => {
    await laptop.sync();
    for (let i = 0; i < 120; i++) {
      laptop.vault.put(`n${i}.md`, `n${i}`);
    }
    const tries = refuse(laptop);
    const report = await laptop.cycle();
    expect(tries()).toBeLessThanOrEqual(40);
    expect(report.again).toBe(false);
  });
});

describe("a pause before a rename left", () => {
  test("does not let the deletion of another device take the note", async () => {
    laptop.vault.put("a.md", "content");
    laptop.vault.put("b.md", "other");
    await settle([laptop, phone]);
    phone.vault.delete("a.md");
    await phone.sync();
    laptop.vault.rename("a.md", "kept.md");
    server.failNext(waiting(clock.time + 3_600_000, "writes"), "applyWrites");
    await laptop.cycle();
    expect(laptop.paths()).toEqual(["b.md", "kept.md"]);
    clock.pass(3_600_000);
    await settle([laptop, phone]);
    expect(laptop.paths()).toEqual(["b.md", "kept.md"]);
    expect(phone.paths()).toEqual(["b.md", "kept.md"]);
  });
});

describe("one request that always fails", () => {
  test("lets the other files leave and arrive when it is an upload", async () => {
    await settle([laptop, phone]);
    for (let i = 0; i < 4; i++) {
      phone.vault.put(`b${i}.bin`, new Random(i + 5).bytes(700_000));
    }
    laptop.vault.put("n.md", "n");
    await laptop.sync();
    const remote = remoteOf(phone);
    const upload = remote.uploadBlob.bind(remote);
    const read = phone.vault.read.bind(phone.vault);
    let isRefused = false;
    phone.vault.read = async (path) => {
      isRefused ||= path === "b0.bin";
      return read(path);
    };
    remote.uploadBlob = async (data) => {
      if (isRefused) {
        isRefused = false;
        throw offline();
      }
      return upload(data);
    };
    expect((await phone.sync()).outcome.kind).toBe("offline");
    expect(phone.paths()).toContain("n.md");
    await laptop.sync();
    expect(laptop.paths()).toEqual(["b1.bin", "b2.bin", "b3.bin", "n.md"]);
    remote.uploadBlob = upload;
    await phone.sync();
    await laptop.sync();
    expect(laptop.paths()).toHaveLength(5);
  });

  test("lets the other files arrive when it is a download", async () => {
    for (const name of ["a", "b", "c"]) {
      laptop.vault.put(`${name}.md`, name);
      await laptop.sync();
    }
    const remote = remoteOf(phone);
    const get = remote.getPack.bind(remote);
    let bad = "";
    remote.getPack = async (key) => {
      bad ||= key;
      if (key === bad) {
        throw offline();
      }
      return get(key);
    };
    expect((await phone.sync()).outcome.kind).toBe("offline");
    expect(phone.paths()).toHaveLength(2);
    remote.getPack = get;
    await phone.sync();
    expect(phone.paths()).toEqual(["a.md", "b.md", "c.md"]);
  });
});

describe("a file that no batch can hold", () => {
  test("is a problem, and the others leave", async () => {
    await open({ blobLimit: 2048 });
    laptop.settings.maxSize = 1e9;
    laptop.vault.put("v.mp4", new Random(1).bytes(3_000_000));
    laptop.vault.put("w.bin", new Random(2).bytes(600_000));
    laptop.vault.put("n.md", "n");
    expect((await laptop.sync()).outcome.kind).toBe("done");
    expect(await problemsOf(laptop)).toEqual({
      "v.mp4": "too-large-for-server",
    });
    expect(await detailsOf(laptop)).toEqual({ "v.mp4": "3000000" });
    await phone.sync();
    expect(phone.paths()).toEqual(["n.md", "w.bin"]);
  });

  test("is too large for the server too when the version 0.1.0 found it", async () => {
    await open({ blobLimit: 2048 });
    laptop.vault.put("v.mp4", new Random(1).bytes(3_000_000));
    await laptop.sync();
    const rows = [...(await laptop.store.readAll("refusals"))];
    expect(rows).not.toEqual([]);
    await laptop.store.write(
      rows.map(([key, { detail }]) => ({
        table: "refusals",
        key,
        value: { code: "too-large", detail },
      })),
    );
    await laptop.restart();
    await laptop.sync();
    expect(await problemsOf(laptop)).toEqual({
      "v.mp4": "too-large-for-server",
    });
    expect(await detailsOf(laptop)).toEqual({ "v.mp4": "3000000" });
  });
});

describe("a cycle that the user stops", () => {
  test("ends cleanly wherever it is, and the next one finishes the work", async () => {
    let stops = 0;
    for (let step = 0, isOver = false; !isOver; step++) {
      await open();
      laptop.vault.put("a.md", "A\n\nb\n\nc\n");
      laptop.vault.put("s1.md", "1");
      laptop.vault.put("s2.md", "2");
      laptop.vault.put("del.md", "d");
      await settle([laptop, phone]);
      laptop.vault.put("a.md", "A laptop\n\nb\n\nc\n");
      laptop.vault.rename("s1.md", "t");
      laptop.vault.rename("s2.md", "s1.md");
      laptop.vault.rename("t", "s2.md");
      laptop.vault.delete("del.md");
      laptop.vault.put("big.bin", new Random(3).bytes(700_000));
      await laptop.sync();
      phone.vault.put("a.md", "A\n\nb\n\nc phone\n");
      phone.vault.put("large.bin", new Random(4).bytes(700_000));
      let place = 0;
      isOver = true;
      phone.hook = ({ when }) => {
        if (when === "before" && place++ === step) {
          isOver = false;
          phone.engine.interrupt();
        }
      };
      const report = await phone.cycle();
      phone.hook = undefined;
      if (!isOver) {
        stops += 1;
        expect(report.outcome).toEqual({ kind: "done" });
        expect(phone.engine.state.intents.size).toBe(0);
      }
      await settle([phone, laptop]);
      expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
      expect(phone.vault.text("a.md")).toBe("A laptop\n\nb\n\nc phone\n");
      expect(phone.paths()).toHaveLength(5);
    }
    expect(stops).toBeGreaterThan(20);
  });

  test("does not count as the first synchronization", async () => {
    laptop.vault.put("a.md", "x");
    await laptop.sync();
    phone.hook = ({ method }) => {
      if (method === "getPack") {
        phone.engine.interrupt();
      }
    };
    await phone.cycle();
    expect(phone.engine.state.get("firstDone")).toBeUndefined();
    phone.hook = undefined;
    await phone.sync();
    expect(phone.engine.state.get("firstDone")).toBe(true);
    expect(phone.paths()).toEqual(["a.md"]);
  });
});

describe("what the user checks after the reception", () => {
  test("can end the cycle before anything is sent or written", async () => {
    await settle([laptop, phone]);
    laptop.vault.put("n.md", "x");
    await laptop.sync();
    phone.vault.put("m.md", "m");
    const { writes } = server;
    clock.pass(5000);
    const report = await phone.engine.cycle({ onReceived: async () => false });
    expect(report).toMatchObject({ again: false, sent: 0, applied: 0 });
    expect(server.writes).toBe(writes);
    expect(phone.paths()).toEqual(["m.md"]);
    await phone.engine.cycle({ onReceived: async () => true });
    expect(phone.paths()).toEqual(["m.md", "n.md"]);
  });
});
