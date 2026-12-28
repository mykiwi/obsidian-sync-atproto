import "fake-indexeddb/auto";
import {
  type InternalStateData,
  type Session,
  WebcryptoKey,
} from "@atproto/oauth-client-browser";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AUTH_CONFIG } from "../../src/core/auth/config.js";
import { Authenticator, readReturn } from "../../src/core/auth/session.js";
import { IndexedDbAuthDatabase } from "../../src/obsidian/auth-database.js";
import { StoreError } from "../../src/core/errors.js";

/**
 * The parameters that a server gives back.
 */
const PARAMETERS = {
  state: "eU7MI6xnPxUkvvSItVq1pw",
  iss: "https://pds.example",
  code: "cod-78352d6b",
};

/**
 * The same parameters, as they are written in an address.
 */
const QUERY = new URLSearchParams(PARAMETERS).toString();

/**
 * One hour, in milliseconds.
 */
const HOUR = 3_600_000;

afterEach(() => vi.unstubAllGlobals());

/**
 * Create a key as the sign-in does.
 *
 * @returns A key pair whose private part cannot be exported.
 */
async function newKey(): Promise<WebcryptoKey> {
  const algorithm = { name: "ECDSA", namedCurve: "P-256" };
  return WebcryptoKey.fromKeypair(
    await crypto.subtle.generateKey(algorithm, false, ["sign", "verify"]),
    "key-1",
  );
}

/**
 * Create a sign-in that waits for the user.
 *
 * @returns The data to keep.
 */
async function newSignIn(): Promise<InternalStateData> {
  return {
    iss: PARAMETERS.iss,
    dpopKey: await newKey(),
    authMethod: { method: "none" },
    verifier: "secret",
  };
}

describe("the return of the user", () => {
  test.each([
    ["the hosted page", `https://vault.example.org/callback.html#${QUERY}`],
    ["the local page", `http://127.0.0.1:43117/callback#${QUERY}`],
    ["a page with a query", `http://127.0.0.1:43117/callback?${QUERY}`],
    ["the link to Obsidian", `obsidian://atproto-oauth?${QUERY}`],
    ["the parameters alone", QUERY],
    ["spaces and quotes around", `  "<http://127.0.0.1/callback#${QUERY}>"\n`],
    [
      "a line cut by a mail",
      `http://127.0.0.1/callback#${QUERY.replace("&code", "\r\n  &code")}`,
    ],
    [
      "an address that the browser made readable",
      "http://127.0.0.1/callback#state=eU7MI6xnPxUkvvSItVq1pw&iss=https://pds.example&code=cod-78352d6b",
    ],
    ["the parameters of a link", { action: "atproto-oauth", ...PARAMETERS }],
  ])("is read from %s", (_, input) => {
    expect(Object.fromEntries(readReturn(input))).toEqual(PARAMETERS);
  });

  test("keeps the reason of a refusal, and drops what is not a parameter", () => {
    const refusal = {
      state: "s",
      error: "access_denied",
      error_description: "The user rejected the request",
    };
    const more = { ...refusal, vault: "Notes", response: "x", action: "a" };
    expect(Object.fromEntries(readReturn(more))).toEqual(refusal);
  });

  test("is refused when it is not one", async () => {
    const auth = new Authenticator({
      config: AUTH_CONFIG,
      database: new IndexedDbAuthDatabase("wrong-links"),
      fetch: () => Promise.reject(new Error("No request is needed.")),
    });
    for (const input of ["", "hello", "https://example.org/", {}]) {
      await expect(auth.finish(input, null)).rejects.toMatchObject({
        kind: "invalid-link",
      });
    }
    await expect(auth.finish(QUERY, null)).rejects.toMatchObject({
      kind: "unknown-request",
      message: expect.stringContaining(
        "Open the vault where you started",
      ) as string,
    });
  });
});

describe("the database of the sign-in", () => {
  test("gives back a key that signs, and that nobody can export", async () => {
    const session: Session = {
      dpopKey: await newKey(),
      authMethod: { method: "none" },
      tokenSet: {
        iss: PARAMETERS.iss,
        sub: "did:plc:zjgxdpkc7kdqyqwdxxwmepdk",
        aud: "https://pds.example",
        scope: "atproto",
        refresh_token: "once",
        access_token: "token",
        token_type: "DPoP",
      },
    };
    const { sub } = session.tokenSet;
    await new IndexedDbAuthDatabase("keys").sessions.set(sub, session);
    const again = new IndexedDbAuthDatabase("keys");
    const read = await again.sessions.get(sub);
    expect(read?.tokenSet).toEqual(session.tokenSet);
    expect(read?.dpopKey.bareJwk).toEqual(session.dpopKey.bareJwk);
    const pair = (read?.dpopKey as WebcryptoKey).cryptoKeyPair;
    expect(pair.privateKey.extractable).toBe(false);
    const algorithm = { name: "ECDSA", hash: "SHA-256" };
    const data = new Uint8Array([1, 2, 3]);
    const { publicKey } = (session.dpopKey as WebcryptoKey).cryptoKeyPair;
    const signature = await crypto.subtle.sign(
      algorithm,
      pair.privateKey,
      data,
    );
    expect(
      await crypto.subtle.verify(algorithm, publicKey, signature, data),
    ).toBe(true);
    expect(await again.accounts()).toEqual([sub]);
    await again.sessions.del(sub);
    expect(
      await new IndexedDbAuthDatabase("keys").sessions.get(sub),
    ).toBeUndefined();
  });

  test("tells a sign-in that came too late from one that it never saw", async () => {
    let now = 1_000_000 * HOUR;
    const database = new IndexedDbAuthDatabase("late", () => now);
    await database.states.set("s", await newSignIn());
    now += HOUR - 1;
    expect(await database.statusOf("s")).toBe("pending");
    expect((await database.states.get("s"))?.verifier).toBe("secret");
    now += 1;
    expect(await database.statusOf("s")).toBe("expired");
    expect(await database.states.get("s")).toBeUndefined();
    expect(await database.statusOf("other")).toBe("unknown");
    const auth = new Authenticator({
      config: AUTH_CONFIG,
      database,
      fetch: () => Promise.reject(new Error("No request is needed.")),
    });
    await expect(auth.finish("?state=s&code=c", null)).rejects.toMatchObject({
      kind: "expired",
    });
  });

  test("forgets the sign-ins of the day before when a new one starts", async () => {
    let now = 1_000_000 * HOUR;
    const database = new IndexedDbAuthDatabase("old", () => now);
    await database.states.set("first", await newSignIn());
    now += 23 * HOUR;
    await database.states.set("second", await newSignIn());
    expect(await database.statusOf("first")).toBe("expired");
    now += 2 * HOUR;
    await database.states.set("third", await newSignIn());
    expect(await database.statusOf("first")).toBe("unknown");
    expect(await database.statusOf("second")).toBe("expired");
    expect(await database.statusOf("third")).toBe("pending");
  });

  test("does not come back once it was deleted", async () => {
    const names = async () =>
      (await indexedDB.databases()).map(({ name }) => name);
    const database = new IndexedDbAuthDatabase("gone");
    await database.states.set("s", await newSignIn());
    database.end();
    await expect(
      database.states.set("t", await newSignIn()),
    ).rejects.toBeInstanceOf(StoreError);
    expect(await database.statusOf("s")).toBe("pending");
    await database.destroy();
    // What a request in flight may still try.
    expect(await database.statusOf("s")).toBe("unknown");
    expect(await database.sessions.get("did:plc:a")).toBeUndefined();
    await database.states.del("s");
    await expect(
      database.states.set("s", await newSignIn()),
    ).rejects.toBeInstanceOf(StoreError);
    expect(await names()).not.toContain("gone");
  });

  test("fails with its own error, that never costs a session", async () => {
    const database = new IndexedDbAuthDatabase("broken");
    vi.stubGlobal("indexedDB", {
      open: () => {
        throw new TypeError("The database is not available.");
      },
    });
    for (const work of [
      database.sessions.get("did:plc:a"),
      database.states.del("s"),
      database.accounts(),
    ]) {
      await expect(work).rejects.toBeInstanceOf(StoreError);
    }
    vi.unstubAllGlobals();
    // A value that the database cannot copy.
    const wrong = { dpopKey: await newKey(), verifier: () => 1 };
    await expect(
      database.states.set("s", wrong as unknown as InternalStateData),
    ).rejects.toBeInstanceOf(StoreError);
  });
});
