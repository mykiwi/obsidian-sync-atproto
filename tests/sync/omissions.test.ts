import { beforeEach, describe, expect, test } from "vitest";
import {
  loseLog,
  entryAt,
  listPacks,
  problemsOf,
  remoteOf,
} from "../helpers/journal.js";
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

describe("a commit that the server lists and does not give", () => {
  for (const many of [3, 60]) {
    for (const how of ["the log", "the full lists", "the first reading"]) {
      test(`is shown and asked again, among ${many} found by ${how}`, async () => {
        if (how !== "the first reading") {
          await settle([laptop, phone]);
        }
        for (let i = 0; i < many; i++) {
          laptop.vault.put(`n${i}.md`, `v${i}`);
          await laptop.cycle();
        }
        if (how === "the full lists") {
          await loseLog(server);
        }
        const listed = await server.connect().listKeys("commit");
        const hidden = listed.items.map(({ key }) => key).sort()[1]!;
        const remote = remoteOf(phone);
        const get = remote.getCommit.bind(remote);
        const list = remote.listCommits.bind(remote);
        let isHidden = true;
        let asked = 0;
        remote.getCommit = async (key) => {
          asked += key === hidden ? 1 : 0;
          return isHidden && key === hidden ? null : get(key);
        };
        remote.listCommits = async (cursor) => {
          const page = await list(cursor);
          return isHidden
            ? { ...page, items: page.items.filter(({ key }) => key !== hidden) }
            : page;
        };

        await phone.sync();
        expect(phone.paths()).toHaveLength(many - 1);
        expect(Object.values(await problemsOf(phone))).toEqual([
          "commit-unreadable",
        ]);
        const before = asked;
        await phone.sync();
        expect(asked).toBe(before + 1);

        isHidden = false;
        await phone.sync();
        expect(phone.paths()).toHaveLength(many);
        expect(await problemsOf(phone)).toEqual({});
      });
    }
  }
});

describe("a pack that is absent once", () => {
  test("is asked again after a while, and the file arrives", async () => {
    await settle([laptop, phone]);
    laptop.vault.put("n.md", "x");
    await laptop.sync();
    const remote = remoteOf(phone);
    const get = remote.getPack.bind(remote);
    let isAbsent = true;
    remote.getPack = async (key) => (isAbsent ? null : get(key));
    await phone.sync();
    expect(await problemsOf(phone)).toEqual({ "n.md": "content-missing" });
    isAbsent = false;
    clock.pass(60_000);
    await phone.sync();
    expect(phone.paths()).toEqual(["n.md"]);
    expect(await problemsOf(phone)).toEqual({});
  });

  test("is good again once the full lists show it", async () => {
    await settle([laptop, phone]);
    laptop.vault.put("n.md", "x");
    await laptop.sync();
    const remote = remoteOf(phone);
    const get = remote.getPack.bind(remote);
    let isAbsent = true;
    remote.getPack = async (key) => (isAbsent ? null : get(key));
    await phone.sync();
    isAbsent = false;
    await loseLog(server);
    await phone.sync();
    const packs = [...phone.engine.state.packs.values()];
    expect(packs.every(({ available }) => available)).toBe(true);
  });
});

describe("a content that the server lost", () => {
  for (const lost of ["old version", "whole file"]) {
    test(`cannot be restored, says it, and blocks nothing else (${lost})`, async () => {
      laptop.vault.put("a.md", "one");
      await laptop.sync();
      const [first] = await listPacks(server);
      const { base, file } = (await entryAt(laptop, "a.md"))!;
      laptop.vault.put("a.md", "two2");
      await laptop.sync();
      const packs = lost === "whole file" ? await listPacks(server) : [first!];
      for (const pack of packs) {
        server.dropRecord("pack", pack);
      }
      await phone.sync();
      await phone.engine.request({ kind: "restore", file, commit: base! });
      phone.vault.put(
        "big.bin",
        new Uint8Array(900_000).map((_, i) => i * 7),
      );
      const report = await phone.sync();
      expect(report).toMatchObject({ outcome: { kind: "done" }, again: false });
      expect(phone.engine.state.journal.filesAt("big.bin")).toHaveLength(1);
      expect(Object.values(await problemsOf(phone))).toEqual([
        "content-missing",
      ]);
      // The request waits only as long as the file itself.
      expect(phone.engine.state.requests.size).toBe(
        lost === "whole file" ? 1 : 0,
      );
      expect(phone.vault.text("a.md")).toBe(
        lost === "whole file" ? null : "two2",
      );
    });
  }
});

describe("a device that joins", () => {
  test("does not take the writes of another one for a loss", async () => {
    await laptop.sync();
    let written = 0;
    phone.hook = async (point, side) => {
      if (
        side === "remote" &&
        point.method === "listKeys" &&
        point.when === "after" &&
        written < 12
      ) {
        written += 1;
        laptop.vault.put(`n${written}.md`, `note ${written}`);
        await laptop.cycle();
      }
    };
    for (let i = 0; i < 4; i++) {
      const { outcome } = await phone.cycle();
      expect(outcome.kind).not.toBe("stopped");
    }
    phone.hook = undefined;
    await settle([laptop, phone]);
    expect(written).toBeGreaterThan(1);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });
});
