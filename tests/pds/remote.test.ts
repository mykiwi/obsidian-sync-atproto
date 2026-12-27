/**
 * RemoteStore contract on a real local PDS.
 */
import { TestNetworkNoAppView } from "@atproto/dev-env";
import { Client } from "@atproto/lex";
import { PasswordSession } from "@atproto/lex-password-session";
import { Spaces, personalspace } from "@atproto/lex-space";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { dev } from "../../src/lexicons/index.js";
import { SpaceRemoteStore } from "../../src/core/remote/space.js";
import { COMMIT_NSID, PACK_NSID } from "../../src/core/format/nsid.js";
import { write } from "../../src/core/remote/contract.js";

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
 * Create an account on the local PDS.
 *
 * @param handle The handle to create.
 * @param password The password to use.
 * @returns The created account.
 *
 * @throws {Error} When the creation fails.
 */
async function createAccount(
  handle: string,
  password: string,
): Promise<{ did: string }> {
  const response = await fetch(
    `${network.pds.url}/xrpc/com.atproto.server.createAccount`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        handle,
        password,
        email: `${handle}@example.com`,
      }),
    },
  );
  if (response.status !== 200) {
    throw new Error(
      `createAccount ${response.status} ${await response.text()}`,
    );
  }
  return (await response.json()) as { did: string };
}

describe("SpaceRemoteStore on a local PDS", () => {
  test("writes a commit and a pack, reads them back, lists ops", async () => {
    await createAccount("alice.test", "alice-password");
    const session = await PasswordSession.login({
      service: network.pds.url,
      identifier: "alice.test",
      password: "alice-password",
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
    const head0 = await store.getHead();
    await store.applyWrites([
      write(PACK_NSID, "pack1", new Uint8Array([1, 2, 3])),
      write(COMMIT_NSID, "commit1", new Uint8Array([4, 5, 6])),
    ]);
    await network.processAll();
    expect(await store.getCommit("commit1")).toEqual(new Uint8Array([4, 5, 6]));
    expect(await store.getRecordPack("pack1")).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect((await store.listOps(head0.rev)).map((op) => op.key)).toEqual([
      "pack1",
      "commit1",
    ]);
    const head1 = await store.getHead();
    expect(head1.rev).not.toBe(head0.rev);
  });
});
