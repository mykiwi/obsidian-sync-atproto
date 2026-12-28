// Import this file before any other: the sign-in library creates a
// `BroadcastChannel` as soon as it loads, and calls the other functions without
// a check. WebKit has all of them since version 15.4 only.

/**
 * An object whose members may be missing, in spite of its type.
 */
type Loose = Record<string, unknown>;

/**
 * The channel to the other windows of a browser, which Obsidian does not have.
 */
class SilentChannel {
  /**
   * Send a message to nobody.
   */
  postMessage(): void {}

  /**
   * Ignore a listener, since no message ever comes.
   */
  addEventListener(): void {}

  /**
   * Forget a listener that was ignored.
   */
  removeEventListener(): void {}

  /**
   * Release nothing.
   */
  close(): void {}
}

/**
 * Get the item of a list, counted from the end when the position is negative.
 *
 * @param this The list or text to read.
 * @param position The position of the item.
 * @returns The item, or `undefined` outside of the list.
 */
function at(this: ArrayLike<unknown>, position: number): unknown {
  const index = Math.trunc(position) || 0;
  return this[index < 0 ? index + this.length : index];
}

/**
 * Throw the reason of an abort, when there was one.
 *
 * @param this The signal to check.
 *
 * @throws {Error} When the signal is aborted.
 */
function throwIfAborted(this: AbortSignal): void {
  if (this.aborted) {
    const reason: unknown = this.reason;
    throw reason instanceof Error
      ? reason
      : new DOMException("The operation was aborted.", "AbortError");
  }
}

/**
 * Add the functions that this platform does not have.
 */
function install(): void {
  const missing: [target: unknown, name: string, value: unknown][] = [
    [window, "BroadcastChannel", SilentChannel],
    [AbortSignal.prototype, "throwIfAborted", throwIfAborted],
    [
      Object,
      "hasOwn",
      (target: object, key: PropertyKey) =>
        Object.prototype.hasOwnProperty.call(target, key),
    ],
    [Array.prototype, "at", at],
    [String.prototype, "at", at],
  ];
  for (const [target, name, value] of missing) {
    if ((target as Loose)[name] === undefined) {
      // Not enumerable, so that a `for in` over a list stays as it was.
      Object.defineProperty(target, name, {
        value,
        configurable: true,
        writable: true,
      });
    }
  }
}

install();
