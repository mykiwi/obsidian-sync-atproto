import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { openVaultKeys } from "../../src/core/crypto/keys.js";
import {
  type Change,
  commitKey,
  sealCommit,
} from "../../src/core/format/commit.js";
import { sealPack } from "../../src/core/format/pack.js";
import type { FileGraph } from "../../src/core/history/graph.js";
import { Clock, Device } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import { Random } from "../helpers/random.js";
import { seedKeyring } from "../helpers/seed.js";
import { hashOf } from "./model.js";

/**
 * The number of notes in the vault.
 */
const FILES = 20_000;

/**
 * The number of versions in the journal, all files together.
 */
const VERSIONS = 50_000;

/**
 * The number of changes in each commit of the journal.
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
 * The device whose work is counted.
 */
let laptop: Device;

/**
 * The device that receives.
 */
let phone: Device;

/**
 * Get the path of a note.
 *
 * @param file The number of the note.
 * @returns The path, a hundred notes by folder.
 */
function pathOf(file: number): string {
  return `folder ${Math.floor(file / 100)}/note ${file}.md`;
}

/**
 * Get the content of a version of a note.
 *
 * @param file The number of the note.
 * @param version The number of the version, from 0.
 * @returns The bytes.
 */
function contentOf(file: number, version: number): Uint8Array {
  return new TextEncoder().encode(`# Note ${file}\n\nversion ${version}\n`);
}

/**
 * Write a long journal, as months of use leave it.
 */
async function fillServer(): Promise<void> {
  const keys = await openVaultKeys(new Uint8Array(32).fill(7));
  const random = new Random(1);
  const remote = server.connect();
  const ids = Array.from({ length: FILES }, () => random.hex(32));
  const last: string[] = [];
  const start = clock.now() - 1_000_000_000;
  for (let from = 0; from < VERSIONS; from += BY_COMMIT) {
    const at = start + from;
    const key = commitKey(at, random.bytes(8));
    const packId = random.hex(32);
    const parts: number[] = [];
    const changes: Change[] = [];
    for (let number = from; number < from + BY_COMMIT; number++) {
      const file = number % FILES;
      const content = contentOf(file, Math.floor(number / FILES));
      changes.push({
        file: ids[file]!,
        parents: last[file] === undefined ? [] : [last[file]],
        path: pathOf(file),
        hash: hashOf(content),
        size: content.length,
        chunks: [[packId, parts.length, content.length]],
        origin: "edit",
      });
      last[file] = key;
      parts.push(...content);
    }
    const body = {
      v: 1 as const,
      at,
      device: { id: "0".repeat(16), name: "Old" },
      changes,
    };
    await remote.applyWrites([
      {
        collection: "pack",
        key: packId,
        data: await sealPack(
          keys.contentBits,
          packId,
          Uint8Array.from(parts),
          true,
          "record",
        ),
      },
      {
        collection: "commit",
        key,
        body: await sealCommit(keys.metaBits, key, body),
        blobs: [],
      },
    ]);
  }
}

/**
 * Start a device whose disk already has every note.
 *
 * @param name The name of the device.
 * @param seed The number that makes it repeatable.
 * @returns The device, once it rests.
 */
async function startFull(name: string, seed: number): Promise<Device> {
  const device = await Device.start(server, clock, { name, seed });
  for (let file = 0; file < FILES; file++) {
    const versions = Math.ceil((VERSIONS - file) / FILES);
    device.vault.put(
      pathOf(file),
      contentOf(file, versions - 1),
      clock.now() - 60_000,
    );
  }
  expect(await device.sync()).toMatchObject({ outcome: { kind: "done" } });
  return device;
}

/**
 * What one cycle cost.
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

  /**
   * The number of contents that were hashed.
   */
  hashes: number;

  /**
   * The number of files whose history was read again.
   */
  histories: number;
}

/**
 * Count what a device does during one cycle.
 *
 * @param device The device to run.
 * @returns The number of operations of each kind.
 */
async function costOf(device: Device): Promise<Cost> {
  const { journal } = device.engine.state;
  const before = new Map<string, FileGraph | undefined>();
  for (const file of journal.fileIds()) {
    before.set(file, journal.graph(file));
  }
  const cost: Cost = { remote: {}, vault: {}, hashes: 0, histories: 0 };
  device.hook = ({ method, when }, side) => {
    if (when === "before") {
      cost[side][method] = (cost[side][method] ?? 0) + 1;
    }
  };
  const digest = vi.spyOn(crypto.subtle, "digest");
  const report = await device.cycle();
  cost.hashes = digest.mock.calls.length;
  device.hook = undefined;
  expect(report).toMatchObject({ outcome: { kind: "done" }, again: false });
  for (const [file, graph] of before) {
    cost.histories += journal.graph(file) === graph ? 0 : 1;
  }
  return cost;
}

describe("a vault of 20,000 files and 50,000 versions", () => {
  beforeAll(async () => {
    await seedKeyring(server);
    await fillServer();
    laptop = await startFull("Laptop", 1);
    phone = await startFull("Phone", 2);
  }, 240_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("a device that already has the files sends and changes nothing", async () => {
    const { journal, index } = laptop.engine.state;
    expect(index.size).toBe(FILES);
    expect([...journal.fileIds()]).toHaveLength(FILES);
    expect(journal.commits.size).toBe(VERSIONS / BY_COMMIT);
    expect(laptop.vault.trash).toHaveLength(0);
  });

  test("a cycle without change asks for the head and lists the disk, nothing else", async () => {
    const cost = await costOf(laptop);
    expect(cost).toEqual({
      remote: { getHead: 1 },
      vault: { list: 1 },
      hashes: 0,
      histories: 0,
    });
  });

  test("one changed file costs one read of that file, and one request", async () => {
    laptop.vault.put(pathOf(1234), "# Note 1234\n\nchanged\n");
    clock.pass(5_000);
    const cost = await costOf(laptop);
    expect(cost.remote).toEqual({ getHead: 1, applyWrites: 1 });
    expect(cost.vault.list).toBe(1);
    expect(cost.vault.read).toBeLessThanOrEqual(2);
    expect(cost.vault.stat).toBeLessThanOrEqual(4);
    expect(cost.hashes).toBeGreaterThan(0);
    expect(cost.hashes).toBeLessThanOrEqual(4);
    expect(cost.histories).toBe(1);
  });

  test("receiving one changed file touches that file only", async () => {
    const cost = await costOf(phone);
    expect(phone.vault.text(pathOf(1234))).toBe("# Note 1234\n\nchanged\n");
    expect(cost.remote).toEqual({
      getHead: 1,
      listOps: 1,
      getCommit: 1,
      getPack: 1,
    });
    expect(cost.vault.list).toBe(1);
    expect(cost.vault.write).toBe(1);
    expect(cost.vault.read ?? 0).toBeLessThanOrEqual(2);
    expect(cost.hashes).toBeGreaterThan(0);
    expect(cost.hashes).toBeLessThanOrEqual(4);
    expect(cost.histories).toBe(1);
  });
});
