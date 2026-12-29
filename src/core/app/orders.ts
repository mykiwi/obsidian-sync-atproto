import type { HeldDeletion } from "../contracts.js";
import { lastOf } from "../history/graph.js";
import type { NewRequest } from "../sync/engine.js";
import type { SyncState } from "../sync/state.js";
import { type Outcome, UserError } from "./model.js";
import { PROBLEM_MESSAGES } from "./errors.js";

/**
 * What to say when the plugin gave up an order, without any trace of the
 * reason.
 */
const GIVEN_UP = "Look at its history, then try again.";

/**
 * What to say of an answer that came too late.
 */
const COPY_CHANGED =
  "This conflict copy changed after your answer, so it stays in the vault.";

/**
 * What the user expects of one file, once an order is given.
 */
export interface Goal {
  /**
   * The identifiers of the files that the order changes.
   */
  files: string[];

  /**
   * The path to show, when it is known.
   */
  path: string | undefined;

  /**
   * Look at what the cycles did of the order.
   *
   * @returns That it is done, the reason to show when it was given up, or
   *   `null` when only the problems of the files tell more.
   */
  look: (state: SyncState) => "done" | { reason: string } | null;
}

/**
 * Get what a request should change.
 *
 * It has to be called before the request is recorded: it remembers what the
 * file was.
 *
 * @param request What the user asked for.
 * @param state The local state.
 * @returns What to look at after the cycle.
 */
export function goalOf(request: NewRequest, state: SyncState): Goal {
  const { journal } = state;
  const file = request.kind === "resolve" ? request.copy : request.file;
  const old = journal.graph(file);
  const path =
    state.problems.get(file)?.path ?? state.index.get(file)?.localPath;
  const lastIn = (now: SyncState) => {
    const groups = now.journal.graph(file)?.groups();
    return groups && lastOf(groups[groups.length - 1]!);
  };
  const isDeleted = (now: SyncState): boolean =>
    now.journal
      .graph(file)
      ?.heads()
      .every((head) => head.state.hash === null) ?? true;
  switch (request.kind) {
    case "restore": {
      const wanted = old?.node(request.commit)?.state;
      return {
        files: [file],
        path: path ?? wanted?.path,
        look: (now) => {
          const nodes = [...(now.journal.graph(file)?.nodes ?? [])];
          const isRecorded =
            lastIn(now)?.state.hash === wanted?.hash ||
            // Another device may have changed the file again since.
            nodes.some(
              ([id, node]) =>
                node.state.hash === wanted?.hash && !old?.nodes.has(id),
            );
          if (!isRecorded) {
            return { reason: GIVEN_UP };
          }
          return now.index.get(file)?.hash === wanted?.hash ? "done" : null;
        },
      };
    }
    case "resolve": {
      const original = [...(old?.nodes.values() ?? [])]
        .map((node) => node.versions[0]!.change.counterpart)
        .find((other) => other !== undefined);
      const seen = "seen" in request ? request.seen : lastIn(state)?.id;
      return {
        files: original === undefined ? [file] : [file, original],
        path,
        look: (now) => {
          const last = lastIn(now);
          const isSame =
            seen !== undefined && now.journal.graph(file)?.node(seen) === last;
          const isDone =
            request.action === "keep-both" ? !isSame : isDeleted(now);
          return isDone ? "done" : { reason: isSame ? GIVEN_UP : COPY_CHANGED };
        },
      };
    }
    case "remove":
      return {
        files: [file],
        path,
        look: (now) => (isDeleted(now) ? "done" : { reason: GIVEN_UP }),
      };
    case "continue":
      return {
        files: [file],
        path,
        look: (now) =>
          now.journal.graph(file)?.gaps().length
            ? { reason: GIVEN_UP }
            : "done",
      };
  }
}

/**
 * Get what the answer about a deletion that waits should change.
 *
 * @param deletion The deletion that waits.
 * @param answer Whether to delete the file, or to bring it back.
 * @param state The local state, before the answer is recorded.
 * @returns What to look at after the cycle.
 */
export function goalOfDeletion(
  deletion: HeldDeletion,
  answer: "delete" | "restore",
  state: SyncState,
): Goal {
  const { file, base, path, side } = deletion;
  if (answer === "restore" && side === "remote") {
    const goal = goalOf({ kind: "restore", file, commit: base }, state);
    return { ...goal, path };
  }
  return {
    files: [file],
    path,
    // The file is on this disk as long as it has an entry.
    look: (now) =>
      now.index.has(file) === (answer === "restore") ? "done" : null,
  };
}

/**
 * Tell how far an order went, after a cycle that worked.
 *
 * @param goals What the user expects.
 * @param state The local state after the cycle.
 * @param hasMore Whether the next cycle goes on with the work of this one.
 * @returns Whether everything is done, or waits for the next cycle.
 *
 * @throws {UserError} When something keeps a part of the order from being done.
 */
export function outcomeOfOrder(
  goals: Goal[],
  state: SyncState,
  hasMore: boolean,
): Outcome {
  const waiting = new Set([
    ...[...state.requests.values()].map((request) =>
      request.kind === "resolve" ? request.copy : request.file,
    ),
    ...(state.get("approved") ?? []).map(({ file }) => file),
  ]);
  const blocked: { path: string | undefined; reason: string }[] = [];
  let isLate = false;
  let isKept = false;
  for (const { files, path, look } of goals) {
    const isWaiting = files.some((file) => waiting.has(file));
    const progress = look(state);
    if (progress === "done") {
      isLate ||= isWaiting;
      continue;
    }
    // A file that cannot be read is named by its path.
    const [problem] = files.flatMap((file) => {
      const local = state.index.get(file)?.localPath;
      return (
        state.problems.get(file) ??
        (local === undefined ? undefined : state.problems.get(local)) ??
        []
      );
    });
    if (problem) {
      isKept ||= isWaiting;
      blocked.push({ path, reason: PROBLEM_MESSAGES[problem.code] });
    } else if (isWaiting) {
      isLate = true;
    } else if (progress) {
      blocked.push({ path, reason: progress.reason });
    } else {
      // A large file may still be on its way.
      isLate ||= hasMore;
    }
  }
  const [first] = blocked;
  if (!first) {
    return isLate ? "later" : "done";
  }
  const name = first.path === undefined ? "this file" : `“${first.path}”`;
  const text =
    goals.length === 1
      ? `This could not be done for ${name}.`
      : `This could not be done for ${blocked.length} of ${goals.length} files. The first one is ${name}.`;
  throw new UserError(
    `${text} ${first.reason}${isKept ? " What you asked for is kept, and tried again at each sync." : ""}`,
  );
}
