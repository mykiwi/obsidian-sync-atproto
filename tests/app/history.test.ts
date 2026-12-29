import { describe, expect, test } from "vitest";
import type { App } from "../../src/core/app/app.js";
import { contentHash } from "../../src/core/format/commit.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import {
  createVault,
  FakeAccount,
  FakePlatform,
  joinVault,
  launch,
  settle,
  Timers,
} from "../helpers/fake-platform.js";
import { loseLog } from "../helpers/journal.js";
import { Random } from "../helpers/random.js";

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
async function pair(files: Record<string, string | Uint8Array>): Promise<Pair> {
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

  test("both devices measure the same storage", async () => {
    const devices = await pair({ "a.md": "first", "Folder/b.md": "stays" });
    const { laptop, one, two } = devices;
    const before = one.storage()!;
    expect(one.storage()).toBe(before);
    laptop.vault.put("a.md", "second");
    await exchange(devices);
    const { root, versionsOf } = one.storage()!;
    expect(root).toMatchObject({ files: 2, versions: 3 });
    expect(two.storage()!.root).toEqual(root);
    const [version] = one.fileHistory("a.md");
    expect(versionsOf(version!.file)).toMatchObject([
      { ...version, part: "current" },
      { part: "old", size: 5 },
    ]);
    await finish(devices);
  });

  test("a content that the server lost takes nothing anymore", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("photo.png", new Random(1).bytes(700_000));
    const { app } = await createVault(platform);
    const server = [...account.vaults.values()][0]!;
    const [old] = (await server.connect().listBlobs()).items;
    platform.vault.put("photo.png", new Random(2).bytes(500_000));
    await settle(app, platform.timers);
    const before = app.storage()!;
    expect(before.root.size.old).toBeGreaterThan(700_000);

    // No device has the old content anymore, so nothing sends it again.
    server.dropBlob(old!, false);
    await loseLog(server);
    await settle(app, platform.timers);
    const after = app.storage()!;
    expect(after.root.size.old).toBeLessThan(1000);
    expect(after.root.size.current).toBe(before.root.size.current);
    const [version] = app.fileHistory("photo.png");
    expect(after.versionsOf(version!.file)).toHaveLength(2);
    await app.stop();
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

  test("a copy of a large version is written piece by piece", async () => {
    const film = new Uint8Array(9 * 1024 * 1024).fill(7);
    const devices = await pair({ "film.mkv": film });
    const { laptop, one } = devices;
    laptop.vault.put("film.mkv", "cut");
    await exchange(devices);
    const [, first] = one.fileHistory("film.mkv");
    laptop.vault.write = () => Promise.reject(new Error("held as a whole"));
    const path = await one.saveCopy(first!);
    expect(await contentHash(laptop.vault.bytes(path)!)).toBe(first!.hash);
    expect(laptop.vault.dateOf(path)).toBe(first!.at);
    expect(await laptop.vault.partials.list()).toEqual([]);
  });

  test("a large version that is still on its way is not announced as back", async () => {
    const film = new Uint8Array(9 * 1024 * 1024).fill(7);
    const devices = await pair({ "film.mkv": film });
    const { laptop, one, account, timers } = devices;
    laptop.vault.put("film.mkv", "cut");
    await exchange(devices);
    const [, first] = one.fileHistory("film.mkv");
    account.hook = ({ method, when }) => {
      if (method === "getBlob" && when === "after") {
        timers.time += 61_000;
      }
    };
    expect(await one.restore([first!])).toBe("later");
    expect(laptop.vault.text("film.mkv")).toBe("cut");
    account.hook = undefined;
    await exchange(devices);
    expect(laptop.vault.bytes("film.mkv")!.length).toBe(film.length);
    await finish(devices);
  });
});

describe("an order that cannot be carried out", () => {
  /**
   * Delete a note whose content the server then loses.
   *
   * @returns A device where `gone.md` cannot come back, and `fine.md` can.
   */
  async function lost(): Promise<{ platform: FakePlatform; app: App }> {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("note.md", "stays");
    const { app } = await createVault(platform);
    const [server] = account.vaults.values();
    const keys = async () =>
      (await server!.connect().listKeys("pack")).items.map(({ key }) => key);
    const before = await keys();
    platform.vault.put("gone.md", "the lost text");
    await settle(app, platform.timers);
    const [pack] = (await keys()).filter((key) => !before.includes(key));
    platform.vault.put("fine.md", "the kept text");
    await settle(app, platform.timers);
    platform.vault.delete("gone.md");
    platform.vault.delete("fine.md");
    await settle(app, platform.timers);
    server!.deleteRecord("pack", pack!);
    return { platform, app };
  }

  test("a restoration without its content says so", async () => {
    const { platform, app } = await lost();
    const gone = app.deletedFiles().find(({ path }) => path === "gone.md")!;
    await expect(app.restore([gone])).rejects.toThrow(
      "This could not be done for “gone.md”. The server does not have its content.",
    );
    expect(platform.vault.text("gone.md")).toBeNull();
    expect(app.status().requests).toBe(0);
    await app.stop();
  });

  test("the other files of a restoration come back", async () => {
    const { platform, app } = await lost();
    await expect(app.restore(app.deletedFiles())).rejects.toThrow(
      "This could not be done for 1 of 2 files. The first one is “gone.md”. The server does not have its content.",
    );
    expect(platform.vault.text("fine.md")).toBe("the kept text");
    expect(platform.vault.text("gone.md")).toBeNull();
    await app.stop();
  });

  test("a restoration that the server refuses is not announced as done", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("a.md", "first");
    const { app } = await createVault(platform);
    platform.vault.put("a.md", "second");
    await settle(app, platform.timers);
    const [, first] = app.fileHistory("a.md");
    account.hook = ({ method, when }) => {
      if (method === "applyWrites" && when === "before") {
        throw new RemoteError("request", "InvalidRequest");
      }
    };
    await expect(app.restore([first!])).rejects.toThrow(
      "The server refused it.",
    );
    expect(platform.vault.text("a.md")).toBe("second");
    account.hook = undefined;
    expect(await app.restore([first!])).toBe("done");
    expect(platform.vault.text("a.md")).toBe("first");
    await app.stop();
  });

  test("a restoration that the disk refuses is not announced as done", async () => {
    const platform = new FakePlatform(new FakeAccount());
    platform.vault.put("a.md", "first");
    const { app } = await createVault(platform);
    platform.vault.put("a.md", "second");
    await settle(app, platform.timers);
    const [, first] = app.fileHistory("a.md");
    platform.vault.faults.set("a.md", "write");
    await expect(app.restore([first!])).rejects.toThrow(
      "It could not be written.",
    );
    expect(platform.vault.text("a.md")).toBe("second");
    await app.stop();
  });

  test("a restoration without network waits, and says no more", async () => {
    const { platform, app } = await lost();
    const { account } = platform.gateway;
    const fine = app.deletedFiles().find(({ path }) => path === "fine.md")!;
    account.offline = true;
    expect(await app.restore([fine])).toBe("later");
    account.offline = false;
    await settle(app, platform.timers);
    expect(platform.vault.text("fine.md")).toBe("the kept text");
    await app.stop();
  });

  test("the removal of a file without content is done at once", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("a.md", "text");
    const { app: first, recoveryKey } = await createVault(platform);
    await first.stop();
    const [server] = account.vaults.values();
    const { items } = await server!.connect().listKeys("pack");
    for (const { key } of items) {
      server!.deleteRecord("pack", key);
    }
    const phone = new FakePlatform(account, { name: "Phone" });
    const { app } = await joinVault(phone, recoveryKey);
    const [problem] = app.problems();
    expect(problem).toMatchObject({ code: "content-missing", path: "a.md" });
    expect(await app.removeFile(problem!.subject)).toBe("done");
    expect(app.deletedFiles()).toHaveLength(1);
    await app.stop();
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

  test("the other version is shown as the file will be, then written so", async () => {
    const devices = await pair({ "a.md": "[ ] tea\n\nline\n" });
    const { laptop, phone, one, two, timers } = devices;
    laptop.vault.put("a.md", "[ ] tea\n\nfrom the laptop\n");
    timers.pass(1_000);
    phone.vault.put("a.md", "[x] tea\n\nfrom the phone\n");
    await exchange(devices);
    const [open] = two.conflicts();
    const wanted = phone.vault.text("a.md")!.includes("laptop")
      ? "[x] tea\n\nfrom the phone\n"
      : "[x] tea\n\nfrom the laptop\n";
    for (const app of [one, two]) {
      const other = await app.otherVersion(open!);
      expect(other!.isExact).toBe(true);
      expect(text(other!.bytes)).toBe(wanted);
    }
    await two.resolve([open!.copy], "take-other");
    await exchange(devices);
    expect(laptop.vault.text("a.md")).toBe(wanted);
    expect(phone.vault.text("a.md")).toBe(wanted);
    await finish(devices);
  });

  test("an answer about a copy that changed since is not announced as done", async () => {
    const devices = await conflict();
    const { phone, two } = devices;
    const [open] = two.conflicts();
    phone.vault.put(open!.copyPath, "still being written\n");
    await expect(two.resolve([open!.copy], "keep-current")).rejects.toThrow(
      `This could not be done for “${open!.copyPath}”. This conflict copy changed after your answer`,
    );
    expect(phone.vault.text(open!.copyPath)).toBe("still being written\n");
    await exchange(devices);
    await finish(devices);
  });

  for (const action of ["keep-current", "take-other", "keep-both"] as const) {
    test(`${action}: an answer that is carried out is announced as done`, async () => {
      const devices = await conflict();
      const { two } = devices;
      const [open] = two.conflicts();
      expect(await two.resolve([open!.copy], action)).toBe("done");
      await exchange(devices);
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
