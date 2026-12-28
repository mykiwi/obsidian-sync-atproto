/**
 * The failure of a local store.
 */
export class StoreError extends Error {
  /**
   * The nature of the failure: the database cannot be opened, its connection
   * is closed, or an operation failed without any effect.
   */
  readonly kind: "unavailable" | "closed" | "failed";

  /**
   * The underlying error, when there is one.
   */
  readonly cause: unknown;

  /**
   * Create a new store error instance.
   *
   * @param kind The nature of the failure.
   * @param message The technical message.
   * @param cause The underlying error.
   */
  constructor(kind: StoreError["kind"], message: string, cause?: unknown) {
    super(message);
    this.name = "StoreError";
    this.kind = kind;
    this.cause = cause;
  }
}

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
