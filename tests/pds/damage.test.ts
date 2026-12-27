import type { TestNetworkNoAppView } from "@atproto/dev-env";
import { parseCid } from "@atproto/lex";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import { commitKey } from "../../src/core/format/commit.js";
import { Clock, type Device, settle } from "../helpers/device.js";
import type { FakeServer } from "../helpers/fake-remote.js";
import { actAt, forgeCommit, newId, problemsOf } from "../helpers/journal.js";
import { type Account, startPds } from "../helpers/local-pds.js";
import { Random } from "../helpers/random.js";
import { textsOf } from "../helpers/scenes.js";
import { digestOf, expectRest, newAccount, PdsVault } from "./kit.js";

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
 * The first device, which has everything.
 */
let laptop: Device;

/**
 * The second device, which has everything too.
 */
let phone: Device;

/**
 * The content of the photo, too large for a record.
 */
const PHOTO = new Random(8).bytes(700_000);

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
  laptop.vault.put("a.md", "one");
  laptop.vault.put("photo.jpg", PHOTO);
  await settle([laptop, phone], 1);
});

/**
 * Start a device that has nothing yet.
 *
 * @returns The device, which knows nothing of the journal.
 */
async function newDevice(): Promise<Device> {
  const { device } = await vault.device(clock, { name: "Tablet", seed: 3 });
  return device;
}

/**
 * How a cycle ends when the server lost commits.
 */
const LOST = {
  outcome: { kind: "stopped", reason: "history-lost" },
  sent: 0,
  applied: 0,
};

describe("a journal that somebody damages", () => {
  test("stops every device when a commit is deleted, and no file is touched", async () => {
    const [key] = [...(await vault.records("commit")).keys()].sort();
    await vault.deleteRecord("commit", key!);
    laptop.vault.put("a.md", "typed after");
    for (const device of [laptop, phone, laptop]) {
      expect(await device.cycle()).toMatchObject(LOST);
    }
    expect(laptop.vault.text("a.md")).toBe("typed after");
    expect(phone.vault.text("a.md")).toBe("one");
    expect(phone.vault.bytes("photo.jpg")).toEqual(PHOTO);
    expect((await vault.records("commit")).size).toBe(1);
  });

  test("gets the content of a deleted pack again from a device that has it", async () => {
    const [packId] = (await vault.records("pack")).keys();
    await vault.deleteRecord("pack", packId!);
    await settle([laptop, phone], 2);
    const tablet = await newDevice();
    expect((await tablet.sync()).outcome).toEqual({ kind: "done" });
    expect(textsOf(tablet)["a.md"]).toBe("one");
    await expectRest(vault, [laptop, phone, tablet]);
  });

  test("gets the content of a lost blob again, once a device compares everything", async () => {
    const { items } = await vault.owner.listBlobs();
    const files = network.pds.ctx.blobstore(vault.did);
    await files.delete(parseCid(items[0]!, { flavor: "raw" }));
    const tablet = await newDevice();
    expect((await tablet.sync()).outcome).toEqual({ kind: "done" });
    expect(textsOf(tablet)["a.md"]).toBe("one");
    expect(tablet.paths()).toEqual(["a.md"]);
    expect(await problemsOf(tablet)).toEqual({
      "photo.jpg": "content-missing",
    });
    // The device that has the file makes the vault whole again.
    tablet.vault.put("photo.jpg", PHOTO);
    clock.pass(3_600_000);
    await settle([tablet, laptop, phone], 2);
    const other = await vault.device(clock, { name: "Other", seed: 4 });
    await other.device.sync();
    expect(other.device.vault.bytes("photo.jpg")).toEqual(PHOTO);
  });

  test("sets aside a commit that is in clear, or sealed for another key", async () => {
    const server = { connect: () => vault.owner } as FakeServer;
    const at = clock.now();
    const plain = JSON.stringify({
      v: 1,
      device: { id: "0".repeat(16), name: "Server" },
      at,
      changes: [{ file: newId(), parents: [], path: "a.md", deleted: true }],
    });
    const forged = await forgeCommit(server, at, [], {
      sealed: new TextEncoder().encode(plain),
    });
    const [key] = [...(await vault.records("commit")).keys()].sort();
    const copied = commitKey(at + 1, new Uint8Array(8));
    const { body } = (await vault.owner.getCommit(key!))!;
    await forgeCommit(server, at + 1, [], { sealed: body, key: copied });
    for (const device of [laptop, phone]) {
      const report = await device.cycle();
      expect(report).toMatchObject({ outcome: { kind: "done" }, sent: 0 });
      expect(await problemsOf(device)).toEqual({
        [forged]: "commit-unreadable",
        [copied]: "commit-unreadable",
      });
      expect(digestOf(device)).toBe((await vault.owner.getHead())!.data);
    }
    expect(phone.vault.text("a.md")).toBe("one");
    laptop.vault.put("a.md", "two");
    await settle([laptop, phone], 1);
    expect(phone.vault.text("a.md")).toBe("two");
  });

  test("tells that the keyring changed", async () => {
    expect((await laptop.cycle()).keyringMoved).toBe(false);
    const { record } = (await vault.owner.getKeyring())!;
    await vault.owner.replaceKeyring(record, 1);
    expect(await laptop.cycle()).toMatchObject({
      outcome: { kind: "done" },
      keyringMoved: true,
    });
  });
});

describe("a Space that is deleted", () => {
  test("stops both devices, one of them in the middle of a cycle, and no file is touched", async () => {
    laptop.vault.put("a.md", "typed just before");
    laptop.vault.put("new.md", "new");
    const reached = actAt(
      laptop,
      { side: "remote", method: "applyWrites", when: "before" },
      () => vault.destroy(),
    );
    const stopped = { kind: "stopped", reason: "vault-missing" };
    expect((await laptop.cycle()).outcome).toMatchObject(stopped);
    expect(reached()).toBe(true);
    laptop.hook = undefined;
    for (const device of [laptop, phone, laptop, phone]) {
      expect((await device.cycle()).outcome).toMatchObject(stopped);
    }
    expect(laptop.paths()).toEqual(["a.md", "new.md", "photo.jpg"]);
    expect(laptop.vault.text("a.md")).toBe("typed just before");
    expect(phone.paths()).toEqual(["a.md", "photo.jpg"]);
    expect(phone.vault.text("a.md")).toBe("one");
    expect(phone.vault.trash).toEqual([]);
    expect(phone.engine.state.index.size).toBe(2);
  });
});
