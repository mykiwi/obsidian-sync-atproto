import { TestNetworkNoAppView } from "@atproto/dev-env";
import { Client } from "@atproto/lex";
import { PasswordSession } from "@atproto/lex-password-session";
import { Spaces, personalspace } from "@atproto/lex-space";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { dev } from "../../src/lexicons/index.js";
import { SpaceRemoteStore } from "../../src/core/remote/space.js";
import { Engine, type EngineVault } from "../../src/core/sync/engine.js";
import { MemoryLocalStore } from "../../src/core/store/local.js";
import { openVaultKeys } from "../../src/core/crypto/keys.js";
import { hex, randomBytes } from "../../src/core/crypto/bytes.js";

/**
 * The local PDS network.
 */
let network: TestNetworkNoAppView;

beforeAll(async () => {
  network = await TestNetworkNoAppView.create();
}, 120_000);

afterAll(async () => {
  await network.close();
});

/**
 * The in-memory vault for the PDS scenario.
 */
class Vault implements EngineVault {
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

describe("two devices on a local PDS", () => {
  test("a note written on one device appears on the other", async () => {
    const response = await fetch(
      `${network.pds.url}/xrpc/com.atproto.server.createAccount`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          handle: "bob.test",
          password: "bob-password",
          email: "bob@example.com",
        }),
      },
    );
    expect(response.status).toBe(200);
    const session = await PasswordSession.login({
      service: network.pds.url,
      identifier: "bob.test",
      password: "bob-password",
    });
    const client = new Client(session);
    const spaces = new Spaces({
      safeFetch: globalThis.fetch,
      plcDirectoryUrl: network.plc.url,
    });
    const space = await spaces.createSpace(
      client.agent,
      dev.mykiwi.vault.space.main,
      { skey: "vault1", policy: personalspace.policy.$build({}) },
    );
    const store = new SpaceRemoteStore(space, client);
    const keys = await openVaultKeys(new Uint8Array(32).fill(5));
    const vaultA = new Vault();
    const vaultB = new Vault();
    const engineA = new Engine(
      store,
      new MemoryLocalStore(),
      vaultA,
      keys.metaBits,
      keys.contentBits,
      hex(randomBytes(8)),
      "Laptop",
    );
    const engineB = new Engine(
      store,
      new MemoryLocalStore(),
      vaultB,
      keys.metaBits,
      keys.contentBits,
      hex(randomBytes(8)),
      "Phone",
    );
    vaultA.files.set("note.md", new TextEncoder().encode("hello pds"));
    await engineA.cycle();
    await network.processAll();
    await engineB.cycle();
    expect(new TextDecoder().decode(vaultB.files.get("note.md"))).toBe(
      "hello pds",
    );
  });
});
