import { TestNetworkNoAppView } from "@atproto/dev-env";
import { Client, l } from "@atproto/lex";
import { PasswordSession } from "@atproto/lex-password-session";
import { memberspace, Spaces } from "@atproto/lex-space";
import { afterAll, beforeAll, expect, test } from "vitest";

/**
 * A note record, declared here because the plugin has no lexicon of its own yet.
 */
const note = l.record(
  "any",
  "com.example.note",
  l.object({ text: l.string() }),
);

/**
 * The note space, declared here because the plugin has no lexicon of its own yet.
 */
const notes = l.space("any", "com.example.notes", [note]);

/**
 * The local test network.
 */
let network: TestNetworkNoAppView;

beforeAll(async () => {
  network = await TestNetworkNoAppView.create();
}, 60_000);

afterAll(() => network.close());

test("writes a record in a space and reads it back", async () => {
  const service = network.pds.url;
  const account = { handle: "alice.test", password: "alice-password" };
  const response = await fetch(
    `${service}/xrpc/com.atproto.server.createAccount`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...account, email: "alice@example.com" }),
    },
  );
  expect(response.status).toBe(200);

  const session = await PasswordSession.login({
    service,
    identifier: account.handle,
    password: account.password,
  });
  const spaces = new Spaces({
    safeFetch: globalThis.fetch,
    plcDirectoryUrl: network.plc.url,
  });
  const space = await spaces.createSpace(new Client(session).agent, notes, {
    skey: "test",
    policy: memberspace.policy.$build({}),
  });
  await space.put(note.$build({ text: "Hello" }), { rkey: "first" });
  await network.processAll();

  const records = [];
  for await (const record of space.allRecords()) records.push(record);
  expect(records).toMatchObject([
    { rkey: "first", valid: true, record: { text: "Hello" } },
  ]);
});
