import type { TestNetworkNoAppView } from "@atproto/dev-env";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import { WrongSecretError } from "../../src/core/crypto/keyring.js";
import {
  type AcceptedKeyring,
  type CreatedVault,
  KeyringError,
  KeyringService,
  newRecoveryKey,
} from "../../src/core/keyring/service.js";
import type { Hook } from "../helpers/hook.js";
import { type Account, startPds } from "../helpers/local-pds.js";
import { type Line, newAccount, PdsVault } from "./kit.js";

/**
 * The local network.
 */
let network: TestNetworkNoAppView;

/**
 * The account that the devices share.
 */
let account: Account;

/**
 * The vault of the test, without any keyring at first.
 */
let vault: PdsVault;

/**
 * The connection of the first device.
 */
let laptop: Line;

/**
 * The connection of the second device.
 */
let phone: Line;

beforeAll(async () => {
  network = await startPds();
  account = await newAccount(network);
});

afterAll(() => network.close());

beforeEach(async () => {
  vault = await PdsVault.create(network, account, { empty: true });
  laptop = await vault.line("Laptop");
  phone = await vault.line("Phone");
});

/**
 * Get the keyring service of a device.
 *
 * @param line The connection of the device.
 * @param hook The hook to call around its requests.
 * @returns The service, which keeps nothing between two calls.
 */
function serviceOn(line: Line, hook?: Hook): KeyringService {
  return new KeyringService({
    store: line.connect(hook),
    handle: account.handle,
  });
}

/**
 * Create the keyring from the laptop.
 *
 * @param recoveryKey The generated key.
 * @returns What the laptop has after the creation.
 */
function create(recoveryKey: string): Promise<CreatedVault> {
  return serviceOn(laptop).create({
    name: "Notes",
    passphrase: null,
    recoveryKey,
    saveKey: async () => undefined,
  });
}

/**
 * Get the reason that a keyring operation gives when it stops.
 *
 * @param operation The operation that has to stop.
 * @returns The code of the reason.
 */
async function codeOf(operation: Promise<unknown>): Promise<string> {
  const error: unknown = await operation.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(KeyringError);
  return (error as KeyringError).code;
}

/**
 * Put back an old keyring, as a server restored from a backup.
 *
 * The digest and the log follow, so only the content of the keyring can tell.
 *
 * @param old The keyring to put back.
 */
async function rollBack(old: AcceptedKeyring): Promise<void> {
  await vault.deleteRecord("keyring", "self");
  await vault.owner.createKeyring(old.record);
}

/**
 * Get the keys of the keyring collection.
 *
 * @returns The keyring and its markers, in order.
 */
async function recordKeys(): Promise<string[]> {
  return [...(await vault.records("keyring")).keys()].sort();
}

describe("the keyring of a vault on the real server", () => {
  test("has one creator when two devices create it at the same time", async () => {
    const attempts = await Promise.allSettled(
      [laptop, phone].map((line) =>
        serviceOn(line).create({
          name: "Notes",
          passphrase: null,
          recoveryKey: newRecoveryKey(),
          saveKey: async () => undefined,
        }),
      ),
    );
    const won = attempts.filter(({ status }) => status === "fulfilled");
    expect(won).toHaveLength(1);
    const lost = attempts.find((attempt) => attempt.status === "rejected")!;
    expect((lost.reason as KeyringError).code).toBe("exists");
    expect(await recordKeys()).toEqual(["self"]);
  });

  test("is changed once when the answer of the server is lost", async () => {
    const created = await create(newRecoveryKey());
    const next = newRecoveryKey();
    laptop.wire = async (sent, forward) => {
      const response = await forward();
      if (sent.method.endsWith("applyWrites")) {
        throw new TypeError("The connection was closed.");
      }
      return response;
    };
    const changed = await serviceOn(laptop).changeRecoveryKey(
      created,
      created.keyring,
      next,
    );
    laptop.wire = undefined;
    expect(changed.info.gen).toBe(2);
    expect(await recordKeys()).toEqual(["gen-1", "self"]);
    expect((await serviceOn(phone).unlock(next)).check.kind).toBe("newer");
  });
});

describe("a keyring that the server lost, altered or rolled back", () => {
  test("is detected when it is an old one, refuses any change, and is repaired for every device", async () => {
    const old = newRecoveryKey();
    const created = await create(old);
    const next = newRecoveryKey();
    const changed = await serviceOn(laptop).changeRecoveryKey(
      created,
      created.keyring,
      next,
    );
    await rollBack(created.keyring);
    const device = serviceOn(laptop);
    const { keys } = created;
    expect(await device.check(keys, changed.keyring)).toEqual({
      kind: "older",
    });
    expect(
      await codeOf(
        device.changeRecoveryKey(created, changed.keyring, newRecoveryKey()),
      ),
    ).toBe("older");
    // A device that knows nothing better is refused by the marker.
    expect(
      await codeOf(
        serviceOn(phone).changeRecoveryKey(created, null, newRecoveryKey()),
      ),
    ).toBe("older");
    // The current secret still opens, from the copy of the device.
    expect(
      (await device.unlock(next, { known: changed.keyring })).check.kind,
    ).toBe("older");

    const repaired = await device.repair(keys, changed.keyring);
    expect(repaired.info.gen).toBe(3);
    for (const known of [created.keyring, changed.keyring, null]) {
      expect(await serviceOn(phone).check(keys, known)).toMatchObject({
        kind: "newer",
        keyring: { gen: 3 },
      });
    }
    expect((await serviceOn(phone).unlock(next)).check.kind).toBe("newer");
    await expect(serviceOn(phone).unlock(old)).rejects.toBeInstanceOf(
      WrongSecretError,
    );
    expect((await device.repair(keys, repaired.keyring)).keyring).toEqual(
      repaired.keyring,
    );
    expect(await recordKeys()).toEqual(["gen-1", "gen-2", "self"]);
  });

  test("is created again when it disappeared, even when two devices repair at once", async () => {
    const secret = newRecoveryKey();
    const { keys, keyring } = await create(secret);
    await vault.deleteRecord("keyring", "self");
    expect(await serviceOn(laptop).check(keys, keyring)).toEqual({
      kind: "absent",
    });
    const [first, second] = await Promise.all([
      serviceOn(laptop).repair(keys, keyring),
      serviceOn(phone).repair(keys, keyring),
    ]);
    expect(first.keyring).toEqual(second.keyring);
    expect(first.info.gen).toBe(2);
    expect((await serviceOn(phone).unlock(secret)).check.kind).toBe("newer");
  });

  test("is told apart from a new vault when it disappeared after some commits", async () => {
    const { keys, keyring } = await create(newRecoveryKey());
    await vault.owner.applyWrites([
      { collection: "commit", key: "01", body: new Uint8Array(41), blobs: [] },
    ]);
    await vault.deleteRecord("keyring", "self");
    expect(await serviceOn(phone).inspect()).toBe("damaged");
    expect(await codeOf(create(newRecoveryKey()))).toBe("damaged");
    await serviceOn(laptop).repair(keys, keyring);
    expect(await serviceOn(phone).inspect()).toBe("ready");
  });

  test("is repaired when its metadata was altered", async () => {
    const secret = newRecoveryKey();
    const { keys, keyring } = await create(secret);
    const info = keyring.record.info.slice();
    info[info.length - 1]! ^= 1;
    await vault.owner.replaceKeyring({ ...keyring.record, info }, 1);
    const device = serviceOn(laptop);
    expect(await device.check(keys, keyring)).toEqual({ kind: "info-altered" });
    const repaired = await device.repair(keys, keyring);
    expect(repaired.info).toMatchObject({ name: "Notes", gen: 3 });
    expect((await serviceOn(phone).unlock(secret)).check.kind).toBe("newer");
  });
});
