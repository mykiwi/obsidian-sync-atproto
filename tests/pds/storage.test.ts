import { readdirSync, readFileSync } from "node:fs";
import type { TestNetworkNoAppView } from "@atproto/dev-env";
import { afterAll, beforeAll, expect, test } from "vitest";
import { measureStorage } from "../../src/core/history/storage.js";
import { Clock } from "../helpers/device.js";
import { startPds } from "../helpers/local-pds.js";
import { Random } from "../helpers/random.js";
import { weightOf } from "../helpers/storage.js";
import { newAccount, PdsVault } from "./kit.js";

/**
 * The database of the server, which Node reads by itself.
 */
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");

/**
 * The local network.
 */
let network: TestNetworkNoAppView;

beforeAll(async () => {
  network = await startPds();
});

afterAll(() => network.close());

/**
 * Add up what the server really keeps for a vault.
 *
 * @param vault The vault to weigh.
 * @returns The bytes of its commits, of its packs and of its blobs.
 */
async function weigh(vault: PdsVault): Promise<number> {
  const { dbLocation } = await network.pds.ctx.actorStore.getLocation(
    vault.did,
  );
  const database = new DatabaseSync(dbLocation, { readOnly: true });
  const space = vault.uri.toString();
  const sum = (query: string): number =>
    Number(database.prepare(query).get(space)!.bytes);
  const bytes =
    sum(
      "select sum(length(value)) as bytes from space_record where space = ? and collection not like '%.keyring'",
    ) +
    sum(
      "select coalesce(sum(size), 0) as bytes from blob where cid in (select blobCid from space_record_blob join space_record on uri = recordUri where space = ?)",
    );
  database.close();
  return bytes;
}

test("the measure of a device is close to what the server really stores", async () => {
  const vault = await PdsVault.create(network, await newAccount(network));
  const { device } = await vault.device(new Clock(), { name: "Laptop" });
  const compare = async (): Promise<number> => {
    const { root } = measureStorage(device.engine.state.journal);
    return weightOf(root) / (await weigh(vault));
  };
  for (const name of readdirSync("docs").filter((it) => it.endsWith(".md"))) {
    device.vault.put(name, readFileSync(`docs/${name}`, "utf8"));
  }
  await device.sync();
  expect(Math.abs((await compare()) - 1)).toBeLessThan(0.15);

  // Small modifications, where the commits weigh as much as the notes.
  for (let turn = 0; turn < 20; turn++) {
    device.vault.put("Journal/today.md", `One line, then ${turn} others.\n`);
    await device.sync();
  }
  expect(Math.abs((await compare()) - 1)).toBeLessThan(0.15);

  const random = new Random(5);
  device.vault.put("Photos/large.jpg", random.bytes(3_000_000));
  device.vault.put("Photos/small.jpg", random.bytes(200_000));
  await device.sync();
  expect(Math.abs((await compare()) - 1)).toBeLessThan(0.02);
});
