import { describe, expect, test } from "vitest";
import type { App } from "../../src/app/app.js";
import {
  createVault,
  FakeAccount,
  FakePlatform,
  joinVault,
  launch,
  settle,
  Timers,
} from "../helpers/fake-platform.js";

/**
 * Two devices of the same account, at rest.
 */
interface Pair {
  /**
   * The clock of both devices.
   */
  timers: Timers;

  /**
   * The account of both devices.
   */
  account: FakeAccount;

  /**
   * The device that created the vault.
   */
  laptop: FakePlatform;

  /**
   * The plugin of the first device.
   */
  one: App;

  /**
   * The device that joined the vault.
   */
  phone: FakePlatform;

  /**
   * The plugin of the second device.
   */
  two: App;
}

/**
 * Create a vault on a device, and join it from another one.
 *
 * @param files The first files, by path.
 * @returns Both devices with the same files.
 */
async function pair(files: Record<string, string>): Promise<Pair> {
  const timers = new Timers();
  const account = new FakeAccount();
  const laptop = new FakePlatform(account, { timers });
  for (const [path, text] of Object.entries(files)) {
    laptop.vault.put(path, text);
  }
  const { app: one, recoveryKey } = await createVault(laptop);
  const phone = new FakePlatform(account, { name: "Phone", timers });
  const { app: two } = await joinVault(phone, recoveryKey);
  return { timers, account, laptop, one, phone, two };
}

/**
 * Let both devices exchange everything.
 *
 * @param devices The two devices.
 */
async function exchange(devices: Pair): Promise<void> {
  const { one, two, timers } = devices;
  for (const app of [one, two, one, two]) {
    await settle(app, timers);
  }
}

/**
 * Stop both devices, and check that they had the same files at the end.
 *
 * @param devices The two devices.
 */
async function finish(devices: Pair): Promise<void> {
  const { laptop, phone, one, two } = devices;
  expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  await one.stop();
  await two.stop();
  expect(devices.timers.planned).toBe(0);
}

/**
 * Get the text of a content.
 *
 * @param bytes The content, or `null`.
 * @returns The text, or `null`.
 */
function text(bytes: Uint8Array | null): string | null {
  return bytes && new TextDecoder().decode(bytes);
}

describe("the history through two devices", () => {
  test("each version says who made it, what it is, and can be read", async () => {
    const devices = await pair({ "a.md": "first\n" });
    const { laptop, phone, one, two, timers } = devices;
    phone.vault.put("a.md", "first\nsecond\n");
    await exchange(devices);
    laptop.vault.rename("a.md", "b.md");
    await exchange(devices);
    for (const app of [one, two]) {
      const versions = app.fileHistory("b.md");
      expect(
        versions.map(({ kind, device, path }) => [kind, device, path]),
      ).toEqual([
        ["renamed", "Laptop", "b.md"],
        ["modified", "Phone", "a.md"],
        ["created", "Laptop", "a.md"],
      ]);
      expect(versions[0]!.oldPath).toBe("a.md");
      expect(versions[1]!.sizeDelta).toBe(7);
      expect(app.fileHistory("nothing.md")).toEqual([]);
      const texts = [];
      for (const version of versions) {
        expect(app.version(version.file, version.commit)).toEqual(version);
        texts.push(text(await app.read(version)));
      }
      expect(texts).toEqual(["first\nsecond\n", "first\nsecond\n", "first\n"]);
      expect(app.version(versions[0]!.file, "0".repeat(28))).toBeNull();
      expect(app.version("0".repeat(32), versions[0]!.commit)).toBeNull();
      expect(text(await app.readDisk("b.md"))).toBe("first\nsecond\n");
      expect(await app.readDisk("a.md")).toBeNull();
    }
    // Obsidian renamed the note, and the server does not know it yet.
    laptop.vault.rename("b.md", "c.md");
    expect(one.fileHistory("c.md")).toEqual([]);
    await settle(one, timers);
    expect(one.fileHistory("c.md")).toHaveLength(4);
    await exchange(devices);
    await finish(devices);
  });

  test("the journal of the vault comes by pages, without hole nor double", async () => {
    const devices = await pair({ "a.md": "0" });
    const { laptop, one, two, timers } = devices;
    for (let n = 1; n <= 7; n++) {
      laptop.vault.put("a.md", String(n));
      await settle(one, timers);
    }
    await settle(two, timers);
    const all = two.vaultHistory(100);
    expect(all).toHaveLength(8);
    const pages: string[] = [];
    let before: string | undefined;
    for (;;) {
      const page = two.vaultHistory(3, before);
      if (page.length === 0) {
        break;
      }
      expect(page.length).toBeLessThanOrEqual(3);
      pages.push(...page.map(({ commit }) => commit));
      before = page[page.length - 1]!.commit;
    }
    expect(pages).toEqual(all.map(({ commit }) => commit));
    expect(pages).toEqual([...pages].sort().reverse());
    expect(two.usage()).toEqual({ versions: 8, bytes: 8 });
    await finish(devices);
  });

  test("a content read without network is refused, then read once online", async () => {
    const devices = await pair({ "a.md": "first" });
    const { account, laptop, one, two, timers } = devices;
    laptop.vault.put("a.md", "second");
    await settle(one, timers);
    laptop.vault.put("a.md", "third");
    await settle(one, timers);
    const [, second] = one.fileHistory("a.md");
    await one.stop();
    // Nothing decrypted is kept on the device between two runs.
    account.offline = true;
    const again = await launch(laptop);
    await expect(again.read(second!)).rejects.toThrow("cannot be reached");
    account.offline = false;
    expect(text(await again.read(second!))).toBe("second");
    await again.stop();
    await two.stop();
  });

  test("a deleted file is listed on both devices, and comes back on both", async () => {
    const devices = await pair({ "a.md": "note", "b.md": "stays" });
    const { laptop, phone, one, two } = devices;
    laptop.vault.delete("a.md");
    await exchange(devices);
    expect(phone.vault.text("a.md")).toBeNull();
    // What our plugin deletes goes to the trash.
    expect(phone.vault.trash.map(({ path }) => path)).toEqual(["a.md"]);
    const [deleted] = two.deletedFiles();
    expect(deleted).toMatchObject({ path: "a.md", size: 4 });
    expect(one.deletedFiles()).toEqual([deleted]);
    const [last] = two.vaultHistory(1);
    const deletion = two.version(deleted!.file, last!.commit);
    expect(deletion).toMatchObject({
      kind: "deleted",
      device: "Laptop",
      hash: null,
    });
    expect(await two.read(deletion!)).toBeNull();

    await two.restore([deleted!]);
    await exchange(devices);
    expect(laptop.vault.text("a.md")).toBe("note");
    expect(one.deletedFiles()).toEqual([]);
    expect(one.fileHistory("a.md")[0]).toMatchObject({
      kind: "restored",
      device: "Phone",
    });
    await finish(devices);
  });

  test("a restoration first keeps what was written since", async () => {
    const devices = await pair({ "a.md": "first" });
    const { laptop, one } = devices;
    laptop.vault.put("a.md", "second");
    await exchange(devices);
    const [, first] = one.fileHistory("a.md");
    laptop.vault.put("a.md", "not sent yet");
    await one.restore([first!]);
    expect(laptop.vault.text("a.md")).toBe("first");
    const [restored, before] = one.fileHistory("a.md");
    expect(restored!.kind).toBe("restored");
    expect(text(await one.read(before!))).toBe("not sent yet");
    await exchange(devices);
    await finish(devices);
  });

  test("a copy of an old version is a new file for both devices", async () => {
    const devices = await pair({ "a.md": "first" });
    const { laptop, phone, one } = devices;
    laptop.vault.put("a.md", "second");
    await exchange(devices);
    const [, first] = one.fileHistory("a.md");
    const path = await one.saveCopy(first!);
    const other = await one.saveCopy(first!);
    expect(other).not.toBe(path);
    await exchange(devices);
    expect(phone.vault.text(path)).toBe("first");
    expect(one.fileHistory(path)).toHaveLength(1);
    await finish(devices);
  });
});

describe("the conflicts through two devices", () => {
  /**
   * Write the same line on both devices without network, then exchange.
   *
   * @returns The devices, with one conflict.
   */
  async function conflict(): Promise<Pair> {
    const devices = await pair({ "a.md": "line\n" });
    devices.laptop.vault.put("a.md", "from the laptop\n");
    devices.timers.pass(1_000);
    devices.phone.vault.put("a.md", "from the phone\n");
    await exchange(devices);
    return devices;
  }

  test("both devices show the same conflict, and only one of them says it", async () => {
    const devices = await conflict();
    const { laptop, phone, one, two } = devices;
    const [open] = one.conflicts();
    expect(one.conflicts()).toHaveLength(1);
    expect(two.conflicts()).toEqual(one.conflicts());
    expect(one.status().conflicts).toBe(1);
    expect(open).toMatchObject({ originalPath: "a.md" });
    expect(open!.copyPath).toMatch(/^a \(conflict .*\)\.md$/);
    const texts = ["a.md", open!.copyPath].map((path) =>
      phone.vault.text(path),
    );
    expect(texts.sort()).toEqual(["from the laptop\n", "from the phone\n"]);
    const notices = [...laptop.notices, ...phone.notices];
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(open!.copyPath);
    await finish(devices);
  });

  for (const [action, check] of [
    [
      "keep-current",
      (current: string, other: string) => [current, null, other] as const,
    ],
    [
      "take-other",
      (current: string, other: string) => [other, null, current] as const,
    ],
    [
      "keep-both",
      (current: string, other: string) => [current, other, null] as const,
    ],
  ] as const) {
    test(`${action}: the choice reaches the other device, and nothing is lost`, async () => {
      const devices = await conflict();
      const { laptop, phone, one, two } = devices;
      const [open] = two.conflicts();
      const current = phone.vault.text("a.md")!;
      const other = phone.vault.text(open!.copyPath)!;
      const [file, copy, gone] = check(current, other);
      await two.resolve([open!.copy], action);
      await exchange(devices);
      for (const device of [laptop, phone]) {
        expect(device.vault.text("a.md")).toBe(file);
        expect(device.vault.text(open!.copyPath)).toBe(copy);
      }
      expect(one.conflicts()).toEqual([]);
      expect(two.conflicts()).toEqual([]);
      if (gone !== null) {
        const texts = [];
        for (const app of [one, two]) {
          for (const version of [
            ...app.fileHistory("a.md"),
            ...app.fileHistory(open!.copyPath),
          ]) {
            texts.push(text(await app.read(version)));
          }
        }
        expect(texts).toContain(gone);
      }
      await finish(devices);
    });
  }

  test("the same conflict settled differently on both devices ends", async () => {
    const devices = await conflict();
    const { one, two } = devices;
    const [open] = one.conflicts();
    await Promise.all([
      one.resolve([open!.copy], "keep-current"),
      two.resolve([open!.copy], "take-other"),
    ]);
    await exchange(devices);
    expect(one.conflicts()).toEqual(two.conflicts());
    expect(one.status().activity.kind).toBe("synced");
    await finish(devices);
  });
});
