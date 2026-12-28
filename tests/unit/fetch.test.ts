import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RequestError } from "../../src/core/errors.js";
import { createFetch, type SendRequest } from "../../src/obsidian/fetch.js";

/**
 * The address of a server that does not exist.
 */
const SERVER = "https://pds.example/xrpc/";

/**
 * The parameters that spend a refresh token.
 */
const TOKEN_REQUEST = {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: "client_id=x&grant_type=refresh_token&refresh_token=once",
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * Answer as Obsidian does.
 *
 * @param parts What differs from an empty success.
 * @returns All the fields that Obsidian gives.
 */
function answer(parts: Partial<RequestUrlResponse> = {}): RequestUrlResponse {
  return {
    status: 200,
    headers: {},
    arrayBuffer: new ArrayBuffer(0),
    text: "",
    json: null,
    ...parts,
  };
}

/**
 * Wait for a request to fail.
 *
 * @param request The request that should fail.
 * @returns The error.
 *
 * @throws {Error} When the request succeeds.
 */
async function failureOf(request: Promise<Response>): Promise<RequestError> {
  const error: unknown = await request.then(
    () => new Error("The request succeeded."),
    (reason: unknown) => reason,
  );
  if (!(error instanceof RequestError)) {
    throw error;
  }
  // The sign-in library deletes the session on this class.
  expect(error).not.toBeInstanceOf(TypeError);
  return error;
}

/**
 * Measure how long a request without an answer lasts.
 *
 * @param url The address to reach.
 * @param init The other parameters of the request.
 * @returns The time in seconds.
 */
async function patienceFor(url: string, init?: RequestInit): Promise<number> {
  const start = Date.now();
  const silent = createFetch(() => new Promise(() => undefined));
  const failure = failureOf(silent(url, init));
  await vi.runAllTimersAsync();
  expect((await failure).kind).toBe("timeout");
  return (Date.now() - start) / 1000;
}

describe("a request", () => {
  test("carries its address, method, headers and exact bytes", async () => {
    const sent: RequestUrlParam[] = [];
    const send: SendRequest = async (request) => {
      sent.push(request);
      return answer();
    };
    // A view on a part of a buffer, which Obsidian would not send.
    const body = new Uint8Array([9, 1, 2, 9]).subarray(1, 3);
    await createFetch(send)(
      new Request(`${SERVER}upload?a=b`, { method: "POST", body }),
      { headers: { DPoP: "proof", "Content-Type": "application/x-test" } },
    );
    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request).toMatchObject({
      url: `${SERVER}upload?a=b`,
      method: "POST",
      contentType: "application/x-test",
      headers: { dpop: "proof" },
      throw: false,
    });
    expect(request?.body).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(request?.body as ArrayBuffer)]).toEqual([1, 2]);
  });

  test("has no body when there is nothing to send", async () => {
    const sent: RequestUrlParam[] = [];
    const send = createFetch(async (request) => {
      sent.push(request);
      return answer();
    });
    await send(SERVER);
    await send(new URL(SERVER), { method: "POST" });
    expect(sent.map(({ method, body }) => [method, body])).toEqual([
      ["GET", undefined],
      ["POST", undefined],
    ]);
  });
});

describe("an answer", () => {
  test("keeps the status, the bytes and the headers, whatever their case", async () => {
    const { buffer } = new Uint8Array([0, 255, 7]);
    const send = createFetch(async () =>
      answer({
        status: 401,
        headers: {
          "DPoP-Nonce": "next",
          // A list, which the desktop application gives in spite of the type.
          "set-cookie": ["a=1", "b=2"] as unknown as string,
        },
        arrayBuffer: buffer,
      }),
    );
    const response = await send(SERVER);
    expect(response.status).toBe(401);
    expect(response.headers.get("dpop-nonce")).toBe("next");
    expect(response.headers.get("set-cookie")).toBe("a=1, b=2");
    expect(await response.arrayBuffer()).toEqual(buffer);
  });

  test("without a body is accepted for the statuses that forbid one", async () => {
    for (const status of [204, 205, 304]) {
      const response = await createFetch(async () => answer({ status }))(
        SERVER,
      );
      expect(response.status).toBe(status);
      expect(response.body).toBeNull();
    }
  });

  test("is not lost because of a header that cannot be represented", async () => {
    const { buffer } = new TextEncoder().encode("the new token");
    const send = createFetch(async () =>
      answer({
        headers: { "x-name": "caf\u00e9 \u2615", "bad name": "1", good: "2" },
        arrayBuffer: buffer,
      }),
    );
    const response = await send(SERVER, TOKEN_REQUEST);
    expect(response.headers.get("good")).toBe("2");
    expect(await response.text()).toBe("the new token");
  });
});

describe("a failure", () => {
  const causes: [string, SendRequest, RequestError["kind"]][] = [
    [
      "the network is down",
      () => Promise.reject(new TypeError("Failed to fetch")),
      "network",
    ],
    [
      "Obsidian rejects with something else than an error",
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- The native part of the application may do it.
      () => Promise.reject("net::ERR_INTERNET_DISCONNECTED"),
      "network",
    ],
    [
      "Obsidian throws at once",
      () => {
        throw new TypeError("Not supported");
      },
      "invalid",
    ],
    [
      "the status does not exist",
      () => Promise.resolve(answer({ status: 0 })),
      "invalid",
    ],
    [
      "there is no answer at all",
      () => Promise.resolve(undefined as unknown as RequestUrlResponse),
      "invalid",
    ],
  ];

  test.each(causes)("is never a TypeError when %s", async (_, send, kind) => {
    const error = await failureOf(createFetch(send)(SERVER));
    expect(error.kind).toBe(kind);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("is never a TypeError when the request itself is wrong", async () => {
    const send = createFetch(async () => answer());
    const wrong: Promise<Response>[] = [
      send("not an address"),
      send(SERVER, { headers: { "bad name": "1" } }),
      send(SERVER, { method: "GET", body: "text" }),
    ];
    for (const request of wrong) {
      expect((await failureOf(request)).kind).toBe("invalid");
    }
  });

  test("names the server and keeps the cause, without the address", async () => {
    const cause = new Error("ERR_NAME_NOT_RESOLVED");
    const send = createFetch(() => Promise.reject(cause));
    const error = await failureOf(send(`${SERVER}?secret=1`));
    expect(error.cause).toBe(cause);
    expect(error.message).toContain("pds.example");
    expect(error.message).not.toContain("secret");
  });
});

describe("a request without an answer", () => {
  test("stops after 30 seconds", async () => {
    expect(await patienceFor(SERVER)).toBe(30);
    expect(await patienceFor(SERVER, { method: "POST", body: "{}" })).toBe(30);
  });

  test("gets two minutes when it spends a refresh token or a code", async () => {
    expect(await patienceFor(SERVER, TOKEN_REQUEST)).toBe(120);
    const body = new URLSearchParams({ grant_type: "authorization_code" });
    expect(await patienceFor(SERVER, { method: "POST", body })).toBe(120);
    // The other forms of the sign-in can be sent again.
    const other = new URLSearchParams({ response_type: "code" });
    expect(await patienceFor(SERVER, { method: "POST", body: other })).toBe(30);
  });

  test("gets more time for a blob, sent or received", async () => {
    const upload = (size: number) =>
      patienceFor(SERVER, { method: "POST", body: new Uint8Array(size) });
    const [small, large] = [await upload(2 ** 20), await upload(2 ** 22)];
    expect(small).toBeGreaterThan(60);
    expect(large - 30).toBeCloseTo((small - 30) * 4);
    const download = `${SERVER}com.atproto.space.getBlob?cid=x`;
    expect(await patienceFor(download)).toBeGreaterThan(large);
  });

  test("is given up as soon as the caller wants it", async () => {
    let sent = 0;
    const send = createFetch(() => {
      sent += 1;
      return new Promise(() => undefined);
    });
    const controller = new AbortController();
    const failure = failureOf(send(SERVER, { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort(new TypeError("changed my mind"));
    expect((await failure).kind).toBe("aborted");
    expect(vi.getTimerCount()).toBe(0);
    const late = await failureOf(send(SERVER, { signal: controller.signal }));
    expect(late.kind).toBe("aborted");
    expect(sent).toBe(1);
  });

  test("changes nothing when its answer comes too late", async () => {
    let reject: (error: Error) => void = () => undefined;
    const send = createFetch(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    const failure = failureOf(send(SERVER));
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await failure).kind).toBe("timeout");
    // An unhandled rejection would fail the whole run.
    reject(new Error("too late"));
    await vi.runAllTimersAsync();
  });
});
