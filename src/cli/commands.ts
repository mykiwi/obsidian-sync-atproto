import { PROBLEM_MESSAGES } from "../core/app/errors.js";
import {
  type Activity,
  type AppModel,
  type Outcome,
  UserError,
} from "../core/app/model.js";
import type { Platform } from "../core/app/platform.js";
import type {
  ConflictAction,
  OpenConflict,
  StopReason,
  VersionInfo,
} from "../core/contracts.js";

/**
 * The parameters of a call, as the user or a program typed them.
 */
export type Parameters = Readonly<Record<string, string | undefined>>;

/**
 * A parameter that a command accepts.
 */
export interface Flag {
  /**
   * What the help shows in the place of the value.
   */
  value: string;

  /**
   * The explanation that the help shows.
   */
  description: string;

  /**
   * Whether the command refuses to run without it.
   */
  required?: boolean;
}

/**
 * A command that a program can run, without any screen.
 */
export interface CliCommand {
  /**
   * The word that follows the identifier of the plugin.
   */
  name: string;

  /**
   * The explanation that the help shows.
   */
  description: string;

  /**
   * The parameters, by name.
   */
  flags: Record<string, Flag>;

  /**
   * Run the command. It never rejects: a failure is an answer too.
   *
   * @param parameters What was typed after the command.
   * @returns The answer, as JSON.
   */
  run(parameters: Parameters): Promise<string>;
}

/**
 * What a command answers, before it becomes text.
 */
type Answer = Record<string, unknown>;

/**
 * The number of items in a list, unless the caller asks for another one.
 */
const DEFAULT_LIMIT = 20;

/**
 * The largest number of items that a caller can ask for.
 */
const LARGEST_LIMIT = 1000;

/**
 * The number of files shown for each entry of the history of the vault.
 */
const FILES_PER_ENTRY = 50;

/**
 * How long a command waits for the synchronization, in seconds.
 */
const DEFAULT_WAIT = 60;

/**
 * The longest wait that a caller can ask for, in seconds.
 */
const LONGEST_WAIT = 3600;

/**
 * What the caller types to settle a conflict, and what it means.
 */
const CHOICES: ReadonlyMap<string, ConflictAction> = new Map([
  ["original", "keep-current"],
  ["copy", "take-other"],
  ["both", "keep-both"],
]);

/**
 * The parameter of the lists.
 */
const LIMIT: Flag = {
  value: "<number>",
  description: `Largest number of items (default: ${DEFAULT_LIMIT})`,
};

/**
 * The parameter of the commands that synchronize.
 */
const TIMEOUT: Flag = {
  value: "<seconds>",
  description: `How long to wait for the sync (default: ${DEFAULT_WAIT}). It goes on afterwards`,
};

/**
 * What to say for each reason to stop.
 */
const STOPS: Record<StopReason, string> = {
  "vault-missing": "The vault is no longer on the server.",
  "history-lost": "The server lost a part of the history.",
  "other-key": "The vault on the server has another key.",
  "account-unavailable": "The account is suspended or deactivated.",
  "app-refused": "The server does not accept this plugin.",
};

/**
 * A refusal that the caller can understand, and often correct.
 */
class CliError extends Error {
  /**
   * Create a new CLI error instance.
   *
   * @param code The word that a program can compare.
   * @param message The explanation.
   */
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CliError";
  }
}

// --- Texts ------------------------------------------------------------------

/**
 * Write a moment in the format that programs read.
 *
 * @param at The time in milliseconds.
 * @returns The date in ISO 8601, in UTC.
 */
function moment(at: number): string {
  return new Date(at).toISOString();
}

/**
 * Explain a state, with what only the user can do about it.
 *
 * @param activity What the plugin is doing.
 * @returns One or two sentences.
 */
function explain(activity: Activity): string {
  switch (activity.kind) {
    case "not-set-up":
      return "Sync is not set up. The user has to run “Set up sync” in Obsidian.";
    case "starting":
      return "The plugin is starting. Try again in a few seconds.";
    case "synced":
      if (activity.at === null) {
        return "Nothing was synced yet since Obsidian started.";
      }
      return activity.pending
        ? "Automatic sync is off, and changes wait for a sync."
        : "Everything is synced.";
    case "syncing":
      return "A sync is running.";
    case "offline":
      return "The server cannot be reached. Sync goes on by itself when it answers again.";
    case "waiting":
      return `The server limits the number of requests until ${moment(activity.until)}. Sync goes on by itself.`;
    case "signed-out":
      return "The user has to run “Sign in again” in Obsidian.";
    case "locked":
      return "The key of the vault is not on this device. The user has to run “Unlock this device” in Obsidian.";
    case "update-needed":
      return "Another device uses a newer version of the plugin. The user has to update it here.";
    case "stopped":
      return `${STOPS[activity.reason]} The user has to run “Show sync status” in Obsidian to decide.`;
    case "failed":
      return `The last sync failed: ${activity.detail}`;
    case "keyring-damaged":
      return "The vault is damaged on the server, and a new device cannot open it. The user has to run “Show sync status” in Obsidian to repair it.";
  }
}

// --- Parameters -------------------------------------------------------------

/**
 * Determine if two paths name the same file.
 *
 * @param one A path of the vault, or nothing for a deleted file.
 * @param typed The path that the caller gave.
 * @returns Whether only the way to write the accents may differ.
 */
function isSamePath(one: string | null, typed: string): boolean {
  return one?.normalize("NFC") === typed.normalize("NFC");
}

/**
 * Read a parameter that the command cannot do without.
 *
 * @param parameters What was typed.
 * @param name The name of the parameter.
 * @returns The value.
 *
 * @throws {CliError} When it is missing or empty.
 */
function required(parameters: Parameters, name: string): string {
  const value = parameters[name];
  // A name without value is given as a flag that is on.
  if (value === undefined || value === "" || value === "true") {
    throw new CliError("invalid-parameter", `Give ${name}=<value>.`);
  }
  return value;
}

/**
 * Read a whole number.
 *
 * @param parameters What was typed.
 * @param name The name of the parameter.
 * @param fallback The value to use without the parameter.
 * @param largest The largest value to accept.
 * @returns The number, from 1.
 *
 * @throws {CliError} When the value is not such a number.
 */
function count(
  parameters: Parameters,
  name: string,
  fallback: number,
  largest: number,
): number {
  const text = parameters[name];
  if (text === undefined) {
    return fallback;
  }
  const value = /^\d+$/u.test(text) ? Number(text) : 0;
  if (value < 1 || value > largest) {
    throw new CliError(
      "invalid-parameter",
      `Give ${name} as a whole number from 1 to ${largest}.`,
    );
  }
  return value;
}

// --- Descriptions -----------------------------------------------------------

/**
 * Describe a version of a file.
 *
 * @param version The version given by the model.
 * @returns What the caller needs to choose it, then to restore it.
 */
function describeVersion(version: VersionInfo): Answer {
  return {
    version: version.commit,
    path: version.path,
    ...(version.oldPath === undefined ? {} : { oldPath: version.oldPath }),
    kind: version.kind,
    at: moment(version.at),
    device: version.device,
    size: version.size,
  };
}

/**
 * Describe the whole state.
 *
 * @param model What the plugin knows.
 * @param limit The largest number of items in each list.
 * @returns The state, then everything that waits for the user.
 */
function describeStatus(model: AppModel, limit: number): Answer {
  const { activity, conflicts, signInNeeded, requests } = model.status();
  const held = model.heldDeletions();
  const problems = model.problems();
  const isSignInHidden = signInNeeded && activity.kind !== "signed-out";
  return {
    state: activity.kind,
    message: explain(activity),
    vault: model.vaultName() || null,
    device: model.deviceName(),
    ...(activity.kind === "synced"
      ? {
          lastSync: activity.at === null ? null : moment(activity.at),
          changesToSend: activity.pending,
        }
      : {}),
    ...(activity.kind === "syncing" ? { progress: activity.progress } : {}),
    ...(isSignInHidden ? { signIn: explain({ kind: "signed-out" }) } : {}),
    ordersWaiting: requests,
    conflicts,
    deletionsWaiting: {
      total: held.length,
      ...(held.length === 0
        ? {}
        : {
            message:
              "Many files disappeared together. Only the user can confirm it, with “Show sync status” in Obsidian.",
          }),
      items: held.slice(0, limit).map(({ path, side }) => ({
        path,
        deletedOn: side === "local" ? "this-device" : "another-device",
      })),
    },
    problems: {
      total: problems.length,
      items: problems.slice(0, limit).map(({ path, code }) => ({
        path: path ?? null,
        code,
        message: PROBLEM_MESSAGES[code],
      })),
    },
  };
}

// --- Commands ---------------------------------------------------------------

/**
 * Refuse to go on when the vault cannot be read on this device.
 *
 * An empty list would say that there is nothing, which nobody knows.
 *
 * @param model What the plugin knows.
 *
 * @throws {CliError} With what the user has to do.
 */
function checkReadable(model: AppModel): void {
  const { activity } = model.status();
  if (["not-set-up", "starting", "locked"].includes(activity.kind)) {
    throw new CliError(activity.kind, explain(activity));
  }
}

/**
 * Answer with a list, unless it may be empty only because of a failure.
 *
 * @param model What the plugin knows.
 * @param total The number of items that exist.
 * @param items The items to give.
 * @returns The answer.
 *
 * @throws {CliError} When nothing can be told from an empty list.
 */
function listOf(model: AppModel, total: number, items: Answer[]): Answer {
  const { activity } = model.status();
  if (total === 0 && activity.kind === "failed") {
    throw new CliError("failed", explain(activity));
  }
  return { total, items };
}

/**
 * List the versions of a file, or what changed in the vault.
 *
 * @param model What the plugin knows.
 * @param parameters What was typed.
 * @returns The versions of the file, or a page of the entries of the vault.
 *
 * @throws {CliError} When the vault cannot be read, or for a wrong parameter.
 */
function history(model: AppModel, parameters: Parameters): Answer {
  const limit = count(parameters, "limit", DEFAULT_LIMIT, LARGEST_LIMIT);
  checkReadable(model);
  if (parameters.path !== undefined) {
    const path = required(parameters, "path");
    const versions = model.fileHistory(path);
    return {
      path,
      ...listOf(
        model,
        versions.length,
        versions.slice(0, limit).map(describeVersion),
      ),
    };
  }
  const before =
    parameters.before === undefined
      ? undefined
      : required(parameters, "before");
  // One more tells if there is another page.
  const entries = model.vaultHistory(limit + 1, before);
  const page = entries.slice(0, limit);
  const { items } = listOf(
    model,
    page.length,
    page.map(({ at, device, versions }) => ({
      at: moment(at),
      device,
      files: versions.length,
      changes: versions.slice(0, FILES_PER_ENTRY).map((version) => ({
        version: version.commit,
        path: version.path,
        ...(version.oldPath === undefined ? {} : { oldPath: version.oldPath }),
        kind: version.kind,
      })),
    })),
  );
  return {
    items,
    next: entries.length > limit ? page[page.length - 1]!.commit : null,
  };
}

/**
 * Describe a conflict, with the words of the command that settles it.
 *
 * @param conflict The conflict given by the model.
 * @returns The two files, and the answer that waits for a sync.
 */
function describeConflict(conflict: OpenConflict): Answer {
  const { copyPath, originalPath, answer } = conflict;
  const choice = [...CHOICES].find(([, action]) => action === answer);
  return {
    original: originalPath,
    copy: copyPath,
    answer: choice ? choice[0] : null,
  };
}

/**
 * Find the version to bring back.
 *
 * @param model What the plugin knows.
 * @param parameters What was typed.
 * @returns The one to give to the model.
 *
 * @throws {CliError} When there is none, or when the caller has to choose.
 */
function versionToRestore(
  model: AppModel,
  parameters: Parameters,
): VersionInfo {
  const path = required(parameters, "path");
  const deleted = model
    .deletedFiles()
    .filter((file) => isSamePath(file.path, path));
  if (parameters.version === undefined) {
    if (deleted[0] === undefined) {
      throw new CliError(
        "not-found",
        "No deleted file has this path. To bring an old version back, give its version=<id>, from the history of the file.",
      );
    }
    return deleted[0];
  }
  const id = required(parameters, "version");
  const isWanted = (version: VersionInfo): boolean =>
    version.commit === id && isSamePath(version.path, path);
  const found =
    // The file may have another name since that version.
    model.fileHistory(path).find((version) => version.commit === id) ??
    deleted.find(isWanted) ??
    model
      .vaultHistory(Infinity)
      .flatMap(({ versions }) => versions)
      .find(isWanted);
  if (!found) {
    throw new CliError("not-found", "This file does not have this version.");
  }
  if (found.kind === "deleted") {
    throw new CliError(
      "invalid-parameter",
      "This version is a deletion. Choose the one before.",
    );
  }
  return found;
}

/**
 * Find the conflict to settle.
 *
 * @param model What the plugin knows.
 * @param path Where the copy or the original is.
 * @returns The only one that matches.
 *
 * @throws {CliError} When none or several have this path.
 */
function conflictAt(model: AppModel, path: string): OpenConflict {
  const conflicts = model.conflicts();
  const copy = conflicts.find(({ copyPath }) => isSamePath(copyPath, path));
  if (copy) {
    return copy;
  }
  const [first, ...others] = conflicts.filter(({ originalPath }) =>
    isSamePath(originalPath, path),
  );
  if (!first) {
    throw new CliError("not-found", "No open conflict has this path.");
  }
  if (others.length > 0) {
    throw new CliError(
      "ambiguous",
      "This file has several conflicts. Give the path of the copy to settle.",
    );
  }
  return first;
}

/**
 * Wait for some work, but not forever.
 *
 * @template T What the work gives.
 *
 * @param work The work, which goes on after the end of the wait.
 * @param seconds How long to wait.
 * @param later The timer.
 * @returns What the work gives, or `null` when it takes longer.
 */
async function within<T>(
  work: Promise<T>,
  seconds: number,
  later: Platform["later"],
): Promise<T | null> {
  let cancel = (): void => {};
  const tooLong = new Promise<null>((resolve) => {
    cancel = later(() => {
      resolve(null);
    }, seconds * 1000);
  });
  try {
    return await Promise.race([work, tooLong]);
  } finally {
    cancel();
  }
}

/**
 * Tell how far an order went.
 *
 * @param model What the plugin knows.
 * @param outcome The result, or `null` when the wait ended before.
 * @returns Whether it is done, and otherwise what happens next.
 */
function describeOutcome(model: AppModel, outcome: Outcome | null): Answer {
  if (outcome === "done") {
    return { done: true };
  }
  if (outcome === null) {
    return {
      done: false,
      message: "The sync is still running. Look at the status later.",
    };
  }
  const { activity } = model.status();
  const reason = activity.kind === "synced" ? "" : ` ${explain(activity)}`;
  return {
    done: false,
    message: `This is kept for the next sync that can do it.${reason}`,
  };
}

/**
 * Turn a failure into an answer.
 *
 * @param error What was thrown.
 * @returns The code and the message, without any technical detail.
 */
function describeFailure(error: unknown): Answer {
  if (error instanceof CliError || error instanceof UserError) {
    return { code: error.code, message: error.message };
  }
  return {
    code: "unexpected",
    message:
      "Something unexpected happened. The user can copy the debug info from the settings of the plugin.",
  };
}

/**
 * Create the commands that a program can run, such as an AI.
 *
 * They read the state, and do what can be undone from the history. They never
 * give a key, disconnect the device nor confirm a large deletion: that takes
 * a person, in the screens.
 *
 * @param model What the plugin can show and do.
 * @param later The timer that ends a wait.
 * @returns The commands, the status first.
 */
export function createCommands(
  model: AppModel,
  later: Platform["later"],
): CliCommand[] {
  const command = (
    name: string,
    description: string,
    flags: Record<string, Flag>,
    work: (parameters: Parameters) => Answer | Promise<Answer>,
  ): CliCommand => ({
    name,
    description,
    flags,
    run: async (parameters) => {
      let answer: Answer;
      try {
        answer = { ok: true, ...(await work(parameters)) };
      } catch (error) {
        answer = { ok: false, error: describeFailure(error) };
      }
      return JSON.stringify(answer, null, 2);
    },
  });
  const limitOf = (parameters: Parameters): number =>
    count(parameters, "limit", DEFAULT_LIMIT, LARGEST_LIMIT);
  const waitOf = (parameters: Parameters): number =>
    count(parameters, "timeout", DEFAULT_WAIT, LONGEST_WAIT);

  return [
    command(
      "status",
      "Tell if the vault is synced, and what waits for the user",
      { limit: LIMIT },
      (parameters) => describeStatus(model, limitOf(parameters)),
    ),
    command(
      "sync",
      "Send and receive the changes now",
      { timeout: TIMEOUT },
      async (parameters) => {
        const seconds = waitOf(parameters);
        const before = model.status().activity;
        if (before.kind === "not-set-up" || before.kind === "starting") {
          throw new CliError(before.kind, explain(before));
        }
        const finished = await within(
          model.syncNow().then(() => true),
          seconds,
          later,
        );
        const { activity } = model.status();
        if (!["synced", "syncing", "keyring-damaged"].includes(activity.kind)) {
          throw new CliError(activity.kind, explain(activity));
        }
        return {
          done: finished === true,
          ...describeStatus(model, DEFAULT_LIMIT),
        };
      },
    ),
    command(
      "history",
      "List the versions of a file, or what changed in the vault",
      {
        path: {
          value: "<path>",
          description: "File to look at (default: the whole vault)",
        },
        limit: LIMIT,
        before: {
          value: "<next>",
          description: "Next page of the vault: the “next” of the last answer",
        },
      },
      (parameters) => history(model, parameters),
    ),
    command(
      "conflicts",
      "List the files with two versions to choose from",
      { limit: LIMIT },
      (parameters) => {
        const limit = limitOf(parameters);
        checkReadable(model);
        const conflicts = model.conflicts();
        return listOf(
          model,
          conflicts.length,
          conflicts.slice(0, limit).map(describeConflict),
        );
      },
    ),
    command(
      "deleted",
      "List the deleted files that can be restored",
      { limit: LIMIT },
      (parameters) => {
        const limit = limitOf(parameters);
        checkReadable(model);
        const files = model.deletedFiles();
        return listOf(
          model,
          files.length,
          files.slice(0, limit).map((file) => ({
            path: file.path,
            version: file.commit,
            deletedAt: moment(file.at),
            deletedBy: file.device,
            size: file.size,
          })),
        );
      },
    ),
    command(
      "restore",
      "Bring back a deleted file, or an old version of a file",
      {
        path: {
          value: "<path>",
          description: "File to bring back",
          required: true,
        },
        version: {
          value: "<id>",
          description:
            "Version from the history (default: the last one of a deleted file)",
        },
        timeout: TIMEOUT,
      },
      async (parameters) => {
        const seconds = waitOf(parameters);
        checkReadable(model);
        const version = versionToRestore(model, parameters);
        const outcome = await within(model.restore([version]), seconds, later);
        return {
          path: version.path,
          version: version.commit,
          ...describeOutcome(model, outcome),
        };
      },
    ),
    command(
      "resolve",
      "Settle a conflict. What is not kept stays in the history",
      {
        path: {
          value: "<path>",
          description: "Conflict copy, from the list of the conflicts",
          required: true,
        },
        keep: {
          value: "original|copy|both",
          description: "Version to keep",
          required: true,
        },
        timeout: TIMEOUT,
      },
      async (parameters) => {
        const seconds = waitOf(parameters);
        const path = required(parameters, "path");
        const keep = required(parameters, "keep");
        const action = CHOICES.get(keep);
        if (!action) {
          throw new CliError(
            "invalid-parameter",
            "Give keep=original, keep=copy or keep=both.",
          );
        }
        checkReadable(model);
        const conflict = conflictAt(model, path);
        const outcome = await within(
          model.resolve([conflict.copy], action),
          seconds,
          later,
        );
        return {
          original: conflict.originalPath,
          copy: conflict.copyPath,
          keep,
          ...describeOutcome(model, outcome),
        };
      },
    ),
  ];
}
