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
import { type Account, startPds } from "../helpers/local-pds.js";
import { Random } from "../helpers/random.js";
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
 * The answer of the server to a token that is too old.
 *
 * @returns The answer, as the server words it.
 */
function expired(): Response {
  return Response.json(
    { error: "ExpiredToken", message: "Token has expired" },
    { status: 400 },
  );
}

describe("a session", () => {
  test("whose token expires in the middle of a cycle is renewed, and the cycle goes on", async () => {
    laptop.vault.put("a.md", "one");
    laptop.vault.put("photo.jpg", new Random(4).bytes(700_000));
    const renewals = () =>
      line.sent.filter(({ method }) => method.endsWith("refreshSession"));
    const stale = new Set([
      "com.atproto.space.getLatestCommit",
      "com.atproto.repo.uploadBlob",
      "com.atproto.space.applyWrites",
    ]);
    line.wire = async (sent, forward) => {
      if (stale.delete(sent.method)) {
        return expired();
      }
      if (sent.method.endsWith("refreshSession")) {
        // Two tokens of the same second are the same token.
        await new Promise((resolve) => setTimeout(resolve, 1_100));
      }
      return forward();
    };
    expect((await laptop.sync()).outcome).toEqual({ kind: "done" });
    line.wire = undefined;
    expect(renewals()).toHaveLength(3);
    await phone.sync();
    expect(phone.paths()).toEqual(["a.md", "photo.jpg"]);
    await expectRest(vault, [laptop, phone]);
  });

  test("that the server ended at any request asks for a new sign-in, and loses nothing", async () => {
    laptop.vault.put("base.md", "one\n\ntwo\n\nthree\n");
    await laptop.sync();
    await phone.sync();
    let reached = true;
    let rank = 0;
    for (; reached; rank++) {
      const round = rank;
      phone.vault.put(`phone/${round}.md`, `phone ${round}`);
      phone.vault.put(
        "base.md",
        phone.vault.text("base.md")!.replace("one", `one ${round}`),
      );
      await phone.sync();
      laptop.vault.put(
        "base.md",
        laptop.vault.text("base.md")!.replace("three", `three\nline ${round}`),
      );
      laptop.vault.put(`${round}.png`, new Random(round).bytes(600_000));
      const position = line.sent.length + round;
      reached = false;
      line.wire = async (sent, forward) => {
        if (line.sent.length <= position && !reached) {
          return forward();
        }
        if (!reached) {
          reached = true;
          await line.revoke();
        }
        return sent.method.startsWith("com.atproto.server.")
          ? forward()
          : expired();
      };
      const report = await laptop.sync();
      expect(report.outcome.kind).toBe(reached ? "session" : "done");
      line.wire = undefined;
      if (reached) {
        await line.signIn();
        await laptop.restart();
      }
      expect((await laptop.sync()).outcome.kind).toBe("done");
    }
    // Reading, sending twice and writing on the disk: many requests.
    expect(rank).toBeGreaterThan(8);
    await phone.sync();
    const text = phone.vault.text("base.md")!;
    for (let round = 0; round < rank; round++) {
      expect(text.split(`line ${round}\n`)).toHaveLength(2);
    }
    expect(phone.paths()).toHaveLength(1 + 2 * rank);
    await expectRest(vault, [laptop, phone]);
  });
});
