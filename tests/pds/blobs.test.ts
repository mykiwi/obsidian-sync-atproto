import type { TestNetworkNoAppView } from "@atproto/dev-env";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import { cidOf } from "../helpers/cid.js";
import { Clock, type Device } from "../helpers/device.js";
import { killAt } from "../helpers/journal.js";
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
 * The method that writes the records.
 */
const WRITE = "com.atproto.space.applyWrites";

/**
 * The method that uploads a blob.
 */
const UPLOAD = "com.atproto.repo.uploadBlob";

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

/**
 * Count the blobs that left the laptop.
 *
 * @returns The number of uploads.
 */
function uploads(): number {
  return line.sent.filter(({ method }) => method === UPLOAD).length;
}

describe("a file that needs several blobs", () => {
  const photo = new Random(3).bytes(5_000_000);

  test("is uploaded from where the app died, and cited once", async () => {
    laptop.vault.put("photo.jpg", photo);
    expect(
      await killAt(laptop, {
        side: "remote",
        method: "uploadBlob",
        when: "before",
        skip: 2,
      }),
    ).toBe(true);
    expect(uploads()).toBe(2);
    expect((await vault.records("commit")).size).toBe(0);
    await laptop.sync();
    expect(uploads()).toBe(3);
    expect((await vault.records("commit")).size).toBe(1);
    expect((await vault.owner.listBlobs()).items).toHaveLength(3);
    await phone.sync();
    expect(phone.vault.bytes("photo.jpg")).toEqual(photo);
    await expectRest(vault, [laptop, phone]);
  });

  test("is committed after a death between the uploads and the commit", async () => {
    laptop.vault.put("photo.jpg", photo);
    expect(
      await killAt(laptop, {
        side: "remote",
        method: "applyWrites",
        when: "before",
      }),
    ).toBe(true);
    expect(batches()).toEqual([]);
    const pending = laptop.engine.state.get("pending")!;
    await laptop.sync();
    expect(uploads()).toBe(3);
    expect(batches()).toHaveLength(1);
    expect([...(await vault.records("commit")).keys()]).toEqual(
      pending.writes.map(({ key }) => key),
    );
    await phone.sync();
    expect(phone.vault.bytes("photo.jpg")).toEqual(photo);
    await expectRest(vault, [laptop, phone]);
  });

  test("is uploaded again when the server forgot a blob before the commit", async () => {
    line.wire = async (sent, forward) => {
      if (sent.method !== UPLOAD) {
        return forward();
      }
      // The server answers, and does not keep the blob.
      const bytes = new Uint8Array([1, 2, 3]);
      const ref = { $link: cidOf("raw", bytes) };
      return Response.json({
        blob: {
          $type: "blob",
          ref,
          mimeType: "application/octet-stream",
          size: 3,
        },
      });
    };
    laptop.vault.put("photo.jpg", photo.subarray(0, 700_000));
    laptop.vault.put("a.md", "a note");
    const report = await laptop.cycle();
    expect(report.outcome).toEqual({ kind: "done" });
    line.wire = undefined;
    await laptop.sync();
    await phone.sync();
    expect(phone.vault.bytes("photo.jpg")).toEqual(photo.subarray(0, 700_000));
    expect((await vault.owner.listBlobs()).items).toHaveLength(1);
    await expectRest(vault, [laptop, phone]);
  });

  test("is cut in parts, whose blobs are not named again by its versions", async () => {
    const options = { wholeLimit: 100_000, partSize: 200_000 };
    ({ device: laptop, line } = await vault.device(clock, {
      name: "Laptop",
      seed: 1,
      ...options,
    }));
    ({ device: phone } = await vault.device(clock, {
      name: "Phone",
      seed: 2,
      ...options,
    }));
    const movie = photo.subarray(0, 1_000_000);
    laptop.vault.put("movie.mkv", movie);
    const place = { side: "remote", method: "applyWrites" } as const;
    expect(await killAt(laptop, { ...place, when: "after", skip: 1 })).toBe(
      true,
    );
    await laptop.sync();
    laptop.vault.rename("movie.mkv", "film.mkv");
    await laptop.sync();
    // Four parts, the version, and its rename.
    expect((await vault.records("commit")).size).toBe(6);
    expect(uploads()).toBe(5);
    expect((await vault.owner.listBlobs()).items).toHaveLength(5);
    await phone.sync();
    expect(phone.vault.bytes("film.mkv")).toEqual(movie);
    await expectRest(vault, [laptop, phone]);
  });
});
