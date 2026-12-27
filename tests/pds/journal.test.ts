import type { TestNetworkNoAppView } from "@atproto/dev-env";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import type { RemoteWrite } from "../../src/core/contracts.js";
import {
  type Change,
  commitKey,
  sealCommit,
} from "../../src/core/format/commit.js";
import { sealPack } from "../../src/core/format/pack.js";
import { Clock, type Device } from "../helpers/device.js";
import { newId, vaultKeys } from "../helpers/journal.js";
import { type Account, startPds } from "../helpers/local-pds.js";
import { Random } from "../helpers/random.js";
import { hashOf } from "../helpers/story.js";
import {
  digestOf,
  expectRest,
  type Line,
  newAccount,
  PdsVault,
} from "./kit.js";

/**
 * The local network.
 */
let network: TestNetworkNoAppView;

/**
 * The account that the devices share.
 */
let account: Account;

/**
 * The time that the devices share.
 */
let clock: Clock;

/**
 * The vault of the test.
 */
let vault: PdsVault;

/**
 * The device that has the files.
 */
let laptop: Device;

/**
 * The device that joins the vault.
 */
let phone: Device;

/**
 * The requests of the device that joins.
 */
let line: Line;

beforeAll(async () => {
  network = await startPds();
  account = await newAccount(network);
});

afterAll(() => network.close());

beforeEach(async () => {
  clock = new Clock();
  vault = await PdsVault.create(network, account);
  ({ device: laptop } = await vault.device(clock, { name: "Laptop", seed: 1 }));
  ({ device: phone, line } = await vault.device(clock, {
    name: "Phone",
    seed: 2,
  }));
});

/**
 * Count the requests by name.
 *
 * @param names The names of the requests.
 * @returns The number of requests of each name.
 */
function countBy(names: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const name of names) {
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

/**
 * Write a long journal without any device, one change by commit.
 *
 * @param from The number of the first commit.
 * @param to The number after the last commit.
 */
async function writeCommits(from: number, to: number): Promise<void> {
  const { contentBits, metaBits } = await vaultKeys();
  for (let start = from; start < to; start += 100) {
    const writes: RemoteWrite[] = [];
    for (let i = start; i < Math.min(to, start + 100); i++) {
      const at = clock.now() - 10_000_000 + i;
      const key = commitKey(at, new Random(i).bytes(8));
      const bytes = new TextEncoder().encode(`note ${i}\n`);
      const packId = newId();
      const change: Change = {
        file: newId(),
        parents: [],
        path: `${i % 10}/${i}.md`,
        hash: hashOf(bytes),
        size: bytes.length,
        chunks: [[packId, 0, bytes.length]],
      };
      writes.push(
        {
          collection: "pack",
          key: packId,
          data: await sealPack(contentBits, packId, bytes, true, "record"),
        },
        {
          collection: "commit",
          key,
          body: await sealCommit(metaBits, key, {
            v: 1,
            device: { id: "0".repeat(16), name: "Tablet" },
            at,
            changes: [change],
          }),
          blobs: [],
        },
      );
    }
    await vault.owner.applyWrites(writes);
  }
}

describe("a long journal", () => {
  test("arrives whole when it takes more than one page of operations", async () => {
    await phone.sync();
    await writeCommits(0, 520);
    line.take();
    expect((await phone.sync()).outcome).toEqual({ kind: "done" });
    const counts = countBy(line.take());
    expect(counts.listRepoOps).toBe(2);
    expect(counts.listRecords).toBe(26);
    expect(counts.getRecord).toBe(520);
    expect(phone.paths()).toHaveLength(520);
    expect(phone.vault.text("9/519.md")).toBe("note 519\n");
    expect(digestOf(phone)).toBe((await vault.owner.getHead())!.data);
    await writeCommits(520, 530);
    await phone.sync();
    expect(countBy(line.take())).toMatchObject({ listRepoOps: 1 });
    expect(phone.paths()).toHaveLength(530);
    await expectRest(vault, [phone]);
  });

  test("is read again from where it stopped when the app dies in the middle of the first reading", async () => {
    await writeCommits(0, 210);
    let left = 5;
    phone.hook = ({ method, when }) => {
      if (method === "listCommits" && when === "before") {
        left -= 1;
        if (left === 0) {
          throw new Error("The app was killed.");
        }
      }
    };
    await expect(phone.cycle()).rejects.toThrow("killed");
    phone.hook = undefined;
    // Another device writes before the reading goes on.
    laptop.vault.put("later.md", "written meanwhile");
    await laptop.sync();
    await phone.restart();
    line.take();
    await phone.sync();
    // Four pages of commits out of eleven are known, and three lists of keys
    // compare everything at the end.
    expect(countBy(line.take()).listRecords).toBe(7 + 3);
    expect(phone.paths()).toHaveLength(211);
    expect(phone.vault.text("later.md")).toBe("written meanwhile");
    await expectRest(vault, [laptop, phone]);
  });
});
