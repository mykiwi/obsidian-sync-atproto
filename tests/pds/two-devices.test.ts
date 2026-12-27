import type { TestNetworkNoAppView } from "@atproto/dev-env";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import { Clock, type Device, settle } from "../helpers/device.js";
import { type Account, startPds } from "../helpers/local-pds.js";
import {
  changesOf,
  fileAt,
  lastChange,
  race,
  textsOf,
} from "../helpers/scenes.js";
import { expectRest, newAccount, PdsVault } from "./kit.js";

/**
 * The local network.
 */
let network: TestNetworkNoAppView;

/**
 * The account that the two devices share.
 */
let account: Account;

/**
 * The time that both devices share.
 */
let clock: Clock;

/**
 * The vault of the test.
 */
let vault: PdsVault;

/**
 * The first device.
 */
let laptop: Device;

/**
 * The second device.
 */
let phone: Device;

beforeAll(async () => {
  network = await startPds();
  account = await newAccount(network);
});

afterAll(() => network.close());

beforeEach(async () => {
  clock = new Clock();
  vault = await PdsVault.create(network, account);
  ({ device: laptop } = await vault.device(clock, { name: "Laptop", seed: 1 }));
  ({ device: phone } = await vault.device(clock, { name: "Phone", seed: 2 }));
});

/**
 * A note with room for modifications that do not touch each other.
 */
const BASE = "# Title\n\nfirst\n\nsecond\n\nthird\n";

describe("two devices on the real server", () => {
  test("exchange creations, modifications, renames and deletions, byte for byte", async () => {
    laptop.vault.put("Notes/été.md", "\uFEFFbonjour\r\n");
    laptop.vault.put("empty.md", "");
    laptop.vault.put("b.md", "to rename");
    laptop.vault.put("c.md", "to delete");
    await settle([laptop, phone], 2);
    expect(phone.vault.bytes("Notes/été.md")).toEqual(
      laptop.vault.bytes("Notes/été.md"),
    );
    const file = fileAt(phone, "b.md");
    const packs = (await vault.records("pack")).size;
    phone.vault.rename("b.md", "dir/b2.md");
    phone.vault.delete("c.md");
    await settle([phone, laptop], 2);
    expect((await vault.records("pack")).size).toBe(packs);
    phone.vault.put("empty.md", "no longer");
    await settle([phone, laptop], 2);
    expect(textsOf(laptop)).toEqual({
      "Notes/été.md": "\uFEFFbonjour\r\n",
      "dir/b2.md": "to rename",
      "empty.md": "no longer",
    });
    expect(fileAt(laptop, "dir/b2.md")).toBe(file);
    await expectRest(vault, [laptop, phone]);
  });

  test("merge a note that both modified, when one sends between the reception and the send of the other", async () => {
    laptop.vault.put("a.md", BASE);
    await settle([laptop, phone], 2);
    laptop.vault.put("a.md", BASE.replace("first", "first laptop"));
    phone.vault.put("a.md", BASE.replace("third", "third phone"));
    await race(laptop, phone);
    await settle([laptop, phone], 2);
    expect(textsOf(phone)).toEqual({
      "a.md": BASE.replace("first", "first laptop").replace(
        "third",
        "third phone",
      ),
    });
    const merge = lastChange(phone, fileAt(phone, "a.md"));
    expect(merge.origin).toBe("merge");
    expect(merge.parents).toHaveLength(2);
    await expectRest(vault, [laptop, phone]);
  });

  test("send at the very same time, round after round, without losing a line", async () => {
    laptop.vault.put("a.md", BASE);
    await settle([laptop, phone], 2);
    const lines: string[] = [];
    for (let round = 0; round < 8; round++) {
      for (const [device, place] of [
        [laptop, "# Title\n"],
        [phone, "third\n"],
      ] as const) {
        const line = `${place.trim()} ${round}`;
        lines.push(line);
        device.vault.put(
          "a.md",
          device.vault.text("a.md")!.replace(place, `${place}${line}\n`),
        );
        device.vault.put(`${place.length}/${round}.md`, line);
      }
      clock.pass(5_000);
      await Promise.all([laptop.engine.cycle(), phone.engine.cycle()]);
    }
    await settle([laptop, phone], 3);
    const text = laptop.vault.text("a.md")!;
    for (const line of lines) {
      expect(text.split("\n").filter((other) => other === line)).toEqual([
        line,
      ]);
    }
    expect(laptop.paths()).toHaveLength(17);
    await expectRest(vault, [laptop, phone]);
  });

  test("keep both versions of a real conflict, under the same name everywhere", async () => {
    laptop.vault.put("a.md", BASE);
    laptop.vault.put("photo.png", new Uint8Array([1, 2, 3]));
    await settle([laptop, phone], 2);
    laptop.vault.put("a.md", BASE.replace("second", "from laptop"));
    phone.vault.put("a.md", BASE.replace("second", "from phone"));
    laptop.vault.put("photo.png", new Uint8Array([4]));
    phone.vault.put("photo.png", new Uint8Array([5]));
    await race(laptop, phone);
    await settle([laptop, phone], 2);
    const paths = laptop.paths();
    expect(paths).toHaveLength(4);
    const copies = paths.filter((path) => path.includes("(conflict "));
    expect(copies).toHaveLength(2);
    const texts = Object.values(textsOf(laptop)).join("\n");
    expect(texts).toContain("from laptop");
    expect(texts).toContain("from phone");
    const photos = paths
      .filter((path) => path.endsWith(".png"))
      .map((path) => laptop.vault.bytes(path)![0]);
    expect(photos.sort()).toEqual([4, 5]);
    await expectRest(vault, [laptop, phone]);
  });

  test.each([
    ["the modification", "the deletion"],
    ["the deletion", "the modification"],
  ])(
    "keep a note modified here and deleted there, when %s arrives before %s",
    async (first) => {
      laptop.vault.put("a.md", BASE);
      laptop.vault.put("other.md", "stays");
      await settle([laptop, phone], 2);
      laptop.vault.put("a.md", BASE + "more\n");
      phone.vault.delete("a.md");
      await (first === "the deletion"
        ? race(laptop, phone)
        : race(phone, laptop));
      await settle([laptop, phone], 2);
      expect(textsOf(phone)).toEqual({
        "a.md": BASE + "more\n",
        "other.md": "stays",
      });
      await expectRest(vault, [laptop, phone]);
    },
  );

  test("bring a modification to the new name of a note that the other device renamed", async () => {
    laptop.vault.put("a.md", BASE);
    await settle([laptop, phone], 2);
    const file = fileAt(laptop, "a.md");
    laptop.vault.rename("a.md", "dir/new.md");
    phone.vault.put("a.md", BASE + "more\n");
    await race(laptop, phone);
    await settle([laptop, phone], 2);
    expect(textsOf(phone)).toEqual({ "dir/new.md": BASE + "more\n" });
    expect(fileAt(phone, "dir/new.md")).toBe(file);
    await expectRest(vault, [laptop, phone]);
  });

  test("keep one of two names, and the content once, when both renamed the same note", async () => {
    laptop.vault.put("a.md", BASE);
    await settle([laptop, phone], 2);
    laptop.vault.rename("a.md", "laptop.md");
    phone.vault.rename("a.md", "phone.md");
    await race(laptop, phone);
    await settle([laptop, phone], 2);
    expect(laptop.paths()).toHaveLength(1);
    expect(Object.values(textsOf(laptop))).toEqual([BASE]);
    await expectRest(vault, [laptop, phone]);
  });

  test("keep both notes created under the same name, and one when they are the same", async () => {
    laptop.vault.put("daily.md", "laptop");
    phone.vault.put("daily.md", "phone");
    laptop.vault.put("same.md", "same");
    phone.vault.put("same.md", "same");
    await race(laptop, phone);
    await settle([laptop, phone], 3);
    expect(Object.values(textsOf(laptop)).sort()).toEqual([
      "laptop",
      "phone",
      "same",
    ]);
    await expectRest(vault, [laptop, phone]);
  });

  test("end with the same conflict copy when both merge before they see each other", async () => {
    laptop.vault.put("a.md", BASE);
    await settle([laptop, phone], 2);
    laptop.vault.put("a.md", BASE.replace("second", "from laptop"));
    phone.vault.put("a.md", BASE.replace("second", "from phone"));
    await race(laptop, phone);
    // Both have the two versions now, and both send their own merge.
    await race(laptop, phone);
    await settle([laptop, phone], 3);
    expect(laptop.paths()).toHaveLength(2);
    const merges = changesOf(laptop, fileAt(laptop, "a.md")).filter(
      ({ origin }) => origin === "merge",
    );
    expect(merges).toHaveLength(2);
    expect(merges[0]!.hash).toBe(merges[1]!.hash);
    await expectRest(vault, [laptop, phone]);
  });

  test("bring back an old version and a deleted note without sending their content again", async () => {
    laptop.vault.put("a.md", "first");
    laptop.vault.put("b.md", "deleted by mistake");
    await settle([laptop, phone], 1);
    const [a, b] = [fileAt(phone, "a.md"), fileAt(phone, "b.md")];
    const [first] = (await vault.records("commit")).keys();
    laptop.vault.put("a.md", "second");
    laptop.vault.delete("b.md");
    await settle([laptop, phone], 1);
    expect(textsOf(phone)).toEqual({ "a.md": "second" });
    const packs = (await vault.records("pack")).size;
    for (const file of [a, b]) {
      await phone.engine.request({ kind: "restore", file, commit: first! });
    }
    await settle([phone, laptop], 1);
    expect(textsOf(laptop)).toEqual({
      "a.md": "first",
      "b.md": "deleted by mistake",
    });
    expect(fileAt(laptop, "b.md")).toBe(b);
    expect((await vault.records("pack")).size).toBe(packs);
    await expectRest(vault, [laptop, phone]);
  });
});
