import type { TestNetworkNoAppView } from "@atproto/dev-env";
import { parseCid } from "@atproto/lex";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { RemoteStore, RemoteWrite } from "../../src/core/contracts.js";
import { COLLECTION_NSIDS } from "../../src/core/remote/record-set.js";
import { FakeServer } from "../helpers/fake-remote.js";
import {
  createAccount,
  createVault,
  deleteVault,
  type Device,
  openVault,
  signIn,
  startPds,
} from "../helpers/local-pds.js";
import {
  describeRemoteStore,
  failureOf,
  type RemoteDevices,
} from "../helpers/remote-contract.js";

/**
 * The local network.
 */
let network: TestNetworkNoAppView;

/**
 * The device that creates the vaults.
 */
let phone: Device;

/**
 * Another device of the same account, whose network a test can break.
 */
let laptop: Device;

/**
 * What answers the laptop in place of the network, when there is something.
 */
let broken: (() => Response) | undefined;

/**
 * The number of vaults created, so that each one has its own key.
 */
let count = 0;

beforeAll(async () => {
  network = await startPds();
  const account = await createAccount(network, "alice");
  phone = await signIn(network, account);
  laptop = await signIn(network, account, async (input, init) =>
    broken ? broken() : fetch(input, init),
  );
}, 120_000);

afterAll(() => network.close());

/**
 * Connect the two devices to a new vault.
 *
 * @returns The store of each device, and an owner who uses the server itself.
 */
async function open(): Promise<RemoteDevices> {
  count += 1;
  const space = await createVault(phone, `v${count}`);
  const { uri } = space;
  const files = network.pds.ctx.blobstore(phone.did);
  return {
    store: openVault(phone, uri),
    other: openVault(laptop, uri),
    owner: {
      deleteRecord: async (collection, key) => {
        await space.deleteRecord(COLLECTION_NSIDS[collection], key);
      },
      loseBlob: (cid) => files.delete(parseCid(cid, { flavor: "raw" })),
      alterBlob: async (text) => {
        const cid = parseCid(text, { flavor: "raw" });
        const { length } = await files.getBytes(cid);
        await files.delete(cid);
        await files.putPermanent(cid, new Uint8Array(length));
      },
      deleteSpace: () => deleteVault(phone, uri),
    },
  };
}

describeRemoteStore("Space on a local PDS", open);

describe("a remote store whose network fails", () => {
  const failures: [string, () => Response][] = [
    [
      "the network is down",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
    ["the server is out of order", () => new Response("", { status: 502 })],
    [
      "the server is out of order and says that it holds nothing",
      () => Response.json({ error: "RepoNotFound" }, { status: 500 }),
    ],
    [
      "a portal answers in place of the server",
      () =>
        new Response("<html>Please sign in to the wifi</html>", {
          headers: { "content-type": "text/html" },
        }),
    ],
  ];

  test.each(failures)("is offline, and not empty, when %s", async (_, cut) => {
    const { store, other } = await open();
    const record = {
      v: 1 as const,
      keyId: new Uint8Array(16),
      slots: [],
      info: new Uint8Array(1),
    };
    const blob = await store.uploadBlob(new Uint8Array([1, 2, 3]));
    const first: RemoteWrite = {
      collection: "commit",
      key: "01",
      body: new Uint8Array([1]),
      blobs: [blob],
    };
    await store.createKeyring(record);
    await store.applyWrites([first]);
    const head = await other.getHead();
    broken = cut;
    try {
      const requests: Record<string, Promise<unknown>> = {
        getHead: other.getHead(),
        listOps: other.listOps(null),
        listKeys: other.listKeys("commit"),
        listCommits: other.listCommits(),
        getCommit: other.getCommit("01"),
        getPack: other.getPack("aa"),
        getBlob: other.getBlob(blob),
        listBlobs: other.listBlobs(),
        uploadBlob: other.uploadBlob(new Uint8Array([4])),
        applyWrites: other.applyWrites([{ ...first, key: "02" }]),
        getKeyring: other.getKeyring(),
        createKeyring: other.createKeyring(record),
        replaceKeyring: other.replaceKeyring(record, 1),
        getBlobLimit: other.getBlobLimit(),
      };
      const kinds = await Promise.all(
        Object.entries(requests).map(async ([method, request]) => [
          method,
          (await failureOf(request)).kind,
        ]),
      );
      expect(Object.fromEntries(kinds)).toEqual(
        Object.fromEntries(
          Object.keys(requests).map((method) => [method, "offline"]),
        ),
      );
    } finally {
      broken = undefined;
    }
    expect(await other.getHead()).toEqual(head);
    expect((await other.getCommit("01"))?.body).toEqual(first.body);
  });
});

describe("a server that limits the rates", () => {
  let limited: TestNetworkNoAppView;

  beforeAll(async () => {
    limited = await startPds({ rateLimits: true });
  }, 120_000);

  afterAll(() => limited.close());

  test("pauses the writes, and neither the readings nor the blobs", async () => {
    const device = await signIn(limited, await createAccount(limited, "bob"));
    const { uri } = await createVault(device, "vault");
    const store = openVault(device, uri);
    const batch = (at: number): RemoteWrite[] =>
      Array.from({ length: 200 }, (_, rank) => ({
        collection: "commit",
        key: `${at}-${rank}`,
        body: new Uint8Array([1]),
        blobs: [],
      }));
    // The server gives 5,000 points an hour, and a batch takes 600.
    for (let at = 0; at < 8; at += 1) {
      await store.applyWrites(batch(at));
    }
    const start = Date.now();
    const refused = await failureOf(store.applyWrites(batch(8)));
    // A smaller batch still fits in the points that are left.
    await store.applyWrites(batch(9).slice(0, 10));
    // This one knows nothing of the points: the server itself refuses.
    const fresh = openVault(device, uri);
    const answered = await failureOf(fresh.applyWrites(batch(8)));
    for (const error of [refused, answered]) {
      expect(error).toMatchObject({ kind: "waiting", budget: "writes" });
      expect(error.until).toBeGreaterThan(start);
      expect(error.until).toBeLessThanOrEqual(Date.now() + 3_600_000);
    }
    expect([refused.status, answered.status]).toEqual([undefined, 429]);
    for (const reader of [store, fresh]) {
      expect(await reader.getCommit("8-0")).toBeNull();
      expect(await reader.getCommit("7-0")).not.toBeNull();
      expect((await reader.uploadBlob(new Uint8Array([1]))).size).toBe(1);
    }
  });
});

describe("the fake server", () => {
  test("accepts and refuses the same largest batch as the real one", async () => {
    const batch = (size: number): RemoteWrite[] => [
      { collection: "pack", key: "aa", data: new Uint8Array(size) },
      { collection: "commit", key: "01", body: new Uint8Array(301), blobs: [] },
    ];
    const accepts = async (store: RemoteStore, size: number) => {
      const outcome = await store.applyWrites(batch(size)).then(
        () => null,
        (error: { kind: string }) => error.kind,
      );
      expect([null, "too-large"]).toContain(outcome);
      return outcome === null;
    };
    let [low, high] = [700_000, 760_000];
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (await accepts(new FakeServer().connect(), middle)) {
        low = middle;
      } else {
        high = middle;
      }
    }
    // The address of the vault is a part of the request: both have the same.
    const { uri } = await createVault(phone, "vault");
    expect(await accepts(openVault(phone, uri), high)).toBe(false);
    expect(await accepts(openVault(phone, uri), low)).toBe(true);
  });
});
