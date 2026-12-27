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
import { newId } from "../helpers/journal.js";
import { type Account, startPds } from "../helpers/local-pds.js";
import { Random } from "../helpers/random.js";
import { fileAt, textsOf } from "../helpers/scenes.js";
import { expectRest, type Line, newAccount, PdsVault } from "./kit.js";

/**
 * The local network, whose server counts the requests as a real one does.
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
  network = await startPds({ rateLimits: true });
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

describe("a vault of more than a thousand files", () => {
  test("is received by a device that has some of them already, with few requests and no pause", async () => {
    for (let i = 0; i < 1_200; i++) {
      laptop.vault.put(`${i % 30}/${i}.md`, `# Note ${i}\n\n${i * 7919}\n`);
    }
    laptop.vault.put("video.mp4", new Random(5).bytes(3_000_000));
    expect((await laptop.sync()).outcome).toEqual({ kind: "done" });
    for (let i = 0; i < 100; i++) {
      phone.vault.put(`${i % 30}/${i}.md`, `# Note ${i}\n\n${i * 7919}\n`);
    }
    phone.vault.put("0/600.md", "other text");
    phone.vault.put("phone.md", "only here");
    const rev = (await vault.owner.getHead())!.rev;
    expect((await phone.sync()).outcome).toEqual({ kind: "done" });
    const { applyWrites, ...reads } = countBy(line.take());
    expect(applyWrites).toBe(1);
    const [commits, packs, blobs] = [
      await vault.records("commit"),
      await vault.records("pack"),
      (await vault.owner.listBlobs()).items,
    ];
    // One page of commits, one check, and each content once.
    expect(reads.getRecord ?? 0).toBeLessThanOrEqual(packs.size);
    expect(reads.getBlob ?? 0).toBeLessThanOrEqual(blobs.length);
    expect(
      Object.values(reads).reduce((total, count) => total + count, 0),
    ).toBeLessThan(25);
    expect(commits.size).toBeLessThan(8);
    expect((await vault.owner.getHead())!.rev).not.toBe(rev);
    await settle([laptop, phone], 1);
    expect(laptop.paths()).toHaveLength(1_203);
    expect(phone.vault.text("0/600.md")).toBe(`# Note 600\n\n${600 * 7919}\n`);
    expect(Object.values(textsOf(laptop))).toContain("other text");
    await expectRest(vault, [laptop, phone]);
  });

  test("is not sent again by a device that lost its local state", async () => {
    for (let i = 0; i < 1_050; i++) {
      laptop.vault.put(`${i % 30}/${i}.md`, `# Note ${i}\n`);
    }
    await laptop.sync();
    const file = fileAt(laptop, "0/0.md");
    const head = await vault.owner.getHead();
    await laptop.forget();
    expect((await laptop.sync()).outcome).toEqual({ kind: "done" });
    expect(await vault.owner.getHead()).toEqual(head);
    expect(laptop.paths()).toHaveLength(1_050);
    expect(fileAt(laptop, "0/0.md")).toBe(file);
    expect(laptop.vault.trash).toEqual([]);
  });
});

describe("a server that counts the writes", () => {
  test("pauses the sends of a device, which still receives, and loses nothing", async () => {
    const other = await newAccount(network);
    vault = await PdsVault.create(network, other);
    ({ device: laptop, line } = await vault.device(clock, {
      name: "Laptop",
      seed: 1,
    }));
    ({ device: phone } = await vault.device(clock, { name: "Phone", seed: 2 }));
    phone.vault.put("phone.md", "from the phone");
    await phone.sync();
    const junk = (count: number): Promise<string[]> =>
      vault.owner.applyWrites(
        Array.from({ length: count }, () => ({
          collection: "pack" as const,
          key: newId(),
          data: new Uint8Array(1),
        })),
      );
    // An hour allows 5,000 points, and a creation costs 3 of them.
    for (let batch = 0; batch < 8; batch++) {
      await junk(200);
    }
    await junk(62);
    laptop.vault.put("laptop.md", "from the laptop");
    const pause = { kind: "waiting", budget: "writes" };
    expect((await laptop.cycle()).outcome).toMatchObject(pause);
    expect(textsOf(laptop)).toEqual({
      "laptop.md": "from the laptop",
      "phone.md": "from the phone",
    });
    line.take();
    expect((await laptop.cycle()).outcome).toMatchObject(pause);
    expect(line.take()).not.toContain("applyWrites");
    expect((await vault.records("commit")).size).toBe(1);
    expect(laptop.engine.state.get("pending")?.items).toHaveLength(1);
  });
});
