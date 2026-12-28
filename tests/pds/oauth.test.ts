import "fake-indexeddb/auto";
import type { TestNetworkNoAppView } from "@atproto/dev-env";
import { Client, l, parseCid } from "@atproto/lex";
import { personalspace, SpaceManager } from "@atproto/lex-space";
import type { RequestUrlResponse } from "obsidian";
import type { OAuthSession } from "@atproto/oauth-client-browser";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { createSpaces, listVaults } from "../../src/core/auth/client.js";
import {
  type AuthConfig,
  createAuthConfig,
  LOCAL_RETURN_URL,
} from "../../src/core/auth/config.js";
import { AUTH_SCOPE } from "../../src/core/auth/scope.js";
import { Authenticator } from "../../src/core/auth/session.js";
import { IndexedDbAuthDatabase } from "../../src/obsidian/auth-database.js";
import { SPACE_NSID } from "../../src/core/format/nsid.js";
import { toRemoteError } from "../../src/core/remote/errors.js";
import { COLLECTION_NSIDS } from "../../src/core/remote/record-set.js";
import { createFetch, type SendRequest } from "../../src/obsidian/fetch.js";
import { software } from "../../src/core/lexicons/index.js";
import {
  type Account,
  createAccount,
  createVault,
  deleteVault,
  type Device,
  openVault,
  signIn,
  startPds,
} from "../helpers/local-pds.js";
import { answerSignIn, requestLikeObsidian } from "../helpers/oauth.js";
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
 * The settings of a development build for the local network.
 */
let config: AuthConfig;

/**
 * The account of most tests.
 */
let alice: Account;

/**
 * Another account of the same server.
 */
let bob: Account;

/**
 * What handles the requests in place of the network, when there is something.
 */
let intercept: SendRequest | undefined;

/**
 * The number of databases and vaults created, so that each has its own name.
 */
let count = 0;

beforeAll(async () => {
  // Obsidian calls the timers of its window, which Node does not have.
  vi.stubGlobal("window", globalThis);
  network = await startPds();
  config = createAuthConfig({
    release: false,
    handleResolver: network.pds.url,
    plcDirectoryUrl: network.plc.url,
    allowHttp: true,
  });
  alice = await createAccount(network, "alice");
  bob = await createAccount(network, "bob");
});

afterEach(() => {
  intercept = undefined;
  vi.useRealTimers();
});

afterAll(() => network.close());

/**
 * The `fetch` of the plugin, on a network that a test can break.
 */
const send = createFetch((request) =>
  (intercept ?? requestLikeObsidian)(request),
);

/**
 * Start the plugin on a vault.
 *
 * @param databaseName What the vault calls its database, new by default.
 * @returns A new instance of the sign-in, and the database that it uses.
 */
function start(databaseName = `vault-${(count += 1)}`) {
  const database = new IndexedDbAuthDatabase(databaseName);
  const auth = new Authenticator({ config, database, fetch: send });
  return { auth, databaseName };
}

/**
 * Go through the whole sign-in.
 *
 * @param auth The instance that signs in.
 * @param account Who signs in.
 * @returns The session.
 */
async function connect(
  auth: Authenticator,
  account: Account,
): Promise<OAuthSession> {
  const page = await auth.begin(account.handle);
  return auth.finish(await answerSignIn(page, account), null);
}

/**
 * Turn a session into a device that opens vaults.
 *
 * @param session What the sign-in gave.
 * @returns A client of the account that also reaches its Spaces.
 */
function deviceOf(session: OAuthSession): Device {
  const client = new Client(session);
  return { client, did: client.assertDid, spaces: createSpaces(config, send) };
}

/**
 * Get the status of a request that needs a working session.
 *
 * @param session The session to use.
 * @returns The HTTP status.
 */
async function statusOf(session: OAuthSession): Promise<number> {
  const query = new URLSearchParams({
    spaceType: SPACE_NSID,
    spaceDid: session.did,
  });
  const path =
    `/xrpc/com.atproto.space.listSpaces?${query.toString()}` as const;
  return (await session.fetchHandler(path)).status;
}

/**
 * Change what a device keeps of a session, behind the back of the plugin.
 *
 * @param databaseName The database of the vault.
 * @param did The account of the session.
 * @param change Changes the stored tokens in place.
 * @returns The access token.
 */
function editTokens(
  databaseName: string,
  did: string,
  change: (tokens: { access_token: string; expires_at: string }) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(databaseName);
    opening.onerror = () => reject(new Error("The database does not open."));
    opening.onsuccess = () => {
      const database = opening.result;
      const transaction = database.transaction("session", "readwrite");
      const table = transaction.objectStore("session");
      let token = "";
      const reading = table.get(did);
      reading.onsuccess = () => {
        const row = reading.result as {
          fields: { tokenSet: Parameters<typeof change>[0] };
        };
        token = row.fields.tokenSet.access_token;
        change(row.fields.tokenSet);
        table.put(row, did);
      };
      transaction.oncomplete = () => {
        database.close();
        resolve(token);
      };
    };
  });
}

/**
 * Make the access token of a session look too old, so that it gets renewed.
 *
 * @param databaseName The database of the vault.
 * @param did The account of the session.
 * @returns The token that has to be replaced.
 */
function ageToken(databaseName: string, did: string): Promise<string> {
  return editTokens(databaseName, did, (tokens) => {
    tokens.expires_at = new Date(0).toISOString();
  });
}

/**
 * Get the access token that a device keeps.
 *
 * @param databaseName The database of the vault.
 * @param did The account of the session.
 * @returns What the next request would send.
 */
function tokenOf(databaseName: string, did: string): Promise<string> {
  return editTokens(databaseName, did, () => undefined);
}

/**
 * Answer a request without the server.
 *
 * @param status The HTTP status.
 * @param text The body, which is a page.
 * @returns The answer, as Obsidian gives it.
 */
async function answerWith(
  status: number,
  text: string,
): Promise<RequestUrlResponse> {
  const { buffer } = new TextEncoder().encode(text);
  const headers = { "content-type": "text/html" };
  return { status, headers, arrayBuffer: buffer, text, json: null };
}

/**
 * Wait for a sign-in to fail.
 *
 * @param attempt The step that should fail.
 * @returns The error.
 */
async function signInFailure(attempt: Promise<unknown>): Promise<unknown> {
  return attempt.then(
    () => "no failure",
    (error: unknown) => error,
  );
}

describe("the sign-in", () => {
  test("goes from a handle to a session that reaches the vaults", async () => {
    const { auth } = start();
    const page = await auth.begin(" @Alice.test\u2069 ");
    expect(page.origin).toBe(new URL(network.pds.url).origin);
    const back = await answerSignIn(page, alice);
    expect(back.startsWith(`${LOCAL_RETURN_URL}#`)).toBe(true);
    const session = await auth.finish(back, null);
    expect(await auth.handleOf(session.did)).toBe(alice.handle);
    const { uri } = await createVault(deviceOf(session), "round-trip");
    expect(await listVaults(new Client(session), session.did)).toContain(uri);
  });

  test("starts from an account or the address of a server, and the handle service learns nothing", async () => {
    const { did } = await connect(start().auth, alice);
    const { auth } = start();
    const asked: string[] = [];
    intercept = (request) => {
      asked.push(request.url);
      return requestLikeObsidian(request);
    };
    for (const input of [did, network.pds.url]) {
      const back = await answerSignIn(await auth.begin(input), alice);
      expect((await auth.finish(back, did)).did).toBe(did);
    }
    const handles = () => asked.filter((url) => url.includes("resolveHandle"));
    expect(handles()).toEqual([]);
    await auth.begin(alice.handle);
    expect(handles()).toHaveLength(1);
  });

  test("ends in a new instance when the application was closed meanwhile", async () => {
    const { auth, databaseName } = start();
    const back = await answerSignIn(await auth.begin(alice.handle), alice);
    const session = await start(databaseName).auth.finish(back, null);
    expect(await statusOf(session)).toBe(200);
  });

  test("gives the same session when the return comes twice", async () => {
    const { auth } = start();
    const back = await answerSignIn(await auth.begin(alice.handle), alice);
    const [first, second] = await Promise.all([
      auth.finish(back, null),
      auth.finish({ action: "atproto-oauth", ...fromHash(back) }, null),
    ]);
    expect(second).toBe(first);
    expect(await auth.finish(back, null)).toBe(first);
    expect(await statusOf(first)).toBe(200);
  });

  test("does not announce a session that ended since the first return", async () => {
    const { auth, databaseName } = start();
    const back = await answerSignIn(await auth.begin(alice.handle), alice);
    const session = await auth.finish(back, null);
    intercept = () => Promise.reject(new TypeError("Failed to fetch"));
    expect(await auth.finish(back, null)).toBe(session);
    intercept = undefined;
    const other = await start(databaseName).auth.restore(session.did);
    await other!.signOut();
    expect(await signInFailure(auth.finish(back, null))).toMatchObject({
      kind: "expired",
    });
  });

  test("leaves no session when the user signs out before its end", async () => {
    const { auth, databaseName } = start();
    const back = await answerSignIn(await auth.begin(alice.handle), alice);
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached = (): void => undefined;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let revoked = 0;
    intercept = async (request) => {
      const answer = await requestLikeObsidian(request);
      if (request.url.endsWith("/oauth/token")) {
        reached();
        await gate;
      }
      if (request.url.endsWith("/oauth/revoke") && answer.status === 200) {
        revoked += 1;
      }
      return answer;
    };
    const failure = signInFailure(auth.finish(back, null));
    await waiting;
    await auth.signOut();
    expect(revoked).toBe(0);
    release();
    expect(await failure).toMatchObject({ kind: "cancelled" });
    expect(revoked).toBeGreaterThan(0);
    const names = (await indexedDB.databases()).map(({ name }) => name);
    expect(names).not.toContain(databaseName);
  });

  test("is cancelled by the user, and the previous session goes on", async () => {
    const { auth } = start();
    const session = await connect(auth, alice);
    const back = await answerSignIn(await auth.begin(session.did), null);
    const error = await signInFailure(auth.finish(back, session.did));
    expect(error).toMatchObject({
      kind: "cancelled",
      message: "Sign-in was cancelled.",
    });
    expect(await statusOf(session)).toBe(200);
  });

  test("expires when the user opens the page too late", async () => {
    const { auth } = start();
    const page = await auth.begin(alice.handle);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 360_000 });
    const back = await answerSignIn(page, alice);
    expect(await signInFailure(auth.finish(back, null))).toMatchObject({
      kind: "expired",
      message: "Sign-in expired.",
    });
  });

  test("expires when the link is pasted too late", async () => {
    const { auth } = start();
    const back = await answerSignIn(await auth.begin(alice.handle), alice);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 360_000 });
    expect(await signInFailure(auth.finish(back, null))).toMatchObject({
      kind: "expired",
    });
  });

  test("refuses a return that belongs to another vault, which can still use it", async () => {
    const here = start();
    const session = await connect(here.auth, alice);
    const there = start();
    const back = await answerSignIn(
      await there.auth.begin(alice.handle),
      alice,
    );
    expect(
      await signInFailure(here.auth.finish(back, session.did)),
    ).toMatchObject({ kind: "unknown-request" });
    expect(await statusOf(session)).toBe(200);
    expect(await statusOf(await there.auth.finish(back, null))).toBe(200);
  });

  test("refuses another account than the one of the vault, and ends its session", async () => {
    const { auth } = start();
    const session = await connect(auth, alice);
    const page = await auth.begin(session.did);
    const back = await answerSignIn(page, bob);
    let foreign = "";
    intercept = async (request) => {
      const answer = await requestLikeObsidian(request);
      const text = new TextDecoder().decode(answer.arrayBuffer);
      if (request.url.endsWith("/oauth/token") && answer.status === 200) {
        foreign = (JSON.parse(text) as { sub: string }).sub;
      }
      return answer;
    };
    const error = await signInFailure(auth.finish(back, session.did));
    expect(error).toMatchObject({
      kind: "other-account",
      expected: session.did,
      message: expect.stringContaining(session.did) as string,
    });
    expect(foreign).toMatch(/^did:plc:/);
    expect(foreign).not.toBe(session.did);
    expect(await auth.restore(foreign)).toBeNull();
    expect(await statusOf(session)).toBe(200);
  });

  test("ends the session at once when the server does not know the Spaces", async () => {
    const { auth } = start();
    const back = await answerSignIn(await auth.begin(alice.handle), alice);
    const tokens: string[] = [];
    const revoked: string[] = [];
    let did = "";
    intercept = async (request) => {
      const answer = await requestLikeObsidian(request);
      if (request.url.endsWith("/oauth/revoke") && answer.status === 200) {
        const body = new TextDecoder().decode(request.body as ArrayBuffer);
        revoked.push(new URLSearchParams(body).get("token") ?? "");
      }
      if (!request.url.endsWith("/oauth/token") || answer.status !== 200) {
        return answer;
      }
      // Such a server drops the rights that it does not know, without an error.
      const token = JSON.parse(
        new TextDecoder().decode(answer.arrayBuffer),
      ) as {
        sub: string;
        access_token: string;
      };
      did = token.sub;
      tokens.push(token.access_token);
      const { buffer } = new TextEncoder().encode(
        JSON.stringify({ ...token, scope: "atproto" }),
      );
      return { ...answer, arrayBuffer: buffer };
    };
    expect(await signInFailure(auth.finish(back, null))).toMatchObject({
      kind: "no-spaces",
    });
    expect(tokens).toHaveLength(1);
    expect(revoked).toEqual(tokens);
    expect(await auth.restore(did)).toBeNull();
  });

  test("tells a wrong handle from a missing network", async () => {
    const { auth } = start();
    expect(await signInFailure(auth.begin("nobody.test"))).toMatchObject({
      kind: "unknown-account",
    });
    const back = await answerSignIn(await auth.begin(alice.handle), alice);
    intercept = () => Promise.reject(new TypeError("Failed to fetch"));
    for (const input of ["carol.test", network.pds.url]) {
      expect(await signInFailure(auth.begin(input))).toMatchObject({
        kind: "offline",
      });
    }
    expect(await signInFailure(auth.finish(back, null))).toMatchObject({
      kind: "offline",
    });
  });
});

/**
 * Read the parameters at the end of the return address.
 *
 * @param back The address that the browser was sent to.
 * @returns The parameters, as Obsidian gives those of a link.
 */
function fromHash(back: string): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(new URL(back).hash.slice(1)));
}

describe("a session", () => {
  test("survives the end of the application, with the same key", async () => {
    const { auth, databaseName } = start();
    const { did } = await connect(auth, alice);
    const session = await start(databaseName).auth.restore(did);
    // The server ties a token to its key: any other key would be refused.
    expect(session && (await statusOf(session))).toBe(200);
    const old = await ageToken(databaseName, did);
    const later = await start(databaseName).auth.restore(did);
    expect(later && (await statusOf(later))).toBe(200);
    expect(await tokenOf(databaseName, did)).not.toBe(old);
  });

  const outages: [string, () => Promise<RequestUrlResponse>][] = [
    [
      "the network is down",
      () => Promise.reject(new TypeError("Failed to fetch")),
    ],
    ["the server is out of order", () => answerWith(502, "Bad gateway")],
    [
      "a portal answers in place of the server",
      () => answerWith(200, "<html>Please sign in to the wifi</html>"),
    ],
  ];

  test.each(outages)("goes on after a renewal when %s", async (_, cut) => {
    const { auth, databaseName } = start();
    const session = await connect(auth, alice);
    const phone = deviceOf(session);
    const { uri } = await createVault(phone, `outage-${(count += 1)}`);
    const store = openVault(phone, uri);
    await ageToken(databaseName, session.did);
    let refused = 0;
    intercept = (request) => {
      if (request.url.endsWith("/oauth/token")) {
        refused += 1;
        return cut();
      }
      return requestLikeObsidian(request);
    };
    expect((await failureOf(store.getHead())).kind).toBe("offline");
    expect(refused).toBe(1);
    intercept = cut;
    const restarted = start(databaseName).auth;
    expect(await restarted.handleOf(session.did)).toBeNull();
    const failure = await signInFailure(restarted.restore(session.did));
    expect(toRemoteError(failure, "other", 0).kind).toBe("offline");
    intercept = undefined;
    expect(await store.getHead()).toBeNull();
    expect((await restarted.restore(session.did))?.did).toBe(session.did);
  });

  test("asks for a new sign-in once the server ended it", async () => {
    const { auth, databaseName } = start();
    const session = await connect(auth, alice);
    const phone = deviceOf(session);
    const { uri } = await createVault(phone, "ended");
    const store = openVault(phone, uri);
    // Two weeks is the longest life of a session.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 15 * 86_400_000 });
    expect((await failureOf(store.getHead())).kind).toBe("session");
    expect((await failureOf(store.getHead())).kind).toBe("session");
    expect(await start(databaseName).auth.restore(session.did)).toBeNull();
    const again = await connect(auth, alice);
    expect(await openVault(deviceOf(again), uri).getHead()).toBeNull();
  });

  test("of a vault does not end the one of another vault", async () => {
    const [first, second] = [start(), start()];
    const session = await connect(first.auth, alice);
    const other = await connect(second.auth, alice);
    expect(await statusOf(session)).toBe(200);
    await second.auth.signOut();
    expect(await statusOf(session)).toBe(200);
    expect(await statusOf(other).catch(() => 0)).not.toBe(200);
  });

  test("leaves nothing behind after a sign-out, here and on the server", async () => {
    const { auth, databaseName } = start();
    const session = await connect(auth, alice);
    const token = await tokenOf(databaseName, session.did);
    // Another account may have signed in before the vault was chosen.
    await connect(auth, bob);
    const revoked: string[] = [];
    intercept = async (request) => {
      const answer = await requestLikeObsidian(request);
      if (request.url.endsWith("/oauth/revoke") && answer.status === 200) {
        const body = new TextDecoder().decode(request.body as ArrayBuffer);
        revoked.push(new URLSearchParams(body).get("token") ?? "");
      }
      return answer;
    };
    await auth.signOut();
    expect(revoked).toHaveLength(2);
    expect(revoked).toContain(token);
    const names = (await indexedDB.databases()).map(({ name }) => name);
    expect(names).not.toContain(databaseName);
    expect(await auth.restore(session.did)).toBeNull();
  });

  test("is deleted from the device by a sign-out without a network", async () => {
    const { auth, databaseName } = start();
    const { did } = await connect(auth, alice);
    intercept = () => Promise.reject(new TypeError("Failed to fetch"));
    await start(databaseName).auth.signOut();
    intercept = undefined;
    expect(await start(databaseName).auth.restore(did)).toBeNull();
  });
});

describe("the rights", () => {
  test("are granted as asked, for the vaults of the account alone", async () => {
    const session = await connect(start().auth, alice);
    const { scope } = await session.getTokenInfo(false);
    // The server writes down whose Spaces these are.
    expect(scope.split(`authority=${session.did}&`).join("")).toBe(AUTH_SCOPE);
    expect(scope).not.toBe(AUTH_SCOPE);
  });

  test("are enough to list all the vaults, across the pages", async () => {
    const carol = await createAccount(network, "carol");
    const owner = await signIn(network, carol);
    const uris: string[] = [];
    for (let at = 0; at < 51; at += 1) {
      uris.push((await createVault(owner, `v${at}`)).uri);
    }
    const session = await connect(start().auth, carol);
    const listed = await listVaults(new Client(session), session.did);
    expect([...listed].sort()).toEqual([...uris].sort());
  });

  test("do not allow to delete, to rewrite or to leave the vault", async () => {
    const session = await connect(start().auth, alice);
    const phone = deviceOf(session);
    const { client, spaces } = phone;
    const { uri } = await createVault(phone, "rights");
    const store = openVault(phone, uri);
    const blobs = [await store.uploadBlob(new Uint8Array([1, 2]))];
    const body = new Uint8Array([1]);
    await store.applyWrites([
      { collection: "pack", key: "aa", data: body },
      { collection: "commit", key: "01", body, blobs },
    ]);
    const keyId = new Uint8Array(16);
    await store.createKeyring({ v: 1, keyId, slots: [], info: body });
    const head = await store.getHead();
    const { commit, keyring, pack, space: vault } = software.mk.obsidian;
    const space = spaces.openSpace(vault.main, uri, { agent: client.agent });
    const manager = new SpaceManager(session, uri);
    const attempts: Record<string, () => Promise<unknown>> = {
      deleteCommit: () => space.deleteRecord(commit.$nsid, "01"),
      deletePack: () => space.deleteRecord(pack.$nsid, "aa"),
      deleteKeyring: () => space.deleteRecord(keyring.$nsid, "self"),
      rewriteCommit: () =>
        space.putRecord(commit.$build({ v: 1, body: keyId, blobs: [] }), "01"),
      rewritePack: () =>
        space.putRecord(pack.$build({ v: 1, data: keyId }), "aa"),
      clearRecords: () => space.clearRecords(),
      deleteSpace: () => manager.deleteSpace(),
      openToOthers: () => manager.updateSpace(personalspace.policy.$build({})),
      writeInPublic: () =>
        client.createRecord({
          $type: "app.bsky.feed.post",
          text: "Hello",
          createdAt: l.currentDatetimeString(),
        }),
      uploadImage: () => client.uploadBlob(body, { encoding: "image/png" }),
    };
    const answers = await Promise.all(
      Object.entries(attempts).map(async ([name, attempt]) => [
        name,
        await attempt().then(
          () => "allowed",
          (error: { error?: string }) => error.error,
        ),
      ]),
    );
    expect(Object.fromEntries(answers)).toEqual(
      Object.fromEntries(
        Object.keys(attempts).map((name) => [name, "ScopeMissingError"]),
      ),
    );
    expect(await store.getHead()).toEqual(head);
    expect((await store.getCommit("01"))?.body).toEqual(body);
  });
});

/**
 * The two devices of the contract, each with its own session.
 */
let devices: Promise<Device[]> | undefined;

/**
 * Connect the two devices to a new vault.
 *
 * @returns The store of each device, and an owner who uses the server itself.
 */
async function open(): Promise<RemoteDevices> {
  // A second instance opens the session, as it happens on most days.
  devices ??= Promise.all(
    [start(), start()].map(async ({ auth, databaseName }) => {
      const { did } = await connect(auth, alice);
      const session = await start(databaseName).auth.restore(did);
      expect(session?.did).toBe(did);
      return deviceOf(session!);
    }),
  );
  const [phone, laptop] = (await devices) as [Device, Device];
  const { uri } = await createVault(phone, `contract-${(count += 1)}`);
  // The rights of the plugin are not enough for what the owner does.
  const other = await signIn(network, alice);
  const space = other.spaces.openSpace(software.mk.obsidian.space.main, uri, {
    agent: other.client.agent,
  });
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
      deleteSpace: () => deleteVault(other, uri),
    },
  };
}

describeRemoteStore("Space on a local PDS, with the rights asked for", open);
