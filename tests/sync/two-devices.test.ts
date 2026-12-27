import { beforeEach, describe, expect, test } from "vitest";
import { Clock, Device, settle } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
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

beforeEach(async () => {
  clock = new Clock();
  server = new FakeServer({ now: clock.now });
  await seedKeyring(server);
  laptop = await Device.start(server, clock, { name: "Laptop", seed: 1 });
  phone = await Device.start(server, clock, { name: "Phone", seed: 2 });
});

/**
 * A note with room for modifications that do not touch each other.
 */
const BASE = "# Title\n\nfirst\n\nsecond\n\nthird\n";

describe("two devices", () => {
  test("a note created on one device arrives byte for byte on the other", async () => {
    laptop.vault.put("Notes/été.md", "\uFEFFbonjour\r\n");
    expect((await laptop.sync()).outcome).toEqual({ kind: "done" });
    expect((await phone.sync()).outcome).toEqual({ kind: "done" });
    expect(phone.vault.bytes("Notes/été.md")).toEqual(
      laptop.vault.bytes("Notes/été.md"),
    );
  });

  test("a modification, a rename and a deletion travel", async () => {
    laptop.vault.put("a.md", BASE);
    laptop.vault.put("b.md", "to rename");
    laptop.vault.put("c.md", "to delete");
    await settle([laptop, phone]);
    const file = [...phone.engine.state.index.values()].find(
      (entry) => entry.path === "b.md",
    )!.file;
    laptop.vault.put("a.md", BASE + "more\n");
    laptop.vault.rename("b.md", "dir/b2.md");
    laptop.vault.delete("c.md");
    await settle([laptop, phone]);
    expect(phone.paths()).toEqual(["a.md", "dir/b2.md"]);
    expect(phone.vault.text("a.md")).toBe(BASE + "more\n");
    expect(phone.engine.state.index.get(file)?.path).toBe("dir/b2.md");
  });

  test("modifications of different places are merged on both devices", async () => {
    laptop.vault.put("a.md", BASE);
    await settle([laptop, phone]);
    laptop.vault.put("a.md", BASE.replace("first", "first laptop"));
    phone.vault.put("a.md", BASE.replace("third", "third phone"));
    await settle([laptop, phone]);
    const merged = BASE.replace("first", "first laptop").replace(
      "third",
      "third phone",
    );
    expect(laptop.vault.text("a.md")).toBe(merged);
    expect(phone.vault.text("a.md")).toBe(merged);
    expect(laptop.paths()).toEqual(["a.md"]);
  });

  test("a real conflict keeps both versions, the same way everywhere", async () => {
    laptop.vault.put("a.md", BASE);
    await settle([laptop, phone]);
    laptop.vault.put("a.md", BASE.replace("second", "from laptop"));
    phone.vault.put("a.md", BASE.replace("second", "from phone"));
    await settle([laptop, phone]);
    expect(laptop.vault.snapshot()).toEqual(phone.vault.snapshot());
    expect(laptop.paths()).toHaveLength(2);
    const texts = laptop.paths().map((path) => laptop.vault.text(path));
    expect(texts.some((text) => text?.includes("from laptop"))).toBe(true);
    expect(texts.some((text) => text?.includes("from phone"))).toBe(true);
  });

  test("two different notes with the same name both stay", async () => {
    laptop.vault.put("daily.md", "laptop");
    phone.vault.put("daily.md", "phone");
    await settle([laptop, phone]);
    expect(laptop.vault.snapshot()).toEqual(phone.vault.snapshot());
    const texts = laptop.paths().map((path) => laptop.vault.text(path));
    expect(texts.sort()).toEqual(["laptop", "phone"]);
  });

  test("the same note created twice stays one file", async () => {
    laptop.vault.put("daily.md", "same");
    phone.vault.put("daily.md", "same");
    await settle([laptop, phone]);
    expect(laptop.paths()).toEqual(["daily.md"]);
    expect(phone.paths()).toEqual(["daily.md"]);
  });

  test("two files that exchange their names arrive exchanged", async () => {
    laptop.vault.put("a.md", "A");
    laptop.vault.put("b.md", "B");
    await settle([laptop, phone]);
    laptop.vault.rename("a.md", "t.md");
    laptop.vault.rename("b.md", "a.md");
    laptop.vault.rename("t.md", "b.md");
    await settle([laptop, phone]);
    expect(phone.vault.text("a.md")).toBe("B");
    expect(phone.vault.text("b.md")).toBe("A");
  });

  test("a large binary file arrives whole", async () => {
    laptop.vault.put("video.mp4", new Random(5).bytes(12 * 1024 * 1024));
    await settle([laptop, phone]);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });

  test("600 notes arrive, in commits that every device can read", async () => {
    for (let i = 0; i < 600; i++) {
      laptop.vault.put(`n/${i}.md`, `note ${i}`);
    }
    await settle([laptop, phone], 1);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });

  test("a restart and a quiet cycle write nothing", async () => {
    laptop.vault.put("a.md", BASE);
    await settle([laptop, phone]);
    const rev = (await server.connect().getHead())!.rev;
    await laptop.restart();
    await phone.restart();
    await settle([laptop, phone]);
    expect((await server.connect().getHead())!.rev).toBe(rev);
  });

  test("a device that lost its local state creates no duplicate", async () => {
    for (let i = 0; i < 20; i++) {
      laptop.vault.put(`${i}.md`, `note ${i}`);
    }
    await settle([laptop, phone]);
    const rev = (await server.connect().getHead())!.rev;
    await phone.forget();
    await settle([phone, laptop]);
    expect(phone.paths()).toEqual(laptop.paths());
    expect(phone.paths()).toHaveLength(20);
    expect((await server.connect().getHead())!.rev).toBe(rev);
  });

  test("deleting after a double merge does not bring the note back", async () => {
    laptop.vault.put("a.md", BASE);
    laptop.vault.put("other.md", "stays");
    await settle([laptop, phone]);
    laptop.vault.put("a.md", BASE.replace("first", "one"));
    phone.vault.put("a.md", BASE.replace("third", "three"));
    await laptop.cycle();
    await phone.cycle();
    await laptop.cycle();
    await settle([laptop, phone]);
    phone.vault.delete("a.md");
    await settle([phone, laptop]);
    expect(phone.paths()).toEqual(["other.md"]);
    expect(laptop.paths()).toEqual(["other.md"]);
  });
});
