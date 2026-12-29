import { beforeAll, describe, expect, test } from "vitest";
import type { MirrorCommit } from "../../src/core/contracts.js";
import {
  type Change,
  commitKey,
  sealCommit,
} from "../../src/core/format/commit.js";
import { sealPack } from "../../src/core/format/pack.js";
import { Clock, Device } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import { newId, vaultKeys } from "../helpers/journal.js";
import { Random } from "../helpers/random.js";
import { seedKeyring } from "../helpers/seed.js";
import { hashOf } from "../helpers/story.js";

/**
 * The number of notes in the vault.
 */
const FILES = 20_000;

/**
 * The number of versions in the journal, all notes together.
 */
const VERSIONS = 50_000;

/**
 * The number of changes in a commit of the other device.
 */
const BY_COMMIT = 500;

/**
 * The time that every device shares.
 */
const clock = new Clock();

/**
 * The server of the vault.
 */
const server = new FakeServer({ now: clock.now });

/**
 * The device that sends all the notes.
 */
let laptop: Device;

/**
 * What the first send cost.
 */
let firstSend: Cost;

/**
 * Get the path of a note.
 *
 * @param note The number of the note.
 * @returns The path, a hundred notes by folder.
 */
function pathOf(note: number): string {
  return `folder ${Math.floor(note / 100)}/note ${note}.md`;
}

/**
 * Get the content of a version of a note.
 *
 * @param note The number of the note.
 * @param version The number of the version, from 0.
 * @returns The text, about as long as a short note.
 */
function textOf(note: number, version: number): string {
  return `# Note ${note}\n\nversion ${version}\n${"word ".repeat(30)}\n`;
}

/**
 * What some work cost.
 */
interface Cost {
  /**
   * The requests, by method.
   */
  remote: Record<string, number>;

  /**
   * The operations on the disk, by method.
   */
  vault: Record<string, number>;
}

/**
 * Count what a device does until it has nothing left to do.
 *
 * @param device The device to run.
 * @returns The number of operations of each kind.
 */
async function costOf(device: Device): Promise<Cost> {
  const cost: Cost = { remote: {}, vault: {} };
  device.hook = ({ method, when }, side) => {
    if (when === "before") {
      cost[side][method] = (cost[side][method] ?? 0) + 1;
    }
  };
  expect(await device.sync()).toMatchObject({ outcome: { kind: "done" } });
  device.hook = undefined;
  expect(device.engine.state.problems.size).toBe(0);
  return cost;
}

/**
 * Write the later versions of the notes, as another device did for months.
 *
 * @param commits The journal so far, which holds the first versions.
 */
async function writeLaterVersions(
  commits: Iterable<MirrorCommit>,
): Promise<void> {
  const { contentBits, metaBits } = await vaultKeys();
  const files = new Map<string, { file: string; last: string }>();
  for (const { key, body } of commits) {
    for (const { file, path } of body.changes) {
      files.set(path, { file, last: key });
    }
  }
  const random = new Random(9);
  const remote = server.connect();
  for (let from = FILES; from < VERSIONS; from += BY_COMMIT) {
    clock.pass(60_000);
    const at = clock.now();
    const key = commitKey(at, random.bytes(8));
    const packId = newId();
    const changes: Change[] = [];
    let content = "";
    for (let version = from; version < from + BY_COMMIT; version++) {
      const note = version % FILES;
      const path = pathOf(note);
      const known = files.get(path)!;
      const text = textOf(note, Math.floor(version / FILES));
      changes.push({
        file: known.file,
        parents: [known.last],
        path,
        hash: hashOf(text),
        size: text.length,
        mtime: at,
        chunks: [[packId, content.length, text.length]],
      });
      known.last = key;
      content += text;
    }
    const pack = new TextEncoder().encode(content);
    await remote.applyWrites([
      {
        collection: "pack",
        key: packId,
        data: await sealPack(contentBits, packId, pack, true, "record"),
      },
      {
        collection: "commit",
        key,
        body: await sealCommit(metaBits, key, {
          v: 1,
          at,
          device: { id: "0".repeat(16), name: "Desktop" },
          changes,
        }),
        blobs: [],
      },
    ]);
  }
}

/**
 * Check that a disk has the last version of every note.
 *
 * @param device The device to look at.
 *
 * @throws {Error} When a note is not the last one.
 */
function expectAllNotes(device: Device): void {
  const files = device.vault.snapshot();
  expect(files.size).toBe(FILES);
  for (let note = 0; note < FILES; note++) {
    const last = Math.ceil((VERSIONS - note) / FILES) - 1;
    if (files.get(pathOf(note)) !== hashOf(textOf(note, last))) {
      throw new Error(`Not the last version: ${pathOf(note)}`);
    }
  }
}

beforeAll(async () => {
  await seedKeyring(server);
  laptop = await Device.start(server, clock, { name: "Laptop", seed: 1 });
  for (let note = 0; note < FILES; note++) {
    laptop.vault.put(pathOf(note), textOf(note, 0));
  }
  firstSend = await costOf(laptop);
});

describe("20,000 notes and 50,000 versions", () => {
  test("leave a new device with hundreds of notes by request, each one read twice", () => {
    const { remote, vault } = firstSend;
    expect(laptop.engine.state.index.size).toBe(FILES);
    expect(remote.applyWrites).toBeLessThanOrEqual(FILES / 300);
    expect(remote.getCommit).toBeUndefined();
    expect(remote.getPack).toBeUndefined();
    // Once to know what the disk has, and once for the bytes that are sent.
    expect(vault.read).toBe(2 * FILES);
    expect(vault.write).toBeUndefined();
  });

  test("share a few blobs, which a server counts by day", () => {
    // A server accepts 1,000 of them a day, and other files need them.
    expect(firstSend.remote.uploadBlob ?? 0).toBeLessThanOrEqual(FILES / 1000);
  });

  test("arrive on the device that had the first versions, one download by pack", async () => {
    await writeLaterVersions(laptop.engine.state.journal.commits.values());
    const packs = (VERSIONS - FILES) / BY_COMMIT;
    const { remote, vault } = await costOf(laptop);
    expectAllNotes(laptop);
    // Only the packs of the last versions are needed.
    expect(remote.getPack).toBeLessThanOrEqual(packs);
    expect(remote.applyWrites).toBeUndefined();
    expect(remote.getCommit ?? 0).toBe(0);
    expect(remote.listCommits).toBeLessThanOrEqual(
      Math.ceil(laptop.engine.state.journal.commits.size / 20) + 1,
    );
    expect(vault.write).toBe(FILES);
    expect(vault.read ?? 0).toBe(0);
  });

  test("arrive on an empty device, which writes each note once and sends nothing", async () => {
    const phone = await Device.start(server, clock, { name: "Phone", seed: 2 });
    const { remote, vault } = await costOf(phone);
    expectAllNotes(phone);
    const { commits } = phone.engine.state.journal;
    const versions = [...commits.values()].reduce(
      (total, { body }) => total + body.changes.length,
      0,
    );
    expect(versions).toBe(VERSIONS);
    expect(remote.applyWrites).toBeUndefined();
    expect(remote.getPack).toBeLessThanOrEqual((VERSIONS - FILES) / BY_COMMIT);
    expect(remote.getBlob).toBeUndefined();
    expect(remote.listCommits).toBeLessThanOrEqual(
      Math.ceil(commits.size / 20) + 1,
    );
    expect(vault.write).toBe(FILES);
    expect(vault.list).toBe(1);
  });

  test("cost nothing more after a restart: a cycle asks for the head and lists the disk", async () => {
    await laptop.restart();
    expect(await costOf(laptop)).toEqual({
      remote: { getHead: 1 },
      // The last session may have left a large file half received.
      vault: { list: 1, "partials.list": 1 },
    });
  });

  test("are renamed by folder without reading, sending or writing any content", async () => {
    laptop.vault.rename("folder 7", "renamed");
    const { remote, vault } = await costOf(laptop);
    expect(remote).toEqual({ getHead: 1, applyWrites: 1 });
    expect(vault).toEqual({ list: 1 });
    expect(laptop.engine.state.index.size).toBe(FILES);
  });
});
