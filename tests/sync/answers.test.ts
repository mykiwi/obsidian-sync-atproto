import { beforeEach, describe, expect, test } from "vitest";
import { openConflicts } from "../../src/core/history/view.js";
import type { OpenConflict } from "../../src/core/contracts.js";
import { commitKey } from "../../src/core/format/commit.js";
import {
  entryAt,
  forgeCommit,
  forgeContent,
  listPacks,
  newId,
  problemsOf,
  versionsOn,
} from "../helpers/journal.js";
import { race, textsOf } from "../helpers/scenes.js";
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
 * Create a conflict between the two devices.
 *
 * @returns The conflict, as the laptop shows it.
 */
async function conflict(): Promise<OpenConflict> {
  laptop.vault.put("p.bin", "base");
  await settle([laptop, phone]);
  laptop.vault.put("p.bin", "laptop");
  phone.vault.put("p.bin", "phone");
  await race(laptop, phone);
  await settle([laptop, phone]);
  return openConflicts(laptop.engine.state.journal)[0]!;
}

describe("an answer to a conflict", () => {
  test("replaces the previous one, and is shown until it is carried out", async () => {
    const { answer, commit, copy } = await conflict();
    expect(answer).toBeNull();
    const { engine } = laptop;
    await engine.request({ kind: "resolve", copy, action: "take-other" });
    await engine.request({ kind: "resolve", copy, action: "keep-current" });
    const { journal, requests } = engine.state;
    expect([...requests.values()]).toMatchObject([{ seen: commit }]);
    expect(openConflicts(journal, requests.values())[0]!.answer).toBe(
      "keep-current",
    );
    const original = laptop.vault.text("p.bin");
    await settle([laptop, phone]);
    expect(textsOf(laptop)).toEqual({ "p.bin": original });
    expect(textsOf(phone)).toEqual({ "p.bin": original });
  });

  for (const where of ["here", "elsewhere"]) {
    test(`never deletes a copy edited ${where} since`, async () => {
      const { copy, copyPath } = await conflict();
      const author = where === "here" ? laptop : phone;
      if (where === "elsewhere") {
        phone.vault.put(copyPath, "a long work in the copy");
        await phone.sync();
      }
      await laptop.engine.request({
        kind: "resolve",
        copy,
        action: "keep-current",
      });
      author.vault.put(copyPath, "a long work in the copy");
      await settle([laptop, phone]);
      expect(laptop.vault.text(copyPath)).toBe("a long work in the copy");
      expect(phone.vault.text(copyPath)).toBe("a long work in the copy");
      expect(laptop.engine.state.requests.size).toBe(0);
    });
  }

  test("never deletes a copy that another device renamed since", async () => {
    const { copy, copyPath } = await conflict();
    phone.vault.rename(copyPath, "kept.bin");
    await phone.sync();
    await laptop.engine.request({
      kind: "resolve",
      copy,
      action: "keep-current",
    });
    await settle([laptop, phone]);
    expect(laptop.paths()).toEqual(["kept.bin", "p.bin"]);
    expect(phone.paths()).toEqual(["kept.bin", "p.bin"]);
  });
});

describe("a restoration", () => {
  test("replaces the previous one of the same file", async () => {
    const commits: string[] = [];
    let file = "";
    for (const text of ["one", "two", "three"]) {
      laptop.vault.put("n.md", text);
      await laptop.sync();
      const entry = (await entryAt(laptop, "n.md"))!;
      file = entry.file;
      commits.push(entry.base!);
    }
    for (const commit of commits.slice(0, 2)) {
      await laptop.engine.request({ kind: "restore", file, commit });
    }
    expect(laptop.engine.state.requests.size).toBe(1);
    await laptop.sync();
    expect(laptop.vault.text("n.md")).toBe("two");
  });
});

describe("a file removed from the vault", () => {
  test("leaves every device, and only once", async () => {
    laptop.vault.put("n.md", "x");
    laptop.vault.put("k.md", "k");
    await settle([laptop, phone]);
    const { file } = (await entryAt(laptop, "n.md"))!;
    await laptop.engine.request({ kind: "remove", file });
    await settle([laptop, phone]);
    expect(laptop.paths()).toEqual(["k.md"]);
    expect(phone.paths()).toEqual(["k.md"]);
    const { writes } = server;
    await laptop.engine.request({ kind: "remove", file });
    await laptop.sync();
    expect(server.writes).toBe(writes);
    expect(laptop.engine.state.requests.size).toBe(0);
  });

  test("can be one whose content is lost", async () => {
    laptop.vault.put("n.md", "x");
    await laptop.sync();
    const { file } = (await entryAt(laptop, "n.md"))!;
    server.dropRecord("pack", (await listPacks(server))[0]!);
    await phone.sync();
    expect(await problemsOf(phone)).toEqual({ "n.md": "content-missing" });
    await phone.engine.request({ kind: "remove", file });
    await phone.sync();
    expect(await problemsOf(phone)).toEqual({});
    await settle([laptop, phone]);
    expect(laptop.paths()).toEqual([]);
  });

  test("can be one that never had a valid path", async () => {
    const evil = await forgeContent(server, "evil");
    const file = newId();
    await forgeCommit(server, clock.time, [
      { file, parents: [], path: "../evil.md", ...evil.fields },
    ]);
    await phone.sync();
    expect(Object.values(await problemsOf(phone))).toEqual(["change-invalid"]);
    await phone.engine.request({ kind: "remove", file });
    await phone.sync();
    expect(await problemsOf(phone)).toEqual({});
  });

  test("can be one whose history has a hole", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const { file } = (await entryAt(phone, "a.md"))!;
    const content = await forgeContent(server, "after the hole");
    const unknown = commitKey(clock.time - 1000, new Uint8Array(8).fill(9));
    await forgeCommit(server, clock.time, [
      { file, parents: [unknown], path: "a.md", ...content.fields },
    ]);
    await phone.sync();
    expect(await problemsOf(phone)).toEqual({ "a.md": "history-incomplete" });
    await phone.engine.request({ kind: "remove", file });
    await settle([phone, laptop]);
    expect(await problemsOf(phone)).toEqual({});
    expect([phone.paths(), laptop.paths()]).toEqual([[], []]);
  });

  test("keeps in the history what was typed and not sent", async () => {
    laptop.vault.put("a.md", "one");
    await laptop.sync();
    const { file } = (await entryAt(laptop, "a.md"))!;
    laptop.vault.put("a.md", "typed");
    await laptop.engine.request({ kind: "remove", file });
    await laptop.sync();
    expect(laptop.paths()).toEqual([]);
    const versions = await versionsOn(server);
    expect(versions).toHaveLength(3);
    expect(await laptop.engine.content(versions[1]!.hash!)).toEqual(
      new TextEncoder().encode("typed"),
    );
  });

  test("never takes what was typed after its refused version", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    const { base, file } = (await entryAt(phone, "a.md"))!;
    const evil = await forgeContent(server, "evil");
    await forgeCommit(server, clock.time, [
      { file, parents: [base!], path: "../evil.md", ...evil.fields },
    ]);
    await phone.sync();
    phone.vault.put("a.md", "typed on the frozen file");
    await phone.sync();
    expect(await problemsOf(phone)).toEqual({ "a.md": "change-invalid" });
    await phone.engine.request({ kind: "remove", file });
    await phone.sync();
    await settle([phone, laptop]);
    const all = { "a.md": "typed on the frozen file" };
    expect(textsOf(phone)).toEqual(all);
    expect(textsOf(laptop)).toEqual(all);
  });
});
