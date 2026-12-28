import { Client, cidForRawBytes, l, parseCid, xrpc } from "@atproto/lex";
import { SpaceClient } from "@atproto/lex-space";
import {
  AuthMethodUnsatisfiableError,
  OAuthResponseError,
  TokenInvalidError,
  TokenRefreshError,
  TokenRevokedError,
} from "@atproto/oauth-client";
import { blake3 } from "@noble/hashes/blake3.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { describe, expect, test } from "vitest";
import { hex, utf8 } from "../../src/core/crypto/bytes.js";
import type { KeyringRecord } from "../../src/core/format/keyring.js";
import {
  type Budget,
  RemoteError,
  toRemoteError,
} from "../../src/core/remote/errors.js";
import { RecordSetHash } from "../../src/core/remote/record-set.js";
import { SpaceRemoteStore } from "../../src/core/remote/space.js";
import { software } from "../../src/core/lexicons/index.js";

/**
 * The time of every test, in milliseconds.
 */
const NOW = 1_800_000_000_000;

/**
 * The account of every test.
 */
const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";

/**
 * A request like any other one.
 */
const method = l.query(
  "com.example.method",
  l.params({}),
  l.jsonPayload({ ok: l.boolean() }),
);

/**
 * Get the error of the real client for a given answer of the network.
 *
 * @param answer The answer, or a function that fails like a `fetch`.
 * @returns The error that the client rejects with.
 */
async function clientError(answer: () => Response): Promise<unknown> {
  return xrpc(
    { did: DID, fetchHandler: () => Promise.resolve().then(answer) },
    method,
  ).then(
    () => expect.unreachable("The request succeeded."),
    (error: unknown) => error,
  );
}

/**
 * Build an error response in the format of XRPC.
 *
 * @param status The HTTP status.
 * @param error The error code.
 * @param headers The additional headers.
 * @returns The response.
 */
function refusal(
  status: number,
  error: string,
  headers: Record<string, string> = {},
): Response {
  return Response.json({ error, message: "No." }, { status, headers });
}

/**
 * Classify what the client makes of a response.
 *
 * @param response The response of the server.
 * @param route The family of the request.
 * @returns The classified error.
 */
async function classify(
  response: Response,
  route: Budget = "other",
): Promise<RemoteError> {
  return toRemoteError(await clientError(() => response), route, NOW);
}

/**
 * Classify a failure of the function that sends the request.
 *
 * @param failure The error that it throws.
 * @returns The classified error.
 */
async function classifyThrown(failure: Error): Promise<RemoteError> {
  const error = await clientError(() => {
    throw failure;
  });
  return toRemoteError(error, "other", NOW);
}

describe("a request that fails because of the session", () => {
  test.each([
    ["refresh", new TokenRefreshError(DID, "The session was revoked")],
    ["revoked", new TokenRevokedError(DID)],
    ["invalid", new TokenInvalidError(DID)],
    ["method", new AuthMethodUnsatisfiableError("No method.")],
  ])(
    "asks to sign in again when the %s error is the error or a cause",
    async (_, failure) => {
      expect(toRemoteError(failure, "other", NOW).kind).toBe("session");
      expect((await classifyThrown(failure)).kind).toBe("session");
      const twice = Object.assign(new Error("Failed."), {
        cause: Object.assign(new Error("Failed."), { cause: failure }),
      });
      expect(toRemoteError(twice, "other", NOW).kind).toBe("session");
    },
  );

  test("asks to sign in again when the token lacks a scope", async () => {
    const error = await classify(refusal(403, "ScopeMissingError"));
    expect(error).toMatchObject({
      kind: "session",
      code: "ScopeMissingError",
      status: 403,
    });
  });

  test("asks to sign in again after any 401", async () => {
    expect((await classify(refusal(401, "AuthMissing"))).kind).toBe("session");
    expect((await classify(new Response("", { status: 401 }))).kind).toBe(
      "session",
    );
  });

  test("asks to sign in again when the token is refused with a 400", async () => {
    expect((await classify(refusal(400, "InvalidToken"))).kind).toBe("session");
    expect((await classify(refusal(400, "ExpiredToken"))).kind).toBe("session");
  });

  test("asks to sign in again when the token endpoint answers 401", async () => {
    const failure = new OAuthResponseError(new Response("", { status: 401 }), {
      error: "invalid_client",
    });
    expect(await classifyThrown(failure)).toMatchObject({
      kind: "session",
      code: "invalid_client",
    });
  });
});

describe("a request that stops the synchronization", () => {
  test.each([
    [400, "RepoNotFound", "vault-missing"],
    [400, "SpaceNotFound", "vault-missing"],
    [400, "SpaceDeleted", "vault-missing"],
    [403, "AppNotAuthorized", "app-refused"],
    [400, "RepoTakendown", "account-unavailable"],
    [400, "RepoSuspended", "account-unavailable"],
    [400, "RepoDeactivated", "account-unavailable"],
    [401, "AccountTakedown", "account-unavailable"],
    [401, "AccountDeactivated", "account-unavailable"],
  ])("gives the reason for a %i %s", async (status, code, reason) => {
    expect(await classify(refusal(status, code))).toMatchObject({
      kind: "stopped",
      code,
      status,
      reason,
    });
  });
});

describe("a request refused by a rate limit", () => {
  test.each(["blobs", "writes", "other"] as const)(
    "pauses the %s route for as long as the server says",
    async (route) => {
      const response = refusal(429, "RateLimitExceeded", {
        "retry-after": "3600",
        "ratelimit-reset": "1",
      });
      expect(await classify(response, route)).toMatchObject({
        kind: "waiting",
        status: 429,
        budget: route,
        until: NOW + 3_600_000,
      });
    },
  );

  test("waits until the date of retry-after", async () => {
    const response = refusal(429, "RateLimitExceeded", {
      "retry-after": new Date(NOW + 90_000).toUTCString(),
    });
    expect((await classify(response)).until).toBe(NOW + 90_000);
  });

  test("waits until ratelimit-reset when there is no retry-after", async () => {
    const response = refusal(429, "RateLimitExceeded", {
      "ratelimit-reset": String(NOW / 1000 + 120),
    });
    expect((await classify(response)).until).toBe(NOW + 120_000);
  });

  test("waits one minute when the server gives no time to come", async () => {
    const silent = refusal(429, "RateLimitExceeded");
    expect((await classify(silent)).until).toBe(NOW + 60_000);
    const late = refusal(429, "RateLimitExceeded", { "ratelimit-reset": "1" });
    expect((await classify(late)).until).toBe(NOW + 60_000);
  });

  test("never waits more than a day", async () => {
    const response = refusal(429, "RateLimitExceeded", {
      "retry-after": "99999999",
    });
    expect((await classify(response)).until).toBe(NOW + 86_400_000);
  });

  test("waits when the token endpoint is the one that refuses", async () => {
    const failure = new OAuthResponseError(
      new Response("", { status: 429, headers: { "retry-after": "30" } }),
      {},
    );
    expect(await classifyThrown(failure)).toMatchObject({
      kind: "waiting",
      until: NOW + 30_000,
    });
  });

  test("never blames the blobs or the writes for a refused token", () => {
    const failure = new OAuthResponseError(
      new Response("", { status: 429 }),
      {},
    );
    for (const route of ["blobs", "writes", "other"] as const) {
      expect(toRemoteError(failure, route, NOW).budget).toBe("other");
    }
  });
});

describe("a request to try again later", () => {
  test("is offline when the network fails", async () => {
    const error = await classifyThrown(new Error("net::ERR_FAILED"));
    expect(error.kind).toBe("offline");
    expect(error.message).toContain("net::ERR_FAILED");
  });

  test("is offline when the time runs out", async () => {
    const timeout = new DOMException("Timed out.", "TimeoutError");
    expect((await classifyThrown(timeout)).kind).toBe("offline");
    expect(toRemoteError(timeout, "blobs", NOW).kind).toBe("offline");
    expect((await classify(new Response("", { status: 408 }))).kind).toBe(
      "offline",
    );
  });

  test("is offline when the server is broken, whatever it answers", async () => {
    expect(await classify(refusal(500, "InternalServerError"))).toMatchObject({
      kind: "offline",
      status: 500,
    });
    const page = new Response("<html>", {
      status: 502,
      headers: { "content-type": "text/html" },
    });
    expect((await classify(page)).kind).toBe("offline");
  });

  test("is offline when the answer is unreadable", async () => {
    const portal = new Response("<html>", {
      headers: { "content-type": "text/html" },
    });
    expect((await classify(portal)).kind).toBe("offline");
    expect((await classify(Response.json({ ok: "maybe" }))).kind).toBe(
      "offline",
    );
    const cut = new Response('{"ok"', {
      headers: { "content-type": "application/json" },
    });
    expect((await classify(cut)).kind).toBe("offline");
  });

  test("is offline when something that is not an error is thrown", () => {
    expect(toRemoteError("oops", "other", NOW).kind).toBe("offline");
  });

  test("ends on a chain of causes that loops", () => {
    const loop = new Error("Loop.") as Error & { cause?: unknown };
    loop.cause = loop;
    expect(toRemoteError(loop, "other", NOW).kind).toBe("offline");
  });
});

describe("a server that is out of order", () => {
  test.each(["RepoNotFound", "InvalidToken", "RecordAlreadyExists"])(
    "is offline, even when its answer says %s",
    async (code) => {
      expect((await classify(refusal(503, code))).kind).toBe("offline");
    },
  );
});

describe("a request whose content is refused", () => {
  test("is too large for any 413, even from a proxy", async () => {
    expect((await classify(refusal(413, "PayloadTooLargeError"))).kind).toBe(
      "too-large",
    );
    const page = new Response("<html>", {
      status: 413,
      headers: { "content-type": "text/html" },
    });
    expect((await classify(page)).kind).toBe("too-large");
  });

  test("is a refused request for any other 4xx", async () => {
    expect(await classify(refusal(400, "InvalidRequest"))).toMatchObject({
      kind: "request",
      code: "InvalidRequest",
      status: 400,
    });
    expect((await classify(refusal(403, "Forbidden"))).kind).toBe("request");
  });

  test("is a refused request when our own check fails before it leaves", () => {
    const check = l.integer().safeParse("one");
    if (check.success) {
      expect.unreachable("The check passed.");
    }
    expect(toRemoteError(check.reason, "writes", NOW).kind).toBe("request");
  });

  test("tells a record that already exists and a missing blob apart", async () => {
    expect((await classify(refusal(400, "RecordAlreadyExists"))).kind).toBe(
      "exists",
    );
    expect((await classify(refusal(400, "BlobNotFound"))).kind).toBe(
      "blob-missing",
    );
  });
});

test("an error that is already classified stays the same", () => {
  const error = new RemoteError("exists", "RecordAlreadyExists");
  expect(toRemoteError(error, "writes", NOW)).toBe(error);
});

/**
 * Get the content identifier of a short text.
 *
 * @param text The content.
 * @returns The identifier, as a string.
 */
async function cidOf(text: string): Promise<string> {
  return (await cidForRawBytes(utf8(text))).toString();
}

describe("RecordSetHash", () => {
  test("gives the sums of the BLAKE3 lanes, hashed with SHA-256", async () => {
    const cid = await cidOf("a");
    const hash = new RecordSetHash();
    hash.add("commit", "k1", cid);
    hash.add("pack", "p1", cid);
    const sums = new DataView(new ArrayBuffer(2048));
    for (const path of ["commit/k1", "pack/p1"]) {
      const lanes = blake3(utf8(`software.mk.obsidian.${path}/${cid}`), {
        dkLen: 2048,
      });
      const view = new DataView(lanes.buffer, lanes.byteOffset);
      for (let at = 0; at < 2048; at += 2) {
        const sum = sums.getUint16(at, true) + view.getUint16(at, true);
        sums.setUint16(at, sum & 0xffff, true);
      }
    }
    expect(hash.digest()).toBe(hex(sha256(new Uint8Array(sums.buffer))));
  });

  test("depends on the records only, not on their order nor on removed ones", async () => {
    const [a, b] = [await cidOf("a"), await cidOf("b")];
    const one = new RecordSetHash();
    one.add("commit", "k1", a);
    one.add("keyring", "self", b);
    const two = new RecordSetHash();
    two.add("keyring", "self", a);
    two.add("keyring", "self", b);
    two.add("commit", "k1", a);
    expect(two.digest()).not.toBe(one.digest());
    two.remove("keyring", "self", a);
    expect(two.digest()).toBe(one.digest());
  });

  test("tells apart a key, a collection and a content", async () => {
    const [a, b] = [await cidOf("a"), await cidOf("b")];
    const digests = (
      [
        ["commit", "k", a],
        ["pack", "k", a],
        ["commit", "l", a],
        ["commit", "k", b],
      ] as const
    ).map(([collection, key, cid]) => {
      const hash = new RecordSetHash();
      hash.add(collection, key, cid);
      return hash.digest();
    });
    expect(new Set(digests).size).toBe(4);
  });

  test("goes on from a saved state, which later changes leave alone", async () => {
    const [a, b] = [await cidOf("a"), await cidOf("b")];
    const hash = new RecordSetHash();
    hash.add("commit", "k1", a);
    const state = hash.state();
    const before = hash.digest();
    hash.add("commit", "k2", b);
    expect(new RecordSetHash(state).digest()).toBe(before);
    const resumed = new RecordSetHash(state);
    resumed.add("commit", "k2", b);
    expect(resumed.digest()).toBe(hash.digest());
  });
});

/**
 * Open a store whose server is a function.
 *
 * @param answer The server: it gets the name of the method and the body.
 * @returns The store, a clock to move, and the requests received.
 */
function storeOn(answer: (name: string, body: string) => Response) {
  const clock = { now: NOW };
  const requests: string[] = [];
  const agent = {
    did: DID,
    fetchHandler: async (path: string, init: RequestInit) => {
      const name = /^\/xrpc\/([^?]+)/.exec(path)?.[1] ?? "";
      requests.push(name);
      return answer(name, typeof init.body === "string" ? init.body : "");
    },
  } as const;
  // The address of the account is public: it must not be looked up either.
  const noNetwork = () => Promise.reject(new Error("No network."));
  const space = SpaceClient.openSpace(
    software.mk.obsidian.space.main,
    `at:space/${DID}/software.mk.obsidian.space/3jzfcijpj2z2a`,
    { agent, fetch: noNetwork, safeFetch: noNetwork },
  );
  const store = new SpaceRemoteStore({
    space,
    client: new Client(agent),
    did: DID,
    now: () => clock.now,
  });
  return { store, clock, requests };
}

/**
 * Build the headers of a rate limit.
 *
 * @param policy The points and the window, as the server writes them.
 * @param remaining The points left.
 * @param seconds The seconds before the reset.
 * @returns The headers.
 */
function limit(policy: string, remaining: number, seconds: number) {
  return {
    "ratelimit-policy": policy,
    "ratelimit-remaining": String(remaining),
    "ratelimit-reset": String(NOW / 1000 + seconds),
  };
}

/**
 * A keyring of one slot.
 */
const keyring: KeyringRecord = {
  v: 1,
  keyId: new Uint8Array(16).fill(1),
  slots: [
    {
      kdf: { name: "hkdf-sha256", salt: new Uint8Array(16).fill(2) },
      wrapped: new Uint8Array(60).fill(3),
    },
  ],
  info: new Uint8Array([4]),
};

describe("SpaceRemoteStore and the budgets of the server", () => {
  /**
   * Answer a batch of creations.
   *
   * @param headers The additional headers.
   * @returns The successful response.
   */
  const written = (headers: Record<string, string>): Response =>
    Response.json(
      {
        results: [
          {
            $type: "com.atproto.space.applyWrites#createResult",
            uri: `at://${DID}/software.mk.obsidian.pack/p`,
            cid: "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
          },
        ],
      },
      { headers },
    );

  /**
   * The smallest batch.
   */
  const batch = [
    { collection: "pack" as const, key: "p", data: new Uint8Array([1]) },
  ];

  test("refuses a write that the points left cannot pay, until the reset", async () => {
    const { store, clock, requests } = storeOn(() =>
      written(limit("5000;w=3600", 2, 600)),
    );
    await store.applyWrites(batch);
    await expect(store.applyWrites(batch)).rejects.toMatchObject({
      kind: "waiting",
      budget: "writes",
      until: NOW + 600_000,
    });
    expect(requests).toHaveLength(1);
    clock.now = NOW + 600_000;
    await store.applyWrites(batch);
    expect(requests).toHaveLength(2);
  });

  test("does not take the limit of all requests for the one of writes", async () => {
    const { store, requests } = storeOn(() =>
      written(limit("3000;w=300", 0, 200)),
    );
    await store.applyWrites(batch);
    await store.applyWrites(batch);
    expect(requests).toHaveLength(2);
    await expect(store.getKeyring()).rejects.toMatchObject({
      kind: "waiting",
      budget: "other",
    });
  });

  test("ignores a policy that it does not know", async () => {
    const { store, requests } = storeOn(() => written(limit("10;w=7", 0, 200)));
    await store.applyWrites(batch);
    await store.applyWrites(batch);
    expect(requests).toHaveLength(2);
  });

  test("goes on reading and writing while the blobs wait", async () => {
    const { store, requests } = storeOn((name) =>
      name === "com.atproto.repo.uploadBlob"
        ? refusal(429, "RateLimitExceeded", { "retry-after": "3600" })
        : written({}),
    );
    const refused = {
      kind: "waiting",
      budget: "blobs",
      until: NOW + 3_600_000,
    };
    const bytes = new Uint8Array([1]);
    await expect(store.uploadBlob(bytes)).rejects.toMatchObject(refused);
    await expect(store.uploadBlob(bytes)).rejects.toMatchObject(refused);
    await store.applyWrites(batch);
    expect(requests).toEqual([
      "com.atproto.repo.uploadBlob",
      "com.atproto.space.applyWrites",
    ]);
  });

  test("pauses the readings, and not the blobs, when the token is refused", async () => {
    let refused = true;
    const { store, requests } = storeOn(() => {
      if (refused) {
        throw new OAuthResponseError(new Response("", { status: 429 }), {});
      }
      return refusal(413, "PayloadTooLarge");
    });
    const waiting = { kind: "waiting", budget: "other", until: NOW + 60_000 };
    const bytes = new Uint8Array([1]);
    await expect(store.uploadBlob(bytes)).rejects.toMatchObject(waiting);
    refused = false;
    await expect(store.getKeyring()).rejects.toMatchObject(waiting);
    expect(requests).toHaveLength(1);
    await expect(store.uploadBlob(bytes)).rejects.toMatchObject({
      kind: "too-large",
    });
  });

  test("never waits longer than the budget lasts when this clock is late", async () => {
    const { store } = storeOn(() => written(limit("5000;w=3600", 0, 90_000)));
    await store.applyWrites(batch);
    await expect(store.applyWrites(batch)).rejects.toMatchObject({
      until: NOW + 3_600_000,
    });
  });
});

describe("SpaceRemoteStore and what it cannot trust", () => {
  /**
   * Answer the reading of a record.
   *
   * @param value The record, in JSON.
   * @returns The successful response.
   */
  const record = (value: object): Response =>
    Response.json({
      uri: `at://${DID}/software.mk.obsidian.commit/k`,
      cid: "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
      value,
    });

  test("gives a malformed commit as an empty one, not as an absence", async () => {
    const { store } = storeOn(() =>
      record({
        $type: "software.mk.obsidian.commit",
        body: 1,
        blobs: [{ a: 1 }],
      }),
    );
    expect(await store.getCommit("k")).toEqual({
      key: "k",
      cid: "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
      body: new Uint8Array(0),
      blobs: [],
    });
  });

  test("keeps the unknown fields of a keyring and drops what is not a slot", async () => {
    const salt = { $bytes: "AAAA" };
    const { store } = storeOn(() =>
      record({
        $type: "software.mk.obsidian.keyring",
        v: 1,
        later: "x",
        keyId: "oops",
        slots: [null, 3, { kdf: { name: "new", salt, n: 1 }, wrapped: salt }],
      }),
    );
    expect((await store.getKeyring())?.record).toEqual({
      v: 1,
      later: "x",
      keyId: new Uint8Array(0),
      slots: [
        {
          kdf: { name: "new", salt: new Uint8Array(3), n: 1 },
          wrapped: new Uint8Array(3),
        },
      ],
      info: new Uint8Array(0),
    });
  });

  /**
   * Open a store whose server gives bytes for a blob, one answer after another.
   *
   * @param bodies The successive downloads, the last one for good.
   * @param other The function that answers any request for something else.
   * @returns A store with its own server.
   */
  const blobStore = (bodies: string[], other: () => Response) => {
    let turn = 0;
    return storeOn((name) =>
      name === "com.atproto.space.getBlob"
        ? new Response(bodies[Math.min(turn++, bodies.length - 1)], {
            headers: { "content-type": "application/octet-stream" },
          })
        : other(),
    ).store;
  };

  test("gives an altered blob as an empty one, like a malformed record", async () => {
    const store = blobStore(["b"], () => Response.json({ cids: [] }));
    const blob = { cid: await cidOf("a"), mimeType: "a/b", size: 1 };
    expect(await store.getBlob(blob)).toEqual(new Uint8Array(0));
  });

  test("does not call a blob altered when it only arrived damaged once", async () => {
    const store = blobStore(["b", "a"], () => Response.json({ cids: [] }));
    const blob = { cid: await cidOf("a"), mimeType: "a/b", size: 1 };
    expect(await store.getBlob(blob)).toEqual(utf8("a"));
  });

  test("does not call a blob altered when a portal answers for the server", async () => {
    const portal = () =>
      new Response("<html>", { headers: { "content-type": "text/html" } });
    const store = blobStore(["<html>"], portal);
    const blob = { cid: await cidOf("a"), mimeType: "a/b", size: 1 };
    await expect(store.getBlob(blob)).rejects.toMatchObject({
      name: "RemoteError",
      kind: "offline",
    });
  });

  test("empties a commit when one of its blobs is malformed, since positions shift", async () => {
    const blob = {
      $type: "blob",
      ref: { $link: await cidOf("a") },
      mimeType: "a/b",
      size: 1,
    };
    const body = { $bytes: "AQ" };
    const read = (blobs: unknown) =>
      storeOn(() =>
        record({ $type: "software.mk.obsidian.commit", body, blobs }),
      ).store.getCommit("k");
    expect(await read([blob])).toMatchObject({
      body: new Uint8Array([1]),
      blobs: [{ size: 1 }],
    });
    for (const blobs of [[{ a: 1 }, blob], [null, blob], "x"]) {
      expect(await read(blobs)).toMatchObject({
        body: new Uint8Array(0),
        blobs: [],
      });
    }
  });

  test("keeps a slot of a newer version that needs no salt", async () => {
    const slot = { kdf: { name: "new" }, wrapped: { $bytes: "AQ" } };
    const { store } = storeOn(() => record({ v: 1, slots: [slot] }));
    expect((await store.getKeyring())?.record.slots).toEqual([
      { kdf: { name: "new" }, wrapped: new Uint8Array([1]) },
    ]);
  });

  test("never takes a missing repository for a missing record", async () => {
    const { store } = storeOn(() => refusal(400, "RepoNotFound"));
    const blob = { cid: await cidOf("a"), mimeType: "a/b", size: 1 };
    // The server never looked for the record: an engine that believes it
    // absent would declare its content lost.
    for (const read of [
      () => store.getCommit("k"),
      () => store.getPack("p"),
      () => store.getBlob(blob),
      () => store.getKeyring(),
      () => store.listKeys("commit"),
      () => store.listCommits(),
      () => store.listBlobs(),
    ]) {
      await expect(read()).rejects.toMatchObject({
        kind: "stopped",
        reason: "vault-missing",
      });
    }
  });

  test.each([401, 403, 500, 502])(
    "never takes a %i for an absence, whatever its code says",
    async (status) => {
      const blob = { cid: await cidOf("a"), mimeType: "a/b", size: 1 };
      const reads: [string, (store: SpaceRemoteStore) => Promise<unknown>][] = [
        ["RecordNotFound", (store) => store.getCommit("k")],
        ["RecordNotFound", (store) => store.getPack("p")],
        ["RecordNotFound", (store) => store.getKeyring()],
        ["BlobNotFound", (store) => store.getBlob(blob)],
      ];
      for (const [code, read] of reads) {
        const { store } = storeOn(() => refusal(status, code));
        await expect(read(store)).rejects.toBeInstanceOf(RemoteError);
      }
    },
  );

  test("does not take any invalid request for a lost blob", async () => {
    const { store } = storeOn(() => refusal(400, "InvalidRequest"));
    const blob = { cid: await cidOf("a"), mimeType: "a/b", size: 1 };
    await expect(store.getBlob(blob)).rejects.toMatchObject({
      kind: "request",
    });
  });

  test("never takes an error of the server for an absent keyring", async () => {
    const { store } = storeOn(() => refusal(500, "InternalServerError"));
    await expect(store.getKeyring()).rejects.toMatchObject({ kind: "offline" });
  });

  test("treats a batch without its identifiers as a lost answer", async () => {
    const { store } = storeOn(() => Response.json({}));
    await expect(
      store.applyWrites([
        { collection: "pack", key: "p", data: new Uint8Array([1]) },
      ]),
    ).rejects.toMatchObject({ kind: "offline" });
  });
});

describe("SpaceRemoteStore and what it sends", () => {
  /**
   * Get the operations that a call sends.
   *
   * @param call The call to a store whose server refuses everything.
   * @returns The operations of the batch.
   */
  async function sent(
    call: (store: SpaceRemoteStore) => Promise<unknown>,
  ): Promise<{ $type: string; rkey: string; value: object }[]> {
    let body = "";
    const { store } = storeOn((_, request) => {
      body = request;
      return refusal(400, "RecordAlreadyExists");
    });
    await expect(call(store)).rejects.toMatchObject({ kind: "exists" });
    return (JSON.parse(body) as { writes: never[] }).writes;
  }

  test("types each record, and cites the blobs of a commit", async () => {
    const cid = await cidOf("a");
    const writes = await sent((store) =>
      store.applyWrites([
        { collection: "pack", key: "p", data: new Uint8Array([1]) },
        {
          collection: "commit",
          key: "c",
          body: new Uint8Array([2]),
          blobs: [{ cid, mimeType: "application/octet-stream", size: 5 }],
        },
      ]),
    );
    expect(writes.map(({ rkey, value }) => [rkey, value])).toEqual([
      [
        "p",
        { $type: "software.mk.obsidian.pack", v: 1, data: { $bytes: "AQ" } },
      ],
      [
        "c",
        {
          $type: "software.mk.obsidian.commit",
          v: 1,
          body: { $bytes: "Ag" },
          blobs: [
            {
              $type: "blob",
              ref: { $link: parseCid(cid).toString() },
              mimeType: "application/octet-stream",
              size: 5,
            },
          ],
        },
      ],
    ]);
  });

  test("leaves no slot in the marker of a generation", async () => {
    const writes = await sent((store) => store.replaceKeyring(keyring, 3));
    const marker = writes.find(({ rkey }) => rkey === "gen-3");
    expect(marker?.$type).toBe("com.atproto.space.applyWrites#create");
    expect(marker?.value).toMatchObject({ slots: [], info: { $bytes: "" } });
    const self = writes.find(({ rkey }) => rkey === "self");
    expect(self?.$type).toBe("com.atproto.space.applyWrites#update");
    expect(self?.value).toMatchObject({ slots: [{}] });
  });
});
