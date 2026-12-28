import type { AppModel } from "../../core/app/model.js";
import type { VersionInfo } from "../../core/contracts.js";
import { CliError, type Command, type Parameters } from "../contract.js";
import { describeOutcome, within } from "../outcome.js";
import { isSamePath, required, TIMEOUT, waitOf } from "../parameters.js";
import { checkReadable } from "../state.js";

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
 * What brings a file, or one of its versions, back to the disk.
 */
export const restoreCommand: Command = {
  name: "restore",
  description: "Bring back a deleted file, or an old version of a file",
  flags: {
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
  run: async ({ model, later }, parameters) => {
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
};
