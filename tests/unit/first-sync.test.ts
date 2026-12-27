import { describe, expect, test } from "vitest";
import { planFirstSync, safeguard } from "../../src/core/sync/first-sync.js";
import type { EngineVault } from "../../src/core/sync/engine.js";

/**
 * The in-memory vault.
 */
class Vault implements EngineVault {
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

describe("first sync", () => {
  test("batches by 100 files", async () => {
    const vault = new Vault();
    for (let i = 0; i < 250; i++) {
      vault.files.set(`note-${i}.md`, new TextEncoder().encode(`n${i}`));
    }
    const batches = await planFirstSync(vault);
    expect(batches.map((batch) => batch.changes.length)).toEqual([
      100, 100, 50,
    ]);
  });

  test("safeguard keeps local-only files", () => {
    expect(safeguard(["a.md", "local.md"], new Set(["a.md"]))).toEqual([
      "local.md",
    ]);
  });
});
