import type { AppModel } from "../../core/app/model.js";
import type { VersionInfo } from "../../core/contracts.js";
import type { Answer, Command, Parameters } from "../contract.js";
import { LIMIT, limitOf, required } from "../parameters.js";
import { checkReadable, listOf, moment } from "../state.js";

/**
 * The number of files shown for each entry of the history of the vault.
 */
const FILES_PER_ENTRY = 50;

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
 * List the versions of a file, or what changed in the vault.
 *
 * @param model What the plugin knows.
 * @param parameters What was typed.
 * @returns The versions of the file, or a page of the entries of the vault.
 *
 * @throws {CliError} When the vault cannot be read, or for a wrong parameter.
 */
function history(model: AppModel, parameters: Parameters): Answer {
  const limit = limitOf(parameters);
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
 * What shows the past, of one file or of everything.
 */
export const historyCommand: Command = {
  name: "history",
  description: "List the versions of a file, or what changed in the vault",
  flags: {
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
  run: ({ model }, parameters) => history(model, parameters),
};
