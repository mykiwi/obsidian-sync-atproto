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
import { Random } from "../helpers/random.js";
import { fileAt, textsOf } from "../helpers/scenes.js";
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

describe("a long time offline", () => {
  test("ends with everything of both devices, after hundreds of changes on each side", async () => {
    const random = new Random(11);
    for (let i = 0; i < 60; i++) {
      laptop.vault.put(`${i % 5}/${i}.md`, `${BASE}note ${i}\n`);
    }
    await settle([laptop, phone], 2);
    const files = new Map(
      laptop.paths().map((path) => [path, fileAt(laptop, path)]),
    );
    for (let day = 0; day < 65; day++) {
      const i = random.int(20);
      const path = `${i % 5}/${i}.md`;
      laptop.vault.put(path, `${laptop.vault.text(path)}laptop day ${day}\n`);
      laptop.vault.put(`journal/${day}.md`, `day ${day}`);
      await laptop.cycle();
      clock.pass(24 * 3_600_000);
    }
    for (let i = 0; i < 20; i++) {
      const path = `${i % 5}/${i}.md`;
      phone.vault.put(
        path,
        phone.vault.text(path)!.replace("# Title", `# Title of ${i}`),
      );
    }
    for (let i = 20; i < 30; i++) {
      phone.vault.rename(`${i % 5}/${i}.md`, `moved/${i}.md`);
    }
    for (let i = 30; i < 35; i++) {
      phone.vault.delete(`${i % 5}/${i}.md`);
    }
    await settle([phone, laptop], 3);
    expect(laptop.paths()).toHaveLength(60 - 5 + 65);
    const all = Object.values(textsOf(laptop)).join("");
    for (let day = 0; day < 65; day++) {
      expect(all.split(`laptop day ${day}\n`)).toHaveLength(2);
    }
    for (let i = 0; i < 20; i++) {
      expect(laptop.vault.text(`${i % 5}/${i}.md`)).toContain(
        `# Title of ${i}\n`,
      );
    }
    expect(fileAt(laptop, "moved/20.md")).toBe(files.get("0/20.md"));
    await expectRest(vault, [laptop, phone]);
  });
});
