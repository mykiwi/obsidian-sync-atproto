import type { TestNetworkNoAppView } from "@atproto/dev-env";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import { Clock, type Device } from "../helpers/device.js";
import { killAt } from "../helpers/journal.js";
import { type Account, startPds } from "../helpers/local-pds.js";
import { changesOf, fileAt, textsOf } from "../helpers/scenes.js";
import { expectRest, type Line, newAccount, PdsVault } from "./kit.js";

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
 * The device that sends, and dies.
 */
let laptop: Device;

/**
 * The requests of the laptop.
 */
let line: Line;

/**
 * The device that receives.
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
  ({ device: laptop, line } = await vault.device(clock, {
    name: "Laptop",
    seed: 1,
  }));
  ({ device: phone } = await vault.device(clock, { name: "Phone", seed: 2 }));
});

/**
 * The method that writes the records.
 */
const WRITE = "com.atproto.space.applyWrites";

/**
 * Get the bodies of the batches that left the laptop.
 *
 * @returns The exact texts, in order.
 */
function batches(): (string | null)[] {
  return line.sent
    .filter(({ method }) => method === WRITE)
    .map(({ body }) => body);
}

describe("a batch whose answer is lost", () => {
  test("is recognized after a death before the acknowledgement, and later typing comes after it", async () => {
    laptop.vault.put("a.md", "one");
    expect(
      await killAt(laptop, {
        side: "remote",
        method: "applyWrites",
        when: "after",
      }),
    ).toBe(true);
    expect((await vault.records("commit")).size).toBe(1);
    expect(laptop.engine.state.index.size).toBe(0);
    clock.pass(5_000);
    laptop.vault.put("a.md", "one, and two");
    await laptop.sync();
    const [first, second, ...others] = changesOf(
      laptop,
      fileAt(laptop, "a.md"),
    );
    expect(others).toEqual([]);
    expect(first!.parents).toEqual([]);
    expect(second!.parents).toEqual([
      [...(await vault.records("commit")).keys()].sort()[0],
    ]);
    await phone.sync();
    expect(textsOf(phone)).toEqual({ "a.md": "one, and two" });
    await expectRest(vault, [laptop, phone]);
  });

  test("is recognized in the same cycle when only the answer was cut", async () => {
    laptop.vault.put("a.md", "one");
    line.wire = async (sent, forward) => {
      const response = await forward();
      if (sent.method === WRITE) {
        throw new TypeError("The connection was closed.");
      }
      return response;
    };
    expect(await laptop.cycle()).toMatchObject({
      outcome: { kind: "done" },
      sent: 1,
    });
    line.wire = undefined;
    expect(batches()).toHaveLength(1);
    await phone.sync();
    await expectRest(vault, [laptop, phone]);
  });

  test("is sent again with the same bytes when it never arrived", async () => {
    laptop.vault.put("a.md", "one");
    line.wire = async (sent, forward) => {
      if (sent.method === WRITE) {
        throw new TypeError("The network is down.");
      }
      return forward();
    };
    expect((await laptop.cycle()).outcome.kind).toBe("offline");
    laptop.vault.put("a.md", "typed while offline");
    expect((await laptop.cycle()).outcome.kind).toBe("offline");
    await laptop.restart();
    line.wire = undefined;
    await laptop.sync();
    const [first, second, third, ...others] = batches();
    expect(others).toHaveLength(1);
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(changesOf(laptop, fileAt(laptop, "a.md"))).toHaveLength(2);
    await phone.sync();
    expect(textsOf(phone)).toEqual({ "a.md": "typed while offline" });
    await expectRest(vault, [laptop, phone]);
  });

  test("is not written twice when the first request arrives after all, just before the second one", async () => {
    laptop.vault.put("a.md", "one");
    let late: (() => Promise<Response>) | undefined;
    line.wire = async (sent, forward) => {
      if (sent.method !== WRITE) {
        return forward();
      }
      if (!late) {
        late = forward;
        throw new TypeError("The request takes too long.");
      }
      expect((await late()).status).toBe(200);
      const response = await forward();
      expect(await response.clone().json()).toMatchObject({
        error: "RecordAlreadyExists",
      });
      return response;
    };
    expect((await laptop.cycle()).outcome.kind).toBe("offline");
    expect((await laptop.cycle()).outcome.kind).toBe("done");
    line.wire = undefined;
    expect((await vault.records("commit")).size).toBe(1);
    await phone.sync();
    await expectRest(vault, [laptop, phone]);
  });

  test("gives one history when another device writes between the two attempts", async () => {
    laptop.vault.put("a.md", "one\n\ntwo\n\nthree\n");
    await laptop.sync();
    await phone.sync();
    laptop.vault.put("a.md", "one laptop\n\ntwo\n\nthree\n");
    phone.vault.put("a.md", "one\n\ntwo\n\nthree phone\n");
    await killAt(laptop, {
      side: "remote",
      method: "applyWrites",
      when: "before",
    });
    await phone.sync();
    await laptop.sync();
    await phone.sync();
    expect(textsOf(phone)).toEqual({
      "a.md": "one laptop\n\ntwo\n\nthree phone\n",
    });
    await expectRest(vault, [laptop, phone]);
  });
});
