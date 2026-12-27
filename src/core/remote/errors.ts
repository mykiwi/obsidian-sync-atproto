/**
 * The class of a request error.
 */
export type ErrorClass =
  | "session"
  | "stop"
  | "wait"
  | "retry"
  | "batch"
  | "file"
  | "rejected";

/**
 * The shape of an HTTP error.
 */
export interface HttpShape {
  /**
   * The HTTP status, when known.
   */
  status?: number;

  /**
   * The error name.
   */
  name?: string;

  /**
   * The cause chain.
   */
  cause?: HttpShape;
}

/**
 * Classify a request error, in the order of plan § 7.12.
 *
 * @param error The error to classify.
 * @param fileOnly Whether the request concerned a single file.
 * @returns The error class.
 */
export function classifyError(error: HttpShape, fileOnly = false): ErrorClass {
  const chain: HttpShape[] = [];
  let current: HttpShape | undefined = error;
  while (current) {
    chain.push(current);
    current = current.cause;
  }
  if (
    chain.some(
      (item) =>
        item.name === "ScopeMissingError" ||
        item.name === "InvalidToken" ||
        item.status === 401,
    )
  ) {
    return "session";
  }
  if (
    chain.some((item) =>
      [
        "RepoNotFound",
        "SpaceNotFound",
        "SpaceDeleted",
        "AppNotAuthorized",
      ].includes(item.name ?? ""),
    )
  ) {
    return "stop";
  }
  if (chain.some((item) => item.status === 429)) {
    return "wait";
  }
  if (chain.some((item) => item.status === 413)) {
    return "batch";
  }
  if (chain.some((item) => item.status !== undefined && item.status >= 500)) {
    return "retry";
  }
  if (
    fileOnly &&
    chain.some(
      (item) =>
        item.status !== undefined && item.status >= 400 && item.status < 500,
    )
  ) {
    return "file";
  }
  return "retry";
}
