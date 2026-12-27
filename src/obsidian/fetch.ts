import type { RequestUrlParam, RequestUrlResponse } from "obsidian";

/**
 * The time to wait for an answer, in milliseconds.
 */
const TIMEOUT = 30_000;

/**
 * The time to wait for the token endpoint, in milliseconds.
 *
 * A refresh token works once: giving up on an answer that was on its way loses
 * the session.
 */
const TOKEN_TIMEOUT = 120_000;

/**
 * The slowest network that a transfer supports, in bytes per millisecond.
 */
const SLOWEST_RATE = 32;

/**
 * The size of the largest blob that a server gives, in bytes.
 */
const LARGEST_BLOB = 5 * 1024 * 1024;

/**
 * The statuses whose response cannot have a body.
 */
const EMPTY_STATUSES = [204, 205, 304];

/**
 * The function of Obsidian that sends a request without CORS.
 */
export type SendRequest = (
  request: RequestUrlParam,
) => Promise<RequestUrlResponse>;

/**
 * The failure of a request that got no usable answer.
 *
 * The sign-in library deletes the session on a `TypeError`, which is what the
 * native `fetch` throws offline: ours only throws this class.
 */
export class RequestError extends Error {
  /**
   * The nature of the failure: no network, no answer in time, a request that
   * the caller gave up, or one that cannot be sent at all.
   */
  readonly kind: "network" | "timeout" | "aborted" | "invalid";

  /**
   * The underlying error, when there is one.
   */
  readonly cause: unknown;

  /**
   * Create a new request error instance.
   *
   * @param kind The nature of the failure.
   * @param message The technical message.
   * @param cause The underlying error.
   */
  constructor(kind: RequestError["kind"], message: string, cause?: unknown) {
    super(message);
    this.name = "RequestError";
    this.kind = kind;
    this.cause = cause;
  }
}

/**
 * Determine if a request spends a code or a refresh token.
 *
 * The address of the token endpoint is free, but not its parameters.
 *
 * @param request The request to send.
 * @param body The content of the request.
 * @returns Whether it goes to a token endpoint.
 */
function isTokenRequest(request: Request, body: ArrayBuffer): boolean {
  const type = request.headers.get("content-type") ?? "";
  return (
    type.startsWith("application/x-www-form-urlencoded") &&
    /(?:^|&)grant_type=/.test(new TextDecoder().decode(body))
  );
}

/**
 * Get the time that an answer may take.
 *
 * @param request The request to send.
 * @param body The content of the request.
 * @returns The time in milliseconds.
 */
function timeoutOf(request: Request, body: ArrayBuffer): number {
  if (isTokenRequest(request, body)) {
    return TOKEN_TIMEOUT;
  }
  // The size of a blob is only known once it arrived.
  const received = new URL(request.url).pathname.endsWith(".getBlob")
    ? LARGEST_BLOB
    : 0;
  return TIMEOUT + (body.byteLength + received) / SLOWEST_RATE;
}

/**
 * Convert the answer of Obsidian into a standard response.
 *
 * @param answer The answer of Obsidian.
 * @returns The response, whose address stays unknown.
 */
function toResponse(answer: RequestUrlResponse): Response {
  const headers = new Headers();
  // The desktop application gives a list for a repeated header, in spite of
  // the type.
  const entries = Object.entries(
    answer.headers as Record<string, string | string[]>,
  );
  for (const [name, value] of entries) {
    try {
      headers.set(name, [value].flat().join(", "));
    } catch {
      // A header that cannot be represented must not lose an answer that may
      // hold the only copy of a new token.
    }
  }
  const { status } = answer;
  const body = EMPTY_STATUSES.includes(status) ? null : answer.arrayBuffer;
  return new Response(body, { status, headers });
}

/**
 * Wait for an answer, for a limited time.
 *
 * Nothing stops a request of Obsidian: its late answer is ignored.
 *
 * @param answer The answer to wait for.
 * @param host The server, to name it in the failure.
 * @param signal The signal of the caller.
 * @param timeout The longest wait, in milliseconds.
 * @returns The answer.
 *
 * @throws {RequestError} When the request fails, lasts too long or is given up.
 */
function waitFor(
  answer: Promise<RequestUrlResponse>,
  host: string,
  signal: AbortSignal,
  timeout: number,
): Promise<RequestUrlResponse> {
  return new Promise((resolve, reject) => {
    const settle = (action: () => void) => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      action();
    };
    const fail = (
      kind: RequestError["kind"],
      message: string,
      cause?: unknown,
    ) => {
      settle(() => reject(new RequestError(kind, message, cause)));
    };
    const abort = () =>
      fail("aborted", `The request to ${host} was given up.`, signal.reason);
    const timer = window.setTimeout(
      () => fail("timeout", `${host} did not answer in time.`),
      timeout,
    );
    signal.addEventListener("abort", abort);
    answer.then(
      (value) => settle(() => resolve(value)),
      (error: unknown) =>
        fail("network", `The request to ${host} failed.`, error),
    );
  });
}

/**
 * Build a `fetch` on the function of Obsidian that ignores CORS.
 *
 * It follows redirects even when asked not to, since Obsidian gives no choice.
 *
 * @param send The function of Obsidian.
 * @returns The function to give to every client, which only rejects with a
 * `RequestError`.
 */
export function createFetch(send: SendRequest): typeof fetch {
  return async (input, init) => {
    try {
      const request = new Request(input, init);
      const { host } = new URL(request.url);
      if (request.signal.aborted) {
        throw new RequestError(
          "aborted",
          `The request to ${host} was given up.`,
          request.signal.reason,
        );
      }
      const body = await request.arrayBuffer();
      const headers: Record<string, string> = {};
      request.headers.forEach((value, name) => {
        headers[name] = value;
      });
      // Obsidian has its own parameter for this header, and writes it itself.
      const { "content-type": contentType, ...others } = headers;
      const answer = send({
        url: request.url,
        method: request.method,
        contentType,
        headers: others,
        // Only an exact buffer is sent: a view would be dropped in silence.
        body: body.byteLength > 0 ? body : undefined,
        throw: false,
      });
      return toResponse(
        await waitFor(answer, host, request.signal, timeoutOf(request, body)),
      );
    } catch (error) {
      throw error instanceof RequestError
        ? error
        : new RequestError("invalid", "The request cannot be sent.", error);
    }
  };
}
