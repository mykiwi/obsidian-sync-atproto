import {
  COMMIT_NSID,
  KEYRING_NSID,
  PACK_NSID,
  SPACE_NSID,
} from "../core/format/nsid.js";

/**
 * The rights to ask for: only what the plugin does.
 *
 * Commits and packs are never changed, and nothing is ever deleted, so a stolen
 * session cannot destroy the history. The collections are listed because the
 * server would otherwise look for a published lexicon.
 */
export const AUTH_SCOPE = [
  "atproto",
  `space:${SPACE_NSID}?collection=${COMMIT_NSID}&collection=${PACK_NSID}&action=read_self&action=create&manage=create`,
  `space:${SPACE_NSID}?collection=${KEYRING_NSID}&action=read_self&action=create&action=update`,
  "blob:application/octet-stream",
].join(" ");

/**
 * Determine if a server granted the access to the Spaces.
 *
 * A server that does not know them drops these rights without an error.
 *
 * @param granted The scope of the session.
 * @returns Whether a vault can be read and written.
 */
export function grantsSpaces(granted: string): boolean {
  return granted
    .split(" ")
    .some((right) => right.startsWith(`space:${SPACE_NSID}?`));
}
