import type { TestNetworkNoAppView } from "@atproto/dev-env";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import { hex } from "../../src/core/crypto/bytes.js";
import { WrongSecretError } from "../../src/core/crypto/keyring.js";
import {
  type AcceptedKeyring,
  type CreatedVault,
  KeyringError,
  KeyringService,
  listSlots,
  newRecoveryKey,
} from "../../src/core/keyring/service.js";
import type { Hook } from "../helpers/hook.js";
import { type Account, startPds } from "../helpers/local-pds.js";
import { type Line, newAccount, PdsVault } from "./kit.js";

/**
 * The first passphrase of the vault.
 */
const FIRST = "two cats and seven dogs walk to the lake";

/**
 * The passphrase that the laptop chooses later.
 */
const LAPTOP = "nine quiet otters borrow my umbrella";

/**
 * The passphrase that the phone chooses later.
 */
const PHONE = "eleven green tractors sing before breakfast";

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
 * @param passphrase The passphrase, or `null` for a recovery key alone.
 * @param recoveryKey The generated key.
 * @returns What the laptop has after the creation.
 */
function create(
  passphrase: string | null,
  recoveryKey: string,
): Promise<CreatedVault> {
  return serviceOn(laptop).create({
    name: "Notes",
    passphrase,
    recoveryKey,
    saveKey: async () => undefined,
  });
}

/**
 * Get the keys of the keyring collection.
 *
 * @returns The keyring and its markers, in order.
 */
async function recordKeys(): Promise<string[]> {
  return [...(await vault.records("keyring")).keys()].sort();
}

describe("the passphrase of a vault on the real server", () => {
  test("is created once, opens with each secret on another device, and refuses a wrong one", async () => {
    expect(await serviceOn(phone).inspect()).toBe("unfinished");
    const recoveryKey = newRecoveryKey();
    const created = await create(FIRST, recoveryKey);
    expect(await serviceOn(phone).inspect()).toBe("ready");
    for (const secret of [FIRST, recoveryKey]) {
      const opened = await serviceOn(phone).unlock(secret);
      expect(hex(opened.masterKey)).toBe(hex(created.masterKey));
      expect(opened.check).toMatchObject({
        kind: "newer",
        info: { name: "Notes", gen: 1 },
        keyring: { cid: created.keyring.cid },
      });
    }
    await expect(serviceOn(phone).unlock(LAPTOP)).rejects.toBeInstanceOf(
      WrongSecretError,
    );
    // The server never sees the name, the secrets nor the master key.
    const seen = laptop.sent.map(({ body }) => body ?? "").join("\n");
    expect(seen).not.toContain("Notes");
    expect(seen).not.toContain(FIRST);
    expect(seen).not.toContain(recoveryKey);
  });

  test("ends with one passphrase, that opens, when two devices change it at the same time", async () => {
    const recoveryKey = newRecoveryKey();
    const created = await create(null, recoveryKey);
    const attempts = await Promise.allSettled([
      serviceOn(laptop).changePassphrase(created, created.keyring, LAPTOP),
      serviceOn(phone).changePassphrase(created, created.keyring, PHONE),
    ]);
    // Who was replaced right away is told so, and nobody else.
    for (const attempt of attempts) {
      if (attempt.status === "rejected") {
        expect((attempt.reason as KeyringError).code).toBe("superseded");
      }
    }
    expect(attempts.some(({ status }) => status === "fulfilled")).toBe(true);
    expect(await recordKeys()).toEqual(["gen-1", "gen-2", "self"]);
    const stored = (await serviceOn(laptop).check(
      created.keys,
      created.keyring,
    )) as { kind: string; keyring: AcceptedKeyring };
    expect(stored).toMatchObject({ kind: "newer", keyring: { gen: 3 } });
    const slots = await listSlots(created.keys, stored.keyring);
    expect(slots.map(({ kind }) => kind)).toEqual([
      "generated-key",
      "passphrase",
    ]);
    const opened = await Promise.allSettled(
      [LAPTOP, PHONE].map((secret) => serviceOn(phone).unlock(secret)),
    );
    expect(opened.filter(({ status }) => status === "fulfilled")).toHaveLength(
      1,
    );
    // The one that opens is the one that its device announced as changed.
    const at = opened.findIndex(({ status }) => status === "fulfilled");
    expect(attempts[at]!.status).toBe("fulfilled");
    expect(hex((await serviceOn(phone).unlock(recoveryKey)).masterKey)).toBe(
      hex(created.masterKey),
    );
  });

  test("keeps both changes when one device changes the passphrase and the other one the recovery key", async () => {
    const created = await create(null, newRecoveryKey());
    const recoveryKey = newRecoveryKey();
    let met = false;
    const changed = await serviceOn(laptop, async ({ method, when }) => {
      if (!met && method === "replaceKeyring" && when === "before") {
        met = true;
        await serviceOn(phone).changeRecoveryKey(
          created,
          created.keyring,
          recoveryKey,
        );
      }
    }).changePassphrase(created, created.keyring, LAPTOP);
    expect(changed.info.gen).toBe(3);
    for (const secret of [LAPTOP, recoveryKey]) {
      const { masterKey, check } = await serviceOn(phone).unlock(secret, {
        known: changed.keyring,
      });
      expect(hex(masterKey)).toBe(hex(created.masterKey));
      expect(check.kind).toBe("same");
    }
  });
});
