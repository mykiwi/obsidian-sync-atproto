import type { Command } from "../contract.js";
import { LIMIT, limitOf } from "../parameters.js";
import { checkReadable, listOf, moment } from "../state.js";

/**
 * What shows the files that can come back.
 */
export const deletedCommand: Command = {
  name: "deleted",
  description: "List the deleted files that can be restored",
  flags: { limit: LIMIT },
  run: ({ model }, parameters) => {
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
};
