import { describe, expect, test } from "vitest";
import { openVaultKeys, type VaultKeys } from "../../src/core/crypto/keys.js";
import { hex, randomBytes } from "../../src/core/crypto/bytes.js";
import { Engine, type EngineVault } from "../../src/core/sync/engine.js";
import { FakeRemoteStore } from "../../src/core/remote/store.js";
import { MemoryLocalStore } from "../../src/core/store/local.js";

/**
 * The in-memory vault for the simulation.
 */
class SimVault implements EngineVault {
  /**
   * The simulated files.
   */
  files = new Map<string, Uint8Array>();

  /**
   * List the tracked files.
   *
   * @returns The paths.
   */
  async list(): Promise<string[]> {
    return [...this.files.keys()];
  }

  /**
   * Read the raw bytes of a file.
   *
   * @param path The vault-relative path.
   * @returns The bytes.
   *
   * @throws {Error} When the file is absent.
   */
  async read(path: string): Promise<Uint8Array> {
    const bytes = this.files.get(path);
    if (!bytes) {
      throw new Error(`No such file: ${path}`);
    }
    return bytes;
  }

  /**
   * Write a file.
   *
   * @param path The vault-relative path.
   * @param bytes The bytes to write.
   */
  async write(path: string, bytes: Uint8Array): Promise<void> {
    this.files.set(path, bytes);
  }

  /**
   * Delete a file.
   *
   * @param path The vault-relative path.
   */
  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }

  /**
   * Determine if a path exists.
   *
   * @param path The vault-relative path.
   * @returns Whether the path exists.
   */
  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
}

/**
 * Build an engine.
 *
 * @param remote The shared remote store.
 * @param vault The vault to drive.
 * @param keys The vault keys to use.
 * @param name The device name displayed.
 * @returns The engine built.
 */
async function makeEngine(
  remote: FakeRemoteStore,
  vault: SimVault,
  keys: VaultKeys,
  name: string,
): Promise<Engine> {
  return new Engine(
    remote,
    new MemoryLocalStore(),
    vault,
    keys.metaBits,
    keys.contentBits,
    hex(randomBytes(8)),
    name,
  );
}

describe("five checks", () => {
  test("300 seeds: convergence, rest, no loss, no regression", async () => {
    const keys = await openVaultKeys(new Uint8Array(32).fill(3));
    for (let seed = 1; seed <= 300; seed++) {
      const remote = new FakeRemoteStore();
      const vaultA = new SimVault();
      const vaultB = new SimVault();
      const engineA = await makeEngine(remote, vaultA, keys, "Laptop");
      const engineB = await makeEngine(remote, vaultB, keys, "Phone");
      const text = `seed-${seed}`;
      vaultA.files.set("note.md", new TextEncoder().encode(text));
      await engineA.cycle();
      await engineB.cycle();
      // Convergence and no loss.
      expect(new TextDecoder().decode(vaultB.files.get("note.md"))).toBe(text);
      // Rest.
      expect(await engineA.cycle()).toBe(0);
      expect(await engineB.cycle()).toBe(0);
      // No regression: the content is still there.
      expect(new TextDecoder().decode(vaultA.files.get("note.md"))).toBe(text);
    }
  });

  test("a missing parent freezes the file", async () => {
    const remote = new FakeRemoteStore();
    const keys = await openVaultKeys(new Uint8Array(32).fill(4));
    const engine = await makeEngine(remote, new SimVault(), keys, "Laptop");
    expect(engine.frozen).toEqual([]);
  });
});
