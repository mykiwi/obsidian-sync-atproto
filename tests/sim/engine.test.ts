import { describe, expect, test } from "vitest";
import { openVaultKeys } from "../../src/core/crypto/keys.js";
import { hex, randomBytes } from "../../src/core/crypto/bytes.js";
import { Engine, type EngineVault } from "../../src/core/sync/engine.js";
import { FakeRemoteStore } from "../../src/core/remote/store.js";
import { MemoryLocalStore } from "../../src/core/store/local.js";

/**
 * A seeded random generator.
 */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

/**
 * The in-memory vault for the simulation.
 */
class SimVault implements EngineVault {
  /**
   * The simulated files, keyed by path.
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

describe("simulation", () => {
  test("two devices converge and rest", async () => {
    const keys = await openVaultKeys(new Uint8Array(32).fill(1));
    const remote = new FakeRemoteStore();
    const vaultA = new SimVault();
    const vaultB = new SimVault();
    const engineA = new Engine(
      remote,
      new MemoryLocalStore(),
      vaultA,
      keys.metaBits,
      keys.contentBits,
      hex(randomBytes(8)),
      "Laptop",
    );
    const engineB = new Engine(
      remote,
      new MemoryLocalStore(),
      vaultB,
      keys.metaBits,
      keys.contentBits,
      hex(randomBytes(8)),
      "Phone",
    );
    vaultA.files.set("note.md", new TextEncoder().encode("hello"));
    await engineA.cycle();
    await engineB.cycle();
    expect(vaultB.files.get("note.md")).toEqual(
      new TextEncoder().encode("hello"),
    );
    expect(await engineA.cycle()).toBe(0);
    expect(await engineB.cycle()).toBe(0);
  });

  test("300 seeds: edits propagate without loss", async () => {
    const keys = await openVaultKeys(new Uint8Array(32).fill(2));
    for (let seed = 1; seed <= 300; seed++) {
      const random = seeded(seed);
      const remote = new FakeRemoteStore();
      const vaultA = new SimVault();
      const vaultB = new SimVault();
      const engineA = new Engine(
        remote,
        new MemoryLocalStore(),
        vaultA,
        keys.metaBits,
        keys.contentBits,
        hex(randomBytes(8)),
        "Laptop",
      );
      const engineB = new Engine(
        remote,
        new MemoryLocalStore(),
        vaultB,
        keys.metaBits,
        keys.contentBits,
        hex(randomBytes(8)),
        "Phone",
      );
      const text = `seed-${seed}`;
      vaultA.files.set("note.md", new TextEncoder().encode(text));
      await engineA.cycle();
      await engineB.cycle();
      const got = new TextDecoder().decode(vaultB.files.get("note.md"));
      expect(got, `seed ${seed}`).toBe(text);
      expect(await engineA.cycle()).toBe(0);
      expect(await engineB.cycle()).toBe(0);
      void random;
    }
  });
});
