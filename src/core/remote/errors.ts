import {
  LexValidationError,
  XrpcInvalidResponseError,
  XrpcResponseError,
} from "@atproto/lex";
import {
  isExpectedSessionError,
  OAuthResponseError,
} from "@atproto/oauth-client";
import type { StopReason } from "../contracts.js";

/**
 * The three families of requests that a server counts apart.
 */
export type Budget = "blobs" | "writes" | "other";

/**
 * The classes of a failed request, by what the caller must do about them.
 */
export type RemoteErrorKind =
  | "session"
  | "stopped"
  | "waiting"
  | "offline"
  | "exists"
  | "blob-missing"
  | "too-large"
  | "request";

/**
 * What is known of a failed request, beyond its class.
 */
export interface RemoteErrorDetails {
  /**
   * The HTTP status, when the server answered.
   */
  status?: number;

  /**
   * The reason for which synchronization has to stop.
   */
  reason?: StopReason;

  /**
   * The time in milliseconds before which a new request is useless.
   */
  until?: number;

  /**
   * The family of requests that has to wait.
   */
  budget?: Budget;

  /**
   * The original error.
   */
  cause?: unknown;
}

/**
 * The only error that a remote store rejects with.
 */
export class RemoteError extends Error {
  /**
   * The class of the failure.
   */
  readonly kind: RemoteErrorKind;

  /**
   * The precise name of the failure, given by the server when it answered.
   */
  readonly code: string;

  /**
   * The HTTP status, when the server answered.
   */
  readonly status?: number;

  /**
   * The reason for which synchronization has to stop.
   */
  readonly reason?: StopReason;

  /**
   * The time in milliseconds before which a new request is useless.
   */
  readonly until?: number;

  /**
   * The family of requests that has to wait.
   */
  readonly budget?: Budget;

  /**
   * The original error.
   */
  readonly cause?: unknown;

  /**
   * Create a new remote error instance.
   *
   * @param kind The class of the failure.
   * @param code The precise name of the failure.
   * @param details What else is known of the failure.
   */
  constructor(
    kind: RemoteErrorKind,
    code: string,
    details: RemoteErrorDetails = {},
  ) {
    const { cause } = details;
    super(cause instanceof Error ? `${code}: ${cause.message}` : code);
    this.name = "RemoteError";
    this.kind = kind;
    this.code = code;
    this.status = details.status;
    this.reason = details.reason;
    this.until = details.until;
    this.budget = details.budget;
    this.cause = cause;
  }
}

/**
 * The wait after a refusal that does not say how long it lasts.
 */
const DEFAULT_WAIT = 60_000;

/**
 * The longest wait to believe, the length of the longest budget of a server.
 */
const LONGEST_WAIT = 86_400_000;

/**
 * The number of nested causes to look at, so that a cycle cannot trap us.
 */
const LONGEST_CHAIN = 10;

/**
 * The codes that say that the token is refused, whatever the status.
 */
const SESSION_CODES = new Set([
  "ScopeMissingError",
  "InvalidToken",
  "ExpiredToken",
]);

/**
 * The codes that no new request and no new sign-in can solve.
 */
const STOP_REASONS = new Map<string, StopReason>([
  ["RepoNotFound", "vault-missing"],
  ["SpaceNotFound", "vault-missing"],
  ["SpaceDeleted", "vault-missing"],
  ["AppNotAuthorized", "app-refused"],
  ["AccountTakedown", "account-unavailable"],
  ["AccountDeactivated", "account-unavailable"],
  ["RepoTakendown", "account-unavailable"],
  ["RepoSuspended", "account-unavailable"],
  ["RepoDeactivated", "account-unavailable"],
]);

/**
 * List an error and its causes, outermost first.
 *
 * @param error The error to unwrap.
 * @returns The errors of the chain.
 */
function causesOf(error: unknown): Error[] {
  const chain: Error[] = [];
  let current = error;
  while (current instanceof Error && chain.length < LONGEST_CHAIN) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

/**
 * Get the time at which a refused request may be sent again.
 *
 * @param headers The headers of the refusal.
 * @param now The current time in milliseconds.
 * @returns The time in milliseconds, always in the future.
 */
function resumeTime(headers: Headers, now: number): number {
  const after = headers.get("retry-after")?.trim() ?? "";
  // A length of time comes first: it does not depend on the local clock.
  const candidates = [
    /^\d+$/.test(after) ? now + Number(after) * 1000 : Date.parse(after),
    Number(headers.get("ratelimit-reset") ?? Number.NaN) * 1000,
  ];
  const until =
    candidates.find((time) => Number.isFinite(time) && time > now) ??
    now + DEFAULT_WAIT;
  return Math.min(until, now + LONGEST_WAIT);
}

/**
 * Convert a failure of any origin into a remote error.
 *
 * @param error The failure of the request.
 * @param route The family of the request.
 * @param now The current time in milliseconds.
 * @returns The classified error.
 */
export function toRemoteError(
  error: unknown,
  route: Budget,
  now: number,
): RemoteError {
  if (error instanceof RemoteError) {
    return error;
  }
  const chain = causesOf(error);
  if (chain.some(isExpectedSessionError)) {
    return new RemoteError("session", "SessionEnded", { cause: error });
  }
  const answer = chain.find(
    (item): item is XrpcResponseError | XrpcInvalidResponseError =>
      item instanceof XrpcResponseError ||
      item instanceof XrpcInvalidResponseError,
  );
  if (answer) {
    return fromAnswer(answer, error, route, now);
  }
  // The token endpoint answers in its own format. Only these two answers mean
  // something for the user: any other one is a server that does not work.
  const refusal = chain.find((item) => item instanceof OAuthResponseError);
  if (refusal?.status === 401) {
    return new RemoteError("session", refusal.error ?? "Unauthorized", {
      status: 401,
      cause: error,
    });
  }
  if (refusal?.status === 429) {
    // The token is needed by every request, whatever the one that asked.
    return waiting(refusal.headers, error, "other", now);
  }
  // Our own request does not match its schema: sending it again is useless.
  if (chain.some((item) => item instanceof LexValidationError)) {
    return new RemoteError("request", "InvalidRequest", { cause: error });
  }
  return new RemoteError("offline", "NetworkError", { cause: error });
}

/**
 * Create the error of a request that came too early.
 *
 * @param headers The headers of the refusal.
 * @param cause The original error.
 * @param route The family of the request.
 * @param now The current time in milliseconds.
 * @returns The error, with the time to wait for.
 */
function waiting(
  headers: Headers,
  cause: unknown,
  route: Budget,
  now: number,
): RemoteError {
  return new RemoteError("waiting", "RateLimitExceeded", {
    status: 429,
    until: resumeTime(headers, now),
    budget: route,
    cause,
  });
}

/**
 * Classify an answer of the server.
 *
 * @param answer The error that holds the response.
 * @param cause The original error.
 * @param route The family of the request.
 * @param now The current time in milliseconds.
 * @returns The classified error.
 */
function fromAnswer(
  answer: XrpcResponseError | XrpcInvalidResponseError,
  cause: unknown,
  route: Budget,
  now: number,
): RemoteError {
  const code: string = answer.error;
  const { status, headers } = answer.response;
  const details = { status, cause };
  if (status >= 500) {
    // Whatever it says, a server that does not work proves nothing.
    return new RemoteError("offline", code, details);
  }
  // An unavailable account is also a 401, but signing in again cannot help.
  const reason = STOP_REASONS.get(code);
  if (reason) {
    return new RemoteError("stopped", code, { ...details, reason });
  }
  if (status === 401 || SESSION_CODES.has(code)) {
    return new RemoteError("session", code, details);
  }
  if (status === 429) {
    return waiting(headers, cause, route, now);
  }
  if (code === "RecordAlreadyExists") {
    return new RemoteError("exists", code, details);
  }
  if (code === "BlobNotFound") {
    return new RemoteError("blob-missing", code, details);
  }
  if (status === 413) {
    return new RemoteError("too-large", code, details);
  }
  // 408 and 425 are 4xx only by name: the same request may pass later.
  if (status >= 400 && status !== 408 && status !== 425) {
    return new RemoteError("request", code, details);
  }
  return new RemoteError("offline", code, details);
}
