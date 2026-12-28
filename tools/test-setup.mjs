/**
 * Give the tests a temporary folder that disappears with them.
 *
 * The local server leaves its databases behind, and on many systems the
 * temporary folder is in memory: a few hundred runs would fill it.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Prepare the folder before the first test.
 *
 * @returns {Promise<() => Promise<void>>} What removes it after the last one.
 */
export default async function setup() {
  const folder = await mkdtemp(join(tmpdir(), "obsidian-sync-atproto-tests-"));
  // Every worker starts after this, with the same environment.
  process.env.TMPDIR = folder;
  return () => rm(folder, { recursive: true, force: true });
}
