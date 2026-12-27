import { beforeEach, describe, expect, test } from "vitest";
import { Clock, Device, settle } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import type { FakeVaultOptions } from "../helpers/fake-vault.js";
import {
  problemsOf,
  sharedPaths,
  versionsOn,
  whileClosed,
} from "../helpers/journal.js";
import { fileAt, textsOf } from "../helpers/scenes.js";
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
 * The device whose disk is in an unusual state.
 */
let phone: Device;

/**
 * Start two devices on an empty vault.
 *
 * @param vault The options of the disk of the second one.
 */
async function open(vault: FakeVaultOptions = {}): Promise<void> {
  clock = new Clock();
  server = new FakeServer({ now: clock.now });
  await seedKeyring(server);
  laptop = await Device.start(server, clock, { name: "Laptop", seed: 1 });
  phone = await Device.start(server, clock, { name: "Phone", seed: 2, vault });
}

beforeEach(() => open());

describe("the case of a name changed while Obsidian was closed", () => {
  test("a folder of a disk without case keeps its files, whatever they hold", async () => {
    await open({ ignoreCase: true });
    const notes = {
      "Folder/a.md": "template",
      "Folder/b.md": "template",
      "Folder/c.md": "unique",
      "Folder/d.md": "",
    };
    for (const [path, text] of Object.entries(notes)) {
      phone.vault.put(path, text);
    }
    await settle([phone, laptop]);
    const versions = await versionsOn(server);
    whileClosed(phone, (vault) => vault.rename("Folder", "folder"));
    await settle([phone, laptop]);
    expect(await problemsOf(phone)).toEqual({});
    expect(await versionsOn(server)).toEqual(versions);
    expect(textsOf(laptop)).toEqual(notes);

    phone.vault.put("folder/a.md", "edited");
    await settle([phone, laptop]);
    expect(textsOf(laptop)).toEqual({ ...notes, "Folder/a.md": "edited" });
  });

  test("a deletion is seen when another file took the name in capital letters", async () => {
    await open({ ignoreCase: true });
    laptop.vault.put("Dir/a.md", "small");
    laptop.vault.put("b.md", "stays");
    await settle([laptop, phone]);
    whileClosed(phone, (vault) => vault.delete("Dir/a.md"));
    laptop.vault.put("Dir/A.md", "capital");
    await laptop.sync();
    await settle([phone, laptop]);
    expect(await problemsOf(phone)).toEqual({});
    expect(textsOf(phone)).toEqual({ "Dir/A.md": "capital", "b.md": "stays" });
    expect(textsOf(laptop)).toEqual(textsOf(phone));
  });

  test("a note of a disk without case is renamed, with what was typed in it", async () => {
    await open({ ignoreCase: true });
    phone.vault.put("todo.md", "one");
    await settle([phone, laptop]);
    const file = fileAt(phone, "todo.md");
    whileClosed(phone, (vault) => {
      vault.rename("todo.md", "Todo.md");
      vault.put("Todo.md", "one two");
    });
    await settle([phone, laptop]);
    expect(textsOf(laptop)).toEqual({ "Todo.md": "one two" });
    expect(fileAt(phone, "Todo.md")).toBe(file);
    expect(fileAt(laptop, "Todo.md")).toBe(file);
    expect(await problemsOf(phone)).toEqual({});
  });

  test("a file that cannot be read there is found once it can", async () => {
    await open({ ignoreCase: true });
    phone.vault.put("todo.md", "one");
    await settle([phone, laptop]);
    whileClosed(phone, (vault) => {
      vault.rename("todo.md", "Todo.md");
      vault.put("Todo.md", "one two");
      vault.faults.set("Todo.md", "read");
    });
    await settle([phone, laptop]);
    expect(await problemsOf(phone)).toEqual({ "Todo.md": "read-failed" });
    expect(textsOf(laptop)).toEqual({ "todo.md": "one" });
    phone.vault.faults.clear();
    await settle([phone, laptop]);
    expect(textsOf(laptop)).toEqual({ "Todo.md": "one two" });
  });

  test("a folder of a disk that tells case apart is not renamed elsewhere", async () => {
    phone.vault.put("Folder/a.md", "note");
    await settle([phone, laptop]);
    whileClosed(phone, (vault) => vault.rename("Folder", "folder"));
    await settle([phone, laptop]);
    expect(phone.paths()).toEqual(["folder/a.md"]);
    expect(laptop.paths()).toEqual(["Folder/a.md"]);
    expect(await versionsOn(server)).toHaveLength(1);
  });
});

describe("a file that is not where it was", () => {
  test("a file kept by a cloud service is not renamed to another one with its content", async () => {
    phone.vault.put("a.pdf", "content");
    await settle([phone, laptop]);
    phone.vault.put("b.pdf", "content");
    phone.vault.evict("a.pdf");
    await settle([phone, laptop]);
    expect(textsOf(laptop)).toEqual({ "a.pdf": "content", "b.pdf": "content" });
    expect(await problemsOf(phone)).toEqual({ "a.pdf": "not-downloaded" });
    phone.vault.download("a.pdf");
    await settle([phone, laptop]);
    expect(textsOf(phone)).toEqual(textsOf(laptop));
  });

  test("a file that is too large is followed to the path of a remote one", async () => {
    const large = "x".repeat(200);
    phone.vault.put("large.bin", large);
    await settle([phone, laptop]);
    phone.settings.maxSize = 100;
    whileClosed(phone, (vault) => vault.rename("large.bin", "clip.bin"));
    laptop.vault.put("clip.bin", "small");
    await laptop.sync();
    await phone.sync();
    const rows = await phone.store.readAll("problems");
    expect([...rows.values()].map(({ code }) => code).sort()).toEqual([
      "case-clash",
      "too-large",
    ]);
    phone.settings.maxSize = 1000;
    await settle([phone, laptop]);
    expect(Object.values(textsOf(laptop)).sort()).toEqual(["small", large]);
    expect(textsOf(phone)).toEqual(textsOf(laptop));
    expect(await problemsOf(phone)).toEqual({});
  });

  test("the files to send are the same each time they are counted", async () => {
    for (const name of ["a", "b"]) {
      phone.vault.put(`${name}.md`, `note ${name}`);
    }
    await settle([phone, laptop]);
    whileClosed(phone, (vault) => vault.rename("a.md", "a2.md"));
    phone.vault.rename("b.md", "b2.md");
    await phone.restart();
    expect(await phone.engine.unsent()).toBe(2);
    expect(await phone.engine.unsent()).toBe(2);
    await settle([phone, laptop]);
    expect(laptop.paths()).toEqual(["a2.md", "b2.md"]);
    expect(await phone.engine.unsent()).toBe(0);
  });

  test("a note renamed to the path of a deletion that waits is never deleted", async () => {
    for (let i = 0; i < 30; i++) {
      phone.vault.put(`n${i}.md`, `note ${i}`);
    }
    await settle([phone, laptop]);
    const file = fileAt(phone, "n20.md");
    for (let i = 0; i < 20; i++) {
      phone.vault.delete(`n${i}.md`);
    }
    await phone.cycle();
    phone.vault.rename("n20.md", "n0.md");
    for (let turn = 0; turn < 4; turn++) {
      await phone.cycle();
    }
    expect(fileAt(phone, "n0.md")).toBe(file);
    await phone.engine.decide("delete");
    await phone.sync();
    const versions = (await versionsOn(server)).filter(
      (version) => version.file === file,
    );
    expect(
      versions.map(({ path, deleted }) => [path, deleted ?? false]),
    ).toEqual([
      ["n20.md", false],
      ["n0.md", false],
    ]);
    expect(textsOf(phone)["n0.md"]).toBe("note 20");
    expect(await sharedPaths(phone)).toEqual([]);
  });
});
