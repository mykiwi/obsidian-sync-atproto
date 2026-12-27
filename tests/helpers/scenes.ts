import type { Change } from "../../src/core/format/commit.js";
import { lastOf } from "../../src/core/history/graph.js";
import type { Device } from "./device.js";
import type { FakeServer } from "./fake-remote.js";

/**
 * Run a cycle on a device while another one has already planned its own.
 *
 * The first device received everything and is about to send. The second one
 * then runs a whole cycle: neither of them knows what the other one sends.
 *
 * @param first The device that is interrupted before it sends.
 * @param second The device that runs a cycle meanwhile.
 *
 * @throws {Error} When the first device had nothing to send.
 */
export async function race(first: Device, second: Device): Promise<void> {
  let met = false;
  first.hook = async ({ method, when }) => {
    if (!met && method === "applyWrites" && when === "before") {
      met = true;
      await second.cycle();
    }
  };
  await first.cycle();
  first.hook = undefined;
  if (!met) {
    throw new Error("The first device had nothing to send.");
  }
}

/**
 * Get the identifier of a file from its path in a vault.
 *
 * @param device The device that tracks the file.
 * @param path The path on its disk.
 * @returns The file identifier.
 *
 * @throws {Error} When no tracked file has this path.
 */
export function fileAt(device: Device, path: string): string {
  for (const entry of device.engine.state.index.values()) {
    if (entry.localPath === path) {
      return entry.file;
    }
  }
  throw new Error(`Not tracked: ${path}`);
}

/**
 * Get the last version of a file, as a device received it.
 *
 * @param device The device to ask.
 * @param file The file identifier.
 * @returns The change of the last version.
 */
export function lastChange(device: Device, file: string): Change {
  const groups = device.engine.state.journal.graph(file)!.groups();
  return lastOf(groups[groups.length - 1]!).versions[0]!.change;
}

/**
 * Get every version of a file, as a device received them.
 *
 * @param device The device to ask.
 * @param file The file identifier.
 * @returns The changes, twins included, oldest first.
 */
export function changesOf(device: Device, file: string): Change[] {
  return [...device.engine.state.journal.graph(file)!.nodes.values()]
    .flatMap((node) => node.versions)
    .sort((a, b) => (a.commit < b.commit ? -1 : 1))
    .map(({ change }) => change);
}

/**
 * Count what the server holds.
 *
 * @param server The server to look at.
 * @returns The number of commits and of packs, blobs included.
 *
 * @throws {Error} When a collection does not fit in one page.
 */
export async function countRecords(
  server: FakeServer,
): Promise<{ commits: number; packs: number }> {
  const store = server.connect();
  const [commits, packs] = await Promise.all([
    store.listKeys("commit"),
    store.listKeys("pack"),
  ]);
  if (commits.cursor !== null || packs.cursor !== null) {
    throw new Error("The server holds more than one page.");
  }
  return {
    commits: commits.items.length,
    packs: packs.items.length + server.uploads,
  };
}

/**
 * Get the files of a vault as text.
 *
 * @param device The device to look at.
 * @returns The contents, by path.
 */
export function textsOf(device: Device): Record<string, string | null> {
  return Object.fromEntries(
    device.paths().map((path) => [path, device.vault.text(path)]),
  );
}
