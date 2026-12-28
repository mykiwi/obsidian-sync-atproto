import { beforeEach, describe, expect, test } from "vitest";
import { Clock, Device, settle } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import type { FakeVaultOptions } from "../helpers/fake-vault.js";
import {
  actAt,
  entryAt,
  killAt,
  offline,
  problemsOf,
  sharedPaths,
  storedValue,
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
 * The device that sends new versions.
 */
let laptop: Device;

/**
 * The device whose user changes names at the worst moment.
 */
let phone: Device;

/**
 * A note whose last lines are missing when its writing is cut.
 */
const OLD = "# Title\n\nfirst\n\nsecond\n\nthird\n";

/**
 * The same note, with one more line at its end.
 */
const NEW = `${OLD}\nfrom the laptop\n`;

/**
 * The middle of a writing, where the file is still empty.
 */
const WRITING = { side: "vault", method: "write", when: "during" } as const;

/**
 * Start two devices on an empty vault.
 *
 * @param vault The options of the disk of the phone.
 */
async function open(vault: FakeVaultOptions = {}): Promise<void> {
  clock = new Clock();
  server = new FakeServer({ now: clock.now });
  await seedKeyring(server);
  laptop = await Device.start(server, clock, { name: "Laptop", seed: 1 });
  phone = await Device.start(server, clock, { name: "Phone", seed: 2, vault });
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
 * Exchange the names of two files of the phone, as its user does.
 *
 * @param one The first path.
 * @param other The second path.
 */
function swap(one: string, other: string): void {
  phone.vault.rename(one, "aside.md");
  phone.vault.rename(other, one);
  phone.vault.rename("aside.md", other);
}

/**
 * Check that both devices have the same files, and nothing to say.
 *
 * @param texts The expected contents, by path.
 */
async function expectBoth(texts: Record<string, string>): Promise<void> {
  expect(textsOf(phone)).toEqual(texts);
  expect(textsOf(laptop)).toEqual(texts);
  expect(await sharedPaths(phone)).toEqual([]);
  expect(await problemsOf(phone)).toEqual({});
  expect((await phone.store.readAll("intents")).size).toBe(0);
}

describe("a half-written note that the user renames", () => {
  for (const [how, act] of Object.entries({
    "while it is written": async (change: () => void): Promise<void> => {
      const reached = actAt(phone, WRITING, change);
      await phone.cycle();
      expect(reached()).toBe(true);
    },
    "after a stop": async (change: () => void): Promise<void> => {
      expect(await killAt(phone, WRITING)).toBe(true);
      change();
    },
  })) {
    test(`a known note renamed ${how} gets its whole content`, async () => {
      await begin({ "a.md": OLD, "k.md": "K" });
      const file = fileAt(phone, "a.md");
      laptop.vault.put("a.md", NEW);
      await laptop.sync();
      await act(() => phone.vault.rename("a.md", "dir/r.md"));
      await settle([phone, laptop]);
      await expectBoth({ "dir/r.md": NEW, "k.md": "K" });
      expect(fileAt(phone, "dir/r.md")).toBe(file);
      const sent = await versionsOn(server);
      expect(sent.filter(({ device }) => device === "Phone")).toHaveLength(1);
    });

    test(`a known note that exchanges its name ${how} gets its whole content`, async () => {
      await begin({ "a.md": OLD, "k.md": "K" });
      laptop.vault.put("a.md", NEW);
      await laptop.sync();
      await act(() => swap("a.md", "k.md"));
      await settle([phone, laptop]);
      await expectBoth({ "a.md": "K", "k.md": NEW });
    });

    test(`a new note renamed ${how} is not sent twice`, async () => {
      await begin({ "k.md": "K" });
      laptop.vault.put("a.md", NEW);
      await laptop.sync();
      await act(() => phone.vault.rename("a.md", "dir/r.md"));
      await settle([phone, laptop]);
      await expectBoth({ "dir/r.md": NEW, "k.md": "K" });
      const files = (await versionsOn(server)).map((version) => version.file);
      expect(new Set(files).size).toBe(2);
    });

    test(`the new case of the folder of a note, given ${how}, is sent`, async () => {
      await begin({ "Dir/a.md": OLD, "k.md": "K" });
      laptop.vault.put("Dir/a.md", NEW);
      await laptop.sync();
      await act(() => phone.vault.rename("Dir", "dir"));
      await settle([phone, laptop]);
      await expectBoth({ "dir/a.md": NEW, "k.md": "K" });
      expect((await entryAt(phone, "dir/a.md"))!.renamed).toBeUndefined();
    });

    test(`a note renamed and modified ${how} keeps what was typed`, async () => {
      await begin({ "a.md": OLD, "k.md": "K" });
      laptop.vault.put("a.md", NEW);
      await laptop.sync();
      await act(() => {
        phone.vault.rename("a.md", "r.md");
        phone.vault.put("r.md", "typed");
      });
      await settle([phone, laptop]);
      expect(textsOf(phone)).toEqual(textsOf(laptop));
      expect(phone.vault.text("r.md")).toContain("typed");
    });
  }

  test("a deleted note that the user renames keeps its own text, not the one of the note that takes its path", async () => {
    await begin({ "a.md": OLD, "k.md": "K" });
    laptop.vault.delete("a.md");
    await laptop.sync();
    laptop.vault.put("a.md", "another note");
    await laptop.sync();
    await killAt(phone, { side: "vault", method: "write", when: "before" });
    phone.vault.rename("a.md", "mine.md");
    await settle([phone, laptop]);
    await expectBoth({ "a.md": "another note", "k.md": "K", "mine.md": OLD });
  });
});

describe("a note that was sent without an answer, next to a half-written one", () => {
  /**
   * Send notes whose arrival is not known, then stop in the middle of a write.
   */
  async function sendAndStop(): Promise<void> {
    await begin({ "a.md": OLD, "Dir/k.md": "K" });
    laptop.vault.put("a.md", NEW);
    await laptop.sync();
    phone.vault.put("Dir/k.md", "K, then more");
    phone.vault.put("Dir/n.md", "N");
    let isCut = false;
    const death = new Error("The app was killed.");
    phone.hook = ({ method, when }) => {
      isCut ||= method === "applyWrites" && when === "after";
      if (isCut && ["applyWrites", "getCommit"].includes(method)) {
        throw offline();
      }
      if (method === WRITING.method && when === WRITING.when) {
        throw death;
      }
    };
    await expect(phone.cycle()).rejects.toBe(death);
    phone.hook = undefined;
    await phone.restart();
    expect(await storedValue(phone, "pending")).toBeDefined();
    expect((await phone.store.readAll("intents")).size).toBe(1);
  }

  test("it keeps the name that the user gives it before the next cycle", async () => {
    await sendAndStop();
    phone.vault.rename("Dir", "dir");
    await settle([phone, laptop]);
    await expectBoth({
      "a.md": NEW,
      "dir/k.md": "K, then more",
      "dir/n.md": "N",
    });
  });

  test("it is deleted when the user deletes it before the next cycle", async () => {
    await sendAndStop();
    phone.vault.delete("Dir/n.md");
    await settle([phone, laptop]);
    await expectBoth({ "a.md": NEW, "Dir/k.md": "K, then more" });
  });
});

describe("names that change between the scan and the writing", () => {
  test("a version reaches its own file, not another one with the same content", async () => {
    await begin({ "a.md": OLD, "b.md": OLD });
    const file = fileAt(phone, "a.md");
    laptop.vault.put("a.md", NEW);
    await laptop.sync();
    const reached = actAt(
      phone,
      { side: "remote", method: "getPack", when: "after" },
      () => swap("a.md", "b.md"),
    );
    await phone.cycle();
    expect(reached()).toBe(true);
    await settle([phone, laptop]);
    await expectBoth({ "a.md": OLD, "b.md": NEW });
    expect(fileAt(laptop, "b.md")).toBe(file);
  });

  for (const when of ["before", "after"] as const) {
    test(`the new case of a folder, given ${when} the files are listed, is sent`, async () => {
      await begin({ "Work/a.md": "a", "Work/b.md": "b", "x.md": "x" });
      const reached = actAt(
        phone,
        { side: "vault", method: "list", when },
        () => phone.vault.rename("Work", "work"),
      );
      await phone.cycle();
      expect(reached()).toBe(true);
      await settle([phone, laptop]);
      await expectBoth({ "work/a.md": "a", "work/b.md": "b", "x.md": "x" });
    });
  }
});

describe("a lost local state, on a disk without case", () => {
  /**
   * Give another case to the folder of the phone, which nobody hears of.
   *
   * @param change What else happens before the state is lost.
   */
  async function forgetWithOtherCase(change?: () => void): Promise<void> {
    await open({ ignoreCase: true });
    await begin({ "Notes/a.md": OLD, "Notes/b.md": "b", "k.md": "K" });
    whileClosed(phone, (vault) => vault.rename("Notes", "notes"));
    change?.();
    await phone.forget();
  }

  test("the files of a folder with another case are recognized", async () => {
    await forgetWithOtherCase();
    const versions = await versionsOn(server);
    await settle([phone, laptop]);
    expect(await versionsOn(server)).toEqual(versions);
    expect(await problemsOf(phone)).toEqual({});
    expect(phone.paths()).toEqual(["k.md", "notes/a.md", "notes/b.md"]);
    expect(laptop.paths()).toEqual(["Notes/a.md", "Notes/b.md", "k.md"]);
    phone.vault.put("notes/b.md", "b, then more");
    await settle([phone, laptop]);
    expect(laptop.vault.text("Notes/b.md")).toBe("b, then more");
  });

  test("a late note of such a folder is brought to its last version", async () => {
    await forgetWithOtherCase(() => laptop.vault.put("Notes/a.md", NEW));
    await laptop.sync();
    await settle([phone, laptop]);
    expect(textsOf(phone)).toEqual({
      "k.md": "K",
      "notes/a.md": NEW,
      "notes/b.md": "b",
    });
    expect(laptop.paths()).toHaveLength(3);
    expect(await problemsOf(phone)).toEqual({});
  });

  test("what was typed there stays next to the version of the server", async () => {
    await forgetWithOtherCase(() => phone.vault.put("notes/b.md", "typed"));
    await settle([phone, laptop]);
    expect(await problemsOf(phone)).toEqual({});
    expect(laptop.vault.text("Notes/b.md")).toBe("b");
    expect(phone.vault.text("notes/b.md")).toBe("b");
    expect(Object.values(textsOf(laptop)).sort()).toEqual(
      ["K", OLD, "b", "typed"].sort(),
    );
    expect(Object.values(textsOf(phone)).sort()).toEqual(
      Object.values(textsOf(laptop)).sort(),
    );
  });

  test("a file is never adopted by the folder of another case on a disk that tells them apart", async () => {
    await begin({ "Notes/a.md": OLD });
    whileClosed(phone, (vault) => vault.rename("Notes", "notes"));
    await phone.forget();
    await settle([phone, laptop]);
    await expectBoth({ "Notes/a.md": OLD, "notes/a.md": OLD });
  });
});
