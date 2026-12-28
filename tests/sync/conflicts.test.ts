import { beforeEach, describe, expect, test } from "vitest";
import { text } from "../../src/core/crypto/bytes.js";
import { hiddenId } from "../../src/core/crypto/envelope.js";
import { openVaultKeys } from "../../src/core/crypto/keys.js";
import { conflictPath } from "../../src/core/format/paths.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import type { NewRequest } from "../../src/core/sync/engine.js";
import { Clock, Device, settle } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import {
  changesOf,
  countRecords,
  fileAt,
  lastChange,
  race,
  textsOf,
} from "../helpers/scenes.js";
import { seedKeyring } from "../helpers/seed.js";
import { hashOf } from "../helpers/story.js";

/**
 * The time that every device shares.
 */
let clock: Clock;

/**
 * The server of the vault.
 */
let server: FakeServer;

/**
 * The device whose version loses the conflicts.
 */
let laptop: Device;

/**
 * The device whose version wins the conflicts.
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
const NOTE = "# Title\n\nfirst\n\nsecond\n\nthird\n";

/**
 * Give both devices a file, then two versions that ignore each other.
 *
 * Both versions are on the server, and nobody merged them yet.
 *
 * @param path The path of the file.
 * @param contents The common content, then the ones of the two devices.
 */
async function diverge(
  path: string,
  contents: [base: string, onLaptop: string, onPhone: string],
): Promise<void> {
  const [base, onLaptop, onPhone] = contents;
  laptop.vault.put(path, base);
  await settle([laptop, phone]);
  laptop.vault.put(path, onLaptop);
  phone.vault.put(path, onPhone);
  await race(laptop, phone);
}

/**
 * Get the only copy that a device has.
 *
 * @param device The device to look at.
 * @returns The path of the conflict copy.
 */
function copyOn(device: Device): string {
  const copies = device.paths().filter((path) => path.includes("(conflict "));
  expect(copies).toHaveLength(1);
  return copies[0]!;
}

/**
 * Leave both devices with an image in conflict, and its copy.
 *
 * @returns The path and the identifier of the copy.
 */
async function conflict(): Promise<{ path: string; copy: string }> {
  await diverge("photo.png", ["base", "from laptop", "from phone"]);
  await settle([laptop, phone]);
  const path = copyOn(phone);
  return { path, copy: fileAt(phone, path) };
}

/**
 * Get the requests that a restart would find.
 *
 * @param device The device to look at.
 * @returns The number of recorded requests.
 */
async function storedRequests(device: Device): Promise<number> {
  return (await device.store.readAll("requests")).size;
}

describe("a conflict copy", () => {
  test("has the date and the device of the version that lost", async () => {
    await diverge("dir/photo.png", ["base", "from laptop", "from phone"]);
    clock.pass(3 * 24 * 3600 * 1000);
    await settle([phone, laptop]);
    const path = copyOn(phone);
    expect(path).toMatch(
      /^dir\/photo \(conflict 2026-01-15 0930 Laptop [0-9a-f]{4}\)\.png$/,
    );
    expect(path).toContain(` ${fileAt(phone, path).slice(0, 4)}).png`);
    expect(phone.vault.text(path)).toBe("from laptop");
    expect(phone.vault.text("dir/photo.png")).toBe("from phone");
  });

  test("of a copy replaces the suffix instead of repeating it", async () => {
    const { path } = await conflict();
    laptop.vault.put(path, "again laptop");
    phone.vault.put(path, "again phone");
    await race(laptop, phone);
    await settle([laptop, phone]);
    expect(laptop.vault.snapshot()).toEqual(phone.vault.snapshot());
    expect(phone.paths()).toHaveLength(3);
    for (const name of phone.paths()) {
      expect(name.split("(conflict ").length).toBeLessThanOrEqual(2);
    }
    expect(Object.values(textsOf(phone)).sort()).toEqual([
      "again laptop",
      "again phone",
      "from phone",
    ]);
  });

  test("whose name is taken leaves the other file with its content", async () => {
    await diverge("photo.png", ["base", "from laptop", "from phone"]);
    const file = fileAt(laptop, "photo.png");
    const loser = laptop.engine.state.index.get(file)!.base!;
    const { identBits } = await openVaultKeys(new Uint8Array(32).fill(7));
    const path = conflictPath(
      "photo.png",
      parseInt(loser.slice(0, 12), 16),
      "Laptop",
      hiddenId(identBits, "copy", `${file}:${loser}`),
    );
    laptop.vault.put(path, "taken");
    laptop.hook = () => {
      if (server.writes > 50) {
        throw new Error("The laptop never stops sending.");
      }
    };
    await settle([laptop, phone]);
    expect(laptop.vault.snapshot()).toEqual(phone.vault.snapshot());
    expect(laptop.vault.text(path)).not.toBeNull();
    expect(Object.values(textsOf(laptop)).sort()).toEqual([
      "from laptop",
      "from phone",
      "taken",
    ]);
  });

  test("made by both devices at the same time is one file", async () => {
    await diverge("photo.png", ["base", "from laptop", "from phone"]);
    const file = fileAt(laptop, "photo.png");
    await race(laptop, phone);
    await settle([laptop, phone]);
    expect(laptop.vault.snapshot()).toEqual(phone.vault.snapshot());
    const copy = fileAt(phone, copyOn(phone));
    expect(fileAt(laptop, copyOn(laptop))).toBe(copy);
    // Both devices did send their merge and their copy.
    expect(changesOf(laptop, copy)).toHaveLength(2);
    const merges = changesOf(laptop, file).filter(
      ({ origin }) => origin === "merge",
    );
    expect(merges).toHaveLength(2);
    for (const id of [file, copy]) {
      expect(laptop.engine.state.journal.graph(id)!.heads()).toHaveLength(1);
    }
  });

  test("sends no content again", async () => {
    await diverge("photo.png", ["base", "from laptop", "from phone"]);
    const { packs } = await countRecords(server);
    await settle([laptop, phone]);
    expect(phone.vault.text(copyOn(phone))).toBe("from laptop");
    expect((await countRecords(server)).packs).toBe(packs);
  });

  test("is named by the merge, and names its original", async () => {
    const { copy } = await conflict();
    const file = fileAt(phone, "photo.png");
    const versions = laptop.engine.state.journal.graph(file)!.versions;
    const loser = versions.find(
      ({ change }) => change.hash === hashOf("from laptop"),
    )!.commit;
    expect(lastChange(phone, file)).toMatchObject({
      origin: "merge",
      hash: hashOf("from phone"),
      conflicts: [{ loser, copy }],
    });
    expect(lastChange(phone, copy)).toMatchObject({
      origin: "conflict-copy",
      counterpart: file,
      parents: [],
    });
  });

  test("of a note leaves in the note everything that could be merged", async () => {
    await diverge("a.md", [
      NOTE,
      NOTE.replace("first", "FIRST").replace("second", "laptop"),
      NOTE.replace("third", "THIRD").replace("second", "phone"),
    ]);
    await settle([laptop, phone]);
    for (const device of [laptop, phone]) {
      expect(device.vault.text("a.md")).toBe(
        NOTE.replace("first", "FIRST")
          .replace("second", "phone")
          .replace("third", "THIRD"),
      );
      expect(device.vault.text(copyOn(device))).toBe(
        NOTE.replace("first", "FIRST").replace("second", "laptop"),
      );
    }
  });

  test("is not made for a deletion that loses to a modification", async () => {
    laptop.vault.put("a.md", NOTE);
    laptop.vault.put("b.md", NOTE);
    await settle([laptop, phone]);
    const file = fileAt(laptop, "a.md");
    laptop.vault.delete("a.md");
    phone.vault.put("a.md", "modified");
    await race(laptop, phone);
    await settle([laptop, phone]);
    for (const device of [laptop, phone]) {
      expect(textsOf(device)).toEqual({ "a.md": "modified", "b.md": NOTE });
      expect(fileAt(device, "a.md")).toBe(file);
    }
  });

  test("is not made for a deletion that loses to a rename", async () => {
    laptop.vault.put("a.md", NOTE);
    laptop.vault.put("b.md", NOTE + "b");
    await settle([laptop, phone]);
    laptop.vault.delete("a.md");
    phone.vault.rename("a.md", "dir/renamed.md");
    await race(laptop, phone);
    await settle([laptop, phone]);
    for (const device of [laptop, phone]) {
      expect(textsOf(device)).toEqual({
        "b.md": NOTE + "b",
        "dir/renamed.md": NOTE,
      });
    }
  });

  test("is reported once, by the device that made it", async () => {
    await diverge("photo.png", ["base", "from laptop", "from phone"]);
    const report = await laptop.cycle();
    expect(report.conflicts).toEqual([copyOn(laptop)]);
    expect((await laptop.cycle()).conflicts).toEqual([]);
  });
});

describe("after two devices merged the same versions", () => {
  /**
   * The merged note.
   */
  const MERGED = NOTE.replace("first", "one").replace("third", "three");

  beforeEach(async () => {
    laptop.vault.put("other.md", "stays");
    await diverge("a.md", [
      NOTE,
      NOTE.replace("first", "one"),
      NOTE.replace("third", "three"),
    ]);
    await race(laptop, phone);
    const file = fileAt(laptop, "a.md");
    await laptop.sync();
    expect(
      changesOf(laptop, file).filter(({ origin }) => origin === "merge"),
    ).toHaveLength(2);
    expect(textsOf(laptop)).toEqual({ "a.md": MERGED, "other.md": "stays" });
  });

  for (const [name, content] of [
    ["modifying a merged line", MERGED.replace("three", "four")],
    ["removing a merged line", MERGED.replace("one\n\n", "")],
    ["completing the note", MERGED + "the end\n"],
    ["putting the first version back", NOTE],
  ] as const) {
    for (const author of ["laptop", "phone"] as const) {
      test(`${name} on the ${author} gives exactly this note`, async () => {
        const device = author === "laptop" ? laptop : phone;
        await device.sync();
        device.vault.put("a.md", content);
        await settle([device, laptop, phone]);
        const expected = { "a.md": content, "other.md": "stays" };
        expect(textsOf(laptop)).toEqual(expected);
        expect(textsOf(phone)).toEqual(expected);
      });
    }
  }

  test.each(["laptop", "phone"])(
    "deleting the note on the %s deletes it everywhere",
    async (author) => {
      const device = author === "laptop" ? laptop : phone;
      await device.sync();
      device.vault.delete("a.md");
      await settle([device, laptop, phone]);
      expect(textsOf(laptop)).toEqual({ "other.md": "stays" });
      expect(textsOf(phone)).toEqual({ "other.md": "stays" });
    },
  );

  test("a modification made before the other merge arrived is kept as it is", async () => {
    // The phone has only seen its own merge.
    const content = MERGED.replace("one\n\n", "") + "the end\n";
    phone.vault.put("a.md", content);
    await settle([phone, laptop]);
    expect(textsOf(laptop)).toEqual({ "a.md": content, "other.md": "stays" });
    expect(textsOf(phone)).toEqual({ "a.md": content, "other.md": "stays" });
  });
});

describe("a copy that both devices made", () => {
  beforeEach(async () => {
    await diverge("photo.png", ["base", "from laptop", "from phone"]);
    await race(laptop, phone);
    await settle([laptop, phone]);
  });

  test("does not come back once it is deleted", async () => {
    phone.vault.delete(copyOn(phone));
    await settle([phone, laptop]);
    expect(textsOf(laptop)).toEqual({ "photo.png": "from phone" });
    expect(textsOf(phone)).toEqual({ "photo.png": "from phone" });
  });

  test("keeps a modification made on one device", async () => {
    const path = copyOn(laptop);
    laptop.vault.put(path, "better");
    await settle([laptop, phone]);
    const expected = { "photo.png": "from phone", [path]: "better" };
    expect(textsOf(laptop)).toEqual(expected);
    expect(textsOf(phone)).toEqual(expected);
  });
});

describe("a choice between two versions of a list", () => {
  /**
   * Write a list where some boxes are ticked.
   *
   * @param lines What each box says, with an `x` in front of the ticked ones.
   * @returns The note.
   */
  const list = (...lines: string[]): string =>
    [
      "# To buy",
      "",
      ...lines.map((line) =>
        line.startsWith("x ") ? `- [x] ${line.slice(2)}` : `- [ ] ${line}`,
      ),
      "",
    ].join("\n");

  const BASE = list("bread", "coffee", "chocolate", "apples");

  /**
   * Create a conflict on the list. The version of the phone stays.
   *
   * @param fromLaptop What the laptop writes.
   * @param fromPhone What the phone writes.
   * @returns The copy, and its path.
   */
  async function clash(
    fromLaptop: string,
    fromPhone: string,
  ): Promise<{ copy: string; path: string }> {
    await diverge("a.md", [BASE, fromLaptop, fromPhone]);
    await settle([laptop, phone]);
    const path = phone.paths().find((name) => name !== "a.md")!;
    return { copy: fileAt(phone, path), path };
  }

  /**
   * Answer on the phone, and check that both devices agree.
   *
   * @param copy The file identifier of the copy.
   * @param action What to keep of the conflict.
   * @returns The note.
   */
  async function answer(
    copy: string,
    action: "keep-current" | "take-other",
  ): Promise<string> {
    await phone.engine.request({ kind: "resolve", copy, action });
    await settle([phone, laptop]);
    expect(phone.paths()).toEqual(["a.md"]);
    expect(textsOf(laptop)).toEqual(textsOf(phone));
    return phone.vault.text("a.md")!;
  }

  test("keeps a box that only the current version ticked", async () => {
    const { copy } = await clash(
      list("bread", "coffee", "chocolate (dark)", "apples"),
      list("x bread", "coffee", "chocolate (white)", "apples"),
    );
    expect(await answer(copy, "take-other")).toBe(
      list("x bread", "coffee", "chocolate (dark)", "apples"),
    );
  });

  test.each([
    ["keep-current", "chocolate (white)"],
    ["take-other", "chocolate (dark)"],
  ] as const)(
    "%s keeps the boxes that both devices ticked next to the line",
    async (action, chocolate) => {
      const { copy } = await clash(
        list("bread", "x coffee", "chocolate (dark)", "apples"),
        list("bread", "coffee", "chocolate (white)", "x apples"),
      );
      expect(await answer(copy, action)).toBe(
        list("bread", "x coffee", chocolate, "x apples"),
      );
    },
  );

  test("keeps what was written in the note since, even before it was sent", async () => {
    const { copy } = await clash(
      list("bread", "coffee", "chocolate (dark)", "apples"),
      list("bread", "coffee", "chocolate (white)", "apples"),
    );
    laptop.vault.put(
      "a.md",
      list("bread", "coffee", "chocolate (white)", "apples", "tea"),
    );
    await settle([laptop, phone]);
    phone.vault.put(
      "a.md",
      list("x bread", "coffee", "chocolate (white)", "apples", "tea"),
    );
    expect(await answer(copy, "take-other")).toBe(
      list("x bread", "coffee", "chocolate (dark)", "apples", "tea"),
    );
  });

  test("takes what was written in the copy since", async () => {
    const { copy, path } = await clash(
      list("bread", "coffee", "chocolate (dark)", "apples"),
      list("x bread", "coffee", "chocolate (white)", "apples"),
    );
    phone.vault.put(
      path,
      list("bread", "coffee", "chocolate (very dark)", "apples", "tea"),
    );
    expect(await answer(copy, "take-other")).toBe(
      list("x bread", "coffee", "chocolate (very dark)", "apples", "tea"),
    );
  });

  test("changes nothing when the note says the same already", async () => {
    const { copy } = await clash(
      list("bread", "coffee", "chocolate (dark)", "apples"),
      list("x bread", "coffee", "chocolate (white)", "apples"),
    );
    const settled = list("x bread", "coffee", "chocolate (dark)", "apples");
    phone.vault.put("a.md", settled);
    await phone.sync();
    const file = fileAt(phone, "a.md");
    const before = changesOf(phone, file).length;
    expect(await answer(copy, "take-other")).toBe(settled);
    expect(changesOf(phone, file)).toHaveLength(before);
  });

  test("settles each copy on its own when three devices disagree", async () => {
    const tablet = await Device.start(server, clock, {
      name: "Tablet",
      seed: 3,
    });
    phone.vault.put("a.md", BASE);
    await settle([phone, laptop, tablet]);
    laptop.vault.put(
      "a.md",
      list("bread", "coffee", "chocolate (dark)", "x apples"),
    );
    phone.vault.put(
      "a.md",
      list("bread", "coffee", "chocolate (white)", "apples"),
    );
    tablet.vault.put(
      "a.md",
      list("x bread", "coffee", "chocolate (milk)", "apples"),
    );
    laptop.hook = async ({ method, when }) => {
      if (method === "applyWrites" && when === "before") {
        laptop.hook = undefined;
        await race(phone, tablet);
      }
    };
    await laptop.cycle();
    await settle([laptop, phone, tablet]);
    const texts = (): Record<string, string | null> => textsOf(phone);
    const current = texts()["a.md"]!;
    expect(current).toContain("- [x] bread");
    expect(current).toContain("- [x] apples");
    const copies = phone.paths().filter((name) => name !== "a.md");
    expect(copies.length).toBeGreaterThan(0);
    for (const path of copies) {
      const [flavor] = /chocolate \(\w+\)/.exec(texts()[path]!)!;
      await phone.engine.request({
        kind: "resolve",
        copy: fileAt(phone, path),
        action: "take-other",
      });
      await settle([phone, laptop, tablet]);
      expect(texts()["a.md"]).toBe(
        list("x bread", "coffee", flavor, "x apples"),
      );
    }
    expect(textsOf(tablet)).toEqual({ "a.md": texts()["a.md"] });
    expect(textsOf(laptop)).toEqual(textsOf(tablet));
  });

  test("waits for the network to read the common version", async () => {
    const wanted = list("x bread", "coffee", "chocolate (dark)", "apples");
    const { copy } = await clash(
      list("bread", "coffee", "chocolate (dark)", "apples"),
      list("x bread", "coffee", "chocolate (white)", "apples"),
    );
    phone.engine.forget();
    await phone.engine.request({ kind: "resolve", copy, action: "take-other" });
    let isDown = true;
    phone.hook = async ({ method, when }) => {
      if (isDown && when === "before" && method === "getPack") {
        throw new RemoteError("offline", "No network.");
      }
    };
    await phone.cycle();
    expect(await storedRequests(phone)).toBe(1);
    expect(phone.paths()).toHaveLength(2);
    isDown = false;
    await settle([phone, laptop]);
    expect(textsOf(phone)).toEqual({ "a.md": wanted });
    expect(textsOf(laptop)).toEqual({ "a.md": wanted });
  });
});

describe("a conflict that the user resolves", () => {
  test("by keeping the current version loses its copy everywhere", async () => {
    const { copy } = await conflict();
    const { packs } = await countRecords(server);
    await phone.engine.request({
      kind: "resolve",
      copy,
      action: "keep-current",
    });
    await settle([phone, laptop]);
    expect(textsOf(laptop)).toEqual({ "photo.png": "from phone" });
    expect(textsOf(phone)).toEqual({ "photo.png": "from phone" });
    expect(phone.vault.trash.map(({ bytes }) => text(bytes))).toContain(
      "from laptop",
    );
    expect(await phone.engine.content(hashOf("from laptop"))).not.toBeNull();
    expect((await countRecords(server)).packs).toBe(packs);
    expect(await storedRequests(phone)).toBe(0);
  });

  test("by taking the other version gets its content in the original file", async () => {
    const { copy } = await conflict();
    const file = fileAt(phone, "photo.png");
    const { packs } = await countRecords(server);
    await phone.engine.request({ kind: "resolve", copy, action: "take-other" });
    await settle([phone, laptop]);
    for (const device of [laptop, phone]) {
      expect(textsOf(device)).toEqual({ "photo.png": "from laptop" });
      expect(fileAt(device, "photo.png")).toBe(file);
    }
    expect(await phone.engine.content(hashOf("from phone"))).not.toBeNull();
    expect((await countRecords(server)).packs).toBe(packs);
    expect(await storedRequests(phone)).toBe(0);
  });

  test("by keeping both leaves two ordinary files", async () => {
    const { path, copy } = await conflict();
    const before = await countRecords(server);
    await phone.engine.request({ kind: "resolve", copy, action: "keep-both" });
    await settle([phone, laptop]);
    for (const device of [laptop, phone]) {
      expect(textsOf(device)).toEqual({
        "photo.png": "from phone",
        [path]: "from laptop",
      });
      expect(lastChange(device, copy).origin).toBe("edit");
    }
    expect(await countRecords(server)).toEqual({
      commits: before.commits + 1,
      packs: before.packs,
    });
    expect(await storedRequests(phone)).toBe(0);
  });

  test("in a single commit when two files change", async () => {
    const { copy } = await conflict();
    const { commits } = await countRecords(server);
    await phone.engine.request({ kind: "resolve", copy, action: "take-other" });
    await phone.sync();
    expect((await countRecords(server)).commits).toBe(commits + 1);
  });

  test("can take the other version after the original was modified on the disk", async () => {
    const { copy } = await conflict();
    phone.vault.put("photo.png", "unsent work");
    await phone.engine.request({ kind: "resolve", copy, action: "take-other" });
    await settle([phone, laptop]);
    expect(textsOf(phone)).toEqual({ "photo.png": "from laptop" });
    expect(textsOf(laptop)).toEqual({ "photo.png": "from laptop" });
    expect(await laptop.engine.content(hashOf("unsent work"))).toEqual(
      new TextEncoder().encode("unsent work"),
    );
  });

  test("keeps a modification of the original that was not sent", async () => {
    const { copy } = await conflict();
    phone.vault.put("photo.png", "unsent work");
    await phone.engine.request({
      kind: "resolve",
      copy,
      action: "keep-current",
    });
    await settle([phone, laptop]);
    expect(textsOf(phone)).toEqual({ "photo.png": "unsent work" });
    expect(textsOf(laptop)).toEqual({ "photo.png": "unsent work" });
  });

  test("takes the copy as it is on the disk, modified or not", async () => {
    const { path, copy } = await conflict();
    phone.vault.put(path, "better copy");
    await phone.engine.request({ kind: "resolve", copy, action: "take-other" });
    await settle([phone, laptop]);
    expect(textsOf(phone)).toEqual({ "photo.png": "better copy" });
    expect(textsOf(laptop)).toEqual({ "photo.png": "better copy" });
  });

  test("brings the original back when it was deleted since", async () => {
    const { path, copy } = await conflict();
    const file = fileAt(phone, "photo.png");
    laptop.vault.delete("photo.png");
    await settle([laptop, phone]);
    expect(phone.paths()).toEqual([path]);
    await phone.engine.request({ kind: "resolve", copy, action: "take-other" });
    await settle([phone, laptop]);
    for (const device of [laptop, phone]) {
      expect(textsOf(device)).toEqual({ "photo.png": "from laptop" });
      expect(fileAt(device, "photo.png")).toBe(file);
    }
  });

  test("twice, or on two devices, is resolved once", async () => {
    const { copy } = await conflict();
    const request: NewRequest = {
      kind: "resolve",
      copy,
      action: "take-other",
    };
    await phone.engine.request(request);
    await phone.engine.request(request);
    await laptop.engine.request(request);
    await settle([phone, laptop]);
    expect(textsOf(laptop)).toEqual({ "photo.png": "from laptop" });
    expect(textsOf(phone)).toEqual({ "photo.png": "from laptop" });
    expect(await storedRequests(phone)).toBe(0);
    expect(await storedRequests(laptop)).toBe(0);
  });

  test("in two ways on two devices ends the same everywhere, without a loss", async () => {
    const { copy } = await conflict();
    await phone.engine.request({
      kind: "resolve",
      copy,
      action: "keep-current",
    });
    await laptop.engine.request({
      kind: "resolve",
      copy,
      action: "take-other",
    });
    await race(laptop, phone);
    await settle([laptop, phone]);
    expect(textsOf(laptop)).toEqual({ "photo.png": "from laptop" });
    expect(textsOf(phone)).toEqual({ "photo.png": "from laptop" });
    expect(await phone.engine.content(hashOf("from phone"))).not.toBeNull();
  });

  test("with a copy that is already gone writes nothing", async () => {
    const { path, copy } = await conflict();
    laptop.vault.delete(path);
    await settle([laptop, phone]);
    const before = await countRecords(server);
    await phone.engine.request({ kind: "resolve", copy, action: "take-other" });
    await settle([phone, laptop]);
    expect(await countRecords(server)).toEqual(before);
    expect(textsOf(phone)).toEqual({ "photo.png": "from phone" });
    expect(await storedRequests(phone)).toBe(0);
  });

  test("with many others is resolved in one go", async () => {
    const names = ["a.png", "b.png", "c.png"];
    for (const name of names) {
      laptop.vault.put(name, `base ${name}`);
    }
    await settle([laptop, phone]);
    for (const name of names) {
      laptop.vault.put(name, `laptop ${name}`);
      phone.vault.put(name, `phone ${name}`);
    }
    await race(laptop, phone);
    await settle([laptop, phone]);
    for (const path of phone.paths().filter((name) => name.includes("("))) {
      const copy = fileAt(phone, path);
      await phone.engine.request({
        kind: "resolve",
        copy,
        action: "keep-current",
      });
    }
    const { commits } = await countRecords(server);
    await settle([phone, laptop]);
    expect((await countRecords(server)).commits).toBe(commits + 1);
    expect(textsOf(laptop)).toEqual(
      Object.fromEntries(names.map((name) => [name, `phone ${name}`])),
    );
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });
});

describe("a version that the user restores", () => {
  /**
   * Get the name of the file that came back next to another one.
   *
   * @param device The device to look at.
   * @returns The path, which has the date of the restoration.
   */
  const restoredName = (device: Device): string => {
    const name = device.paths().find((path) => path.includes("restored"))!;
    expect(name).toMatch(/^a \(restored 2026-01-15 093\d\)\.md$/);
    return name;
  };

  /**
   * Leave both devices with a note at its second version.
   *
   * @returns The file, and the commit of its first version.
   */
  const twoVersions = async (): Promise<{ file: string; commit: string }> => {
    laptop.vault.put("a.md", "one");
    laptop.vault.put("other.md", "stays");
    await settle([laptop, phone]);
    const file = fileAt(laptop, "a.md");
    const commit = laptop.engine.state.index.get(file)!.base!;
    laptop.vault.put("a.md", "two");
    await settle([laptop, phone]);
    return { file, commit };
  };

  test("comes back everywhere, without sending its content again", async () => {
    const { file, commit } = await twoVersions();
    const head = phone.engine.state.index.get(file)!.base!;
    const { packs } = await countRecords(server);
    await phone.engine.request({ kind: "restore", file, commit });
    await settle([phone, laptop]);
    for (const device of [laptop, phone]) {
      expect(textsOf(device)).toEqual({ "a.md": "one", "other.md": "stays" });
      expect(lastChange(device, file)).toMatchObject({
        origin: "restore",
        parents: [head],
      });
    }
    expect((await countRecords(server)).packs).toBe(packs);
    expect(await storedRequests(phone)).toBe(0);
  });

  test("keeps the current path of the file", async () => {
    const { file, commit } = await twoVersions();
    laptop.vault.rename("a.md", "dir/renamed.md");
    await settle([laptop, phone]);
    await phone.engine.request({ kind: "restore", file, commit });
    await settle([phone, laptop]);
    for (const device of [laptop, phone]) {
      expect(textsOf(device)).toEqual({
        "dir/renamed.md": "one",
        "other.md": "stays",
      });
    }
  });

  test("replaces a modification only once it is in the history", async () => {
    const { file, commit } = await twoVersions();
    phone.vault.put("a.md", "unsent work");
    await phone.engine.request({ kind: "restore", file, commit });
    await settle([phone, laptop]);
    expect(textsOf(laptop)).toEqual({ "a.md": "one", "other.md": "stays" });
    expect(textsOf(phone)).toEqual({ "a.md": "one", "other.md": "stays" });
    expect(changesOf(laptop, file).map(({ hash }) => hash)).toEqual(
      ["one", "two", "unsent work", "one"].map(hashOf),
    );
    expect(await laptop.engine.content(hashOf("unsent work"))).not.toBeNull();
  });

  test("replaces every head of a file that was not merged yet", async () => {
    const { file, commit } = await twoVersions();
    laptop.vault.put("a.md", "from laptop");
    phone.vault.put("a.md", "from phone");
    await race(laptop, phone);
    await laptop.engine.request({ kind: "restore", file, commit });
    await settle([laptop, phone]);
    expect(textsOf(laptop)).toEqual({ "a.md": "one", "other.md": "stays" });
    expect(textsOf(phone)).toEqual({ "a.md": "one", "other.md": "stays" });
  });

  test("of a deleted file returns to its old path", async () => {
    const { file } = await twoVersions();
    const commit = phone.engine.state.index.get(file)!.base!;
    laptop.vault.delete("a.md");
    await settle([laptop, phone]);
    const { packs } = await countRecords(server);
    await phone.engine.request({ kind: "restore", file, commit });
    await settle([phone, laptop]);
    for (const device of [laptop, phone]) {
      expect(textsOf(device)).toEqual({ "a.md": "two", "other.md": "stays" });
      expect(fileAt(device, "a.md")).toBe(file);
    }
    expect((await countRecords(server)).packs).toBe(packs);
  });

  test("of a deleted file whose path is taken gets another name", async () => {
    const { file, commit } = await twoVersions();
    laptop.vault.delete("a.md");
    await settle([laptop, phone]);
    laptop.vault.put("a.md", "another note");
    await settle([laptop, phone]);
    await phone.engine.request({ kind: "restore", file, commit });
    await settle([phone, laptop]);
    for (const device of [laptop, phone]) {
      expect(textsOf(device)).toEqual({
        [restoredName(device)]: "one",
        "a.md": "another note",
        "other.md": "stays",
      });
    }
  });

  test("of a deleted file leaves its path to a note that was not sent yet", async () => {
    const { file, commit } = await twoVersions();
    laptop.vault.delete("a.md");
    await settle([laptop, phone]);
    phone.vault.put("a.md", "just created");
    await phone.engine.request({ kind: "restore", file, commit });
    await settle([phone, laptop]);
    for (const device of [laptop, phone]) {
      expect(textsOf(device)).toEqual({
        [restoredName(device)]: "one",
        "a.md": "just created",
        "other.md": "stays",
      });
    }
  });

  test("that is already the current one writes nothing", async () => {
    const { file } = await twoVersions();
    const commit = phone.engine.state.index.get(file)!.base!;
    const before = await countRecords(server);
    await phone.engine.request({ kind: "restore", file, commit });
    await settle([phone, laptop]);
    expect(await countRecords(server)).toEqual(before);
    expect(await storedRequests(phone)).toBe(0);
  });
});

describe("a request of the user", () => {
  /**
   * Ask the phone to restore the first version of a note.
   *
   * @returns The file.
   */
  const askRestore = async (): Promise<string> => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const file = fileAt(phone, "a.md");
    const commit = phone.engine.state.index.get(file)!.base!;
    laptop.vault.put("a.md", "two");
    await settle([laptop, phone]);
    await phone.engine.request({ kind: "restore", file, commit });
    return file;
  };

  /**
   * Check that the restored version was sent exactly once.
   *
   * @param file The restored file.
   */
  const expectOnce = async (file: string): Promise<void> => {
    await settle([phone, laptop]);
    expect(textsOf(laptop)).toEqual({ "a.md": "one" });
    expect(textsOf(phone)).toEqual({ "a.md": "one" });
    expect(
      changesOf(laptop, file).filter(({ origin }) => origin === "restore"),
    ).toHaveLength(1);
    expect(await storedRequests(phone)).toBe(0);
  };

  test("survives a restart before the cycle", async () => {
    const file = await askRestore();
    await phone.restart();
    expect(await storedRequests(phone)).toBe(1);
    await expectOnce(file);
  });

  test("survives a crash while it is sent, until the batch arrived", async () => {
    const file = await askRestore();
    phone.hook = ({ method, when }) => {
      if (method === "applyWrites" && when === "before") {
        throw new Error("The application is killed.");
      }
    };
    await phone.cycle().catch(() => undefined);
    phone.hook = undefined;
    await phone.restart();
    expect(await storedRequests(phone)).toBe(1);
    expect(phone.vault.text("a.md")).toBe("two");
    await expectOnce(file);
  });

  test("is not carried out twice when the answer was lost", async () => {
    const file = await askRestore();
    phone.hook = ({ method, when }) => {
      if (method === "applyWrites" && when === "after") {
        throw new Error("The application is killed.");
      }
    };
    await phone.cycle().catch(() => undefined);
    phone.hook = undefined;
    await phone.restart();
    expect(await storedRequests(phone)).toBe(1);
    await expectOnce(file);
  });

  test("waits offline", async () => {
    const file = await askRestore();
    server.failNext(new RemoteError("offline", "timeout"), "applyWrites");
    expect((await phone.cycle()).outcome.kind).toBe("offline");
    expect(await storedRequests(phone)).toBe(1);
    await expectOnce(file);
  });

  test("is planned again when its batch is given up", async () => {
    const file = await askRestore();
    server.failNext(
      new RemoteError("blob-missing", "BlobNotFound"),
      "applyWrites",
    );
    await phone.cycle();
    expect(await storedRequests(phone)).toBe(1);
    await expectOnce(file);
  });

  test("is done once the batch arrived, even if the disk is not written yet", async () => {
    const file = await askRestore();
    phone.hook = ({ method, when }) => {
      if (method === "write" && when === "before") {
        throw new Error("The application is killed.");
      }
    };
    await phone.cycle().catch(() => undefined);
    phone.hook = undefined;
    await phone.restart();
    expect(await storedRequests(phone)).toBe(0);
    expect(phone.vault.text("a.md")).toBe("two");
    await expectOnce(file);
  });
});
