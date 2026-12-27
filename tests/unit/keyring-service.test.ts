import { describe, expect, test } from "vitest";
import type { RemoteStore } from "../../src/core/contracts.js";
import { hex, randomBytes } from "../../src/core/crypto/bytes.js";
import {
  type Kdf,
  newKdf,
  type Slot,
  UnsupportedKeyringError,
  wrapMasterKey,
  WrongSecretError,
} from "../../src/core/crypto/keyring.js";
import { newMasterKey, openVaultKeys } from "../../src/core/crypto/keys.js";
import {
  type KeyringRecord,
  sealKeyring,
} from "../../src/core/format/keyring.js";
import {
  type AcceptedKeyring,
  type KeyringCheck,
  KeyringError,
  KeyringService,
  listSlots,
  newRecoveryKey,
  type NewVault,
  type UnlockedVault,
  WeakPassphraseError,
} from "../../src/core/keyring/service.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import { FakeServer } from "../helpers/fake-remote.js";
import type { Hook, HookPoint } from "../helpers/hook.js";

/**
 * A passphrase that the service accepts, and that also reads as a generated
 * key.
 */
const PASSPHRASE = "two cats and seven dogs walk to the lake";

/**
 * Another passphrase that the service accepts.
 */
const OTHER_PASSPHRASE = "nine quiet otters borrow my umbrella";

/**
 * A slot of a version that does not exist yet.
 */
const FUTURE_SLOT: Slot = {
  kdf: { name: "passkey-prf", salt: new Uint8Array(16), rounds: 7 },
  wrapped: new Uint8Array(60).fill(9),
};

/**
 * The content of a keyring to build by hand.
 */
interface Content {
  /**
   * The slots in clear.
   */
  slots: Slot[];

  /**
   * The generation to announce, 1 when absent.
   */
  gen?: number;
}

/**
 * Create the cheapest passphrase parameters that a reader accepts.
 *
 * @returns The parameters, with a new salt.
 */
function cheap(): Kdf {
  return {
    name: "argon2id",
    version: 19,
    m: 19456,
    t: 1,
    p: 1,
    salt: randomBytes(16),
  };
}

/**
 * Create the keys of a new vault.
 *
 * @returns The result of an unlock, without any server.
 */
async function newKeys(): Promise<UnlockedVault> {
  const masterKey = newMasterKey();
  return { masterKey, keys: await openVaultKeys(masterKey) };
}

/**
 * Wrap the master key of a vault.
 *
 * @param vault The keys of the vault.
 * @param secret The secret that opens the slot.
 * @param kdf The derivation to use, the one of a generated key by default.
 * @returns A slot to put in a keyring of this vault.
 */
function slotOf(
  { masterKey, keys }: UnlockedVault,
  secret: string,
  kdf: Kdf = newKdf("hkdf-sha256"),
): Promise<Slot> {
  return wrapMasterKey(masterKey, keys.keyId, kdf, secret);
}

/**
 * Build a keyring by hand.
 *
 * @param vault The keys of the vault.
 * @param content The slots and the generation.
 * @returns The record.
 */
function keyringOf(
  { keys }: UnlockedVault,
  { slots, gen = 1 }: Content,
): Promise<KeyringRecord> {
  return sealKeyring(
    keys.metaBits,
    { v: 1, keyId: keys.keyId, slots },
    {
      name: "Notes",
      // A field that this version does not know.
      ...{ color: "blue" },
      gen,
      slots: slots.map((_, at) => ({ label: `Slot ${at}`, createdAt: at })),
    },
  );
}

/**
 * Create a server that has the vault of one generated key.
 *
 * @returns The server, the keys, the generated key, and what a device that
 *   just unlocked the vault remembers.
 */
async function openVault(): Promise<{
  server: FakeServer;
  vault: UnlockedVault;
  secret: string;
  known: AcceptedKeyring;
}> {
  const server = new FakeServer();
  const vault = await newKeys();
  const secret = newRecoveryKey();
  const record = await keyringOf(vault, {
    slots: [await slotOf(vault, secret)],
  });
  await server.connect().createKeyring(record);
  return { server, vault, secret, known: await storedOn(server, 1) };
}

/**
 * Read the keyring as a device that accepts it remembers it.
 *
 * @param server The server to read.
 * @param gen The generation that it is known to have.
 * @returns The keyring to remember.
 *
 * @throws {Error} When the server has none.
 */
async function storedOn(
  server: FakeServer,
  gen: number,
): Promise<AcceptedKeyring> {
  const stored = await server.connect().getKeyring();
  if (!stored) {
    throw new Error("The server has no keyring.");
  }
  return { ...stored, gen };
}

/**
 * Connect a device to a server.
 *
 * @param server The server of the vault.
 * @param hook The hook to call around its requests.
 * @returns The keyring service of the device.
 */
function deviceOn(server: FakeServer, hook?: Hook): KeyringService {
  return new KeyringService({
    store: server.connect(hook),
    handle: "marmotte.example",
    now: () => 1234,
  });
}

/**
 * Create a hook that acts once, at one point.
 *
 * @param method The method to wait for.
 * @param when The moment to act.
 * @param act What to do.
 * @returns The hook.
 */
function once(
  method: string,
  when: HookPoint["when"],
  act: () => Promise<unknown> | void,
): Hook {
  let isDone = false;
  return async (point) => {
    if (!isDone && point.method === method && point.when === when) {
      isDone = true;
      await act();
    }
  };
}

/**
 * Lose the connection.
 *
 * @throws {RemoteError} In every case.
 */
function cut(): void {
  throw new RemoteError("offline", "NetworkError");
}

/**
 * Describe a new vault, with a store of keys that forgets everything.
 *
 * @param fields The fields that matter to the test.
 * @returns The description to create.
 */
function newVault(fields: Partial<NewVault>): NewVault {
  return {
    name: "Notes",
    passphrase: null,
    recoveryKey: null,
    saveKey: async () => {},
    ...fields,
  };
}

/**
 * Get the error that an operation ends with.
 *
 * @param operation The operation that has to fail.
 * @returns What it rejected with.
 *
 * @throws {Error} When the operation succeeds.
 */
async function errorOf(operation: Promise<unknown>): Promise<unknown> {
  let result: unknown;
  try {
    result = await operation;
  } catch (error) {
    return error;
  }
  throw new Error(`The operation succeeded: ${JSON.stringify(result)}`);
}

/**
 * Get the reason that a keyring operation gives when it stops.
 *
 * @param operation The operation that has to stop.
 * @returns The code of the reason.
 *
 * @throws {Error} When the operation succeeds, or ends with another error.
 */
async function codeOf(operation: Promise<unknown>): Promise<string> {
  const error = await errorOf(operation);
  if (!(error instanceof KeyringError)) {
    throw error;
  }
  return error.code;
}

/**
 * Get the keys of the keyring collection.
 *
 * @param store Any device.
 * @returns The keyring and its markers, in order.
 */
async function recordKeys(store: RemoteStore): Promise<string[]> {
  const { items } = await store.listKeys("keyring");
  return items.map(({ key }) => key).sort();
}

describe("creating a vault", () => {
  test("a generated key alone opens the new vault on another device", async () => {
    const server = new FakeServer();
    const recoveryKey = newRecoveryKey();
    const created = await deviceOn(server).create(newVault({ recoveryKey }));
    const other = await deviceOn(server).unlock(
      recoveryKey.toLowerCase().replace(/-/gu, " "),
    );
    expect(hex(other.masterKey)).toBe(hex(created.masterKey));
    expect(other.check).toMatchObject({
      kind: "newer",
      info: { name: "Notes", gen: 1 },
      keyring: { cid: created.keyring.cid },
    });
    expect(await listSlots(created.keys, created.keyring)).toEqual([
      { label: "Recovery key", createdAt: 1234, kind: "generated-key" },
    ]);
  });

  test("a passphrase and its recovery key both open the vault, even when the passphrase looks like a key", async () => {
    const server = new FakeServer();
    const recoveryKey = newRecoveryKey();
    const progress: number[] = [];
    const created = await deviceOn(server).create(
      newVault({
        passphrase: PASSPHRASE,
        recoveryKey,
        onProgress: (fraction) => progress.push(fraction),
      }),
    );
    expect(await listSlots(created.keys, created.keyring)).toEqual([
      { label: "Passphrase", createdAt: 1234, kind: "passphrase" },
      { label: "Recovery key", createdAt: 1234, kind: "generated-key" },
    ]);
    expect(progress[progress.length - 1]).toBe(1);
    for (const secret of [PASSPHRASE, recoveryKey]) {
      const { masterKey } = await deviceOn(server).unlock(secret);
      expect(hex(masterKey)).toBe(hex(created.masterKey));
    }
  });

  test("a vault without any secret, or with a bad one, is never created", async () => {
    const server = new FakeServer();
    const device = deviceOn(server);
    expect(await errorOf(device.create(newVault({})))).toBeInstanceOf(
      RangeError,
    );
    expect(
      await errorOf(device.create(newVault({ recoveryKey: "not a key" }))),
    ).toBeInstanceOf(RangeError);
    for (const [passphrase, name, problem] of [
      ["short", "Notes", "too-short"],
      ["the marmotte wakes at dawn", "Notes", "personal"],
      ["my recipes stay with me", "Recipes", "personal"],
    ] as const) {
      const error = await errorOf(
        device.create(
          newVault({ name, passphrase, recoveryKey: newRecoveryKey() }),
        ),
      );
      expect(error).toBeInstanceOf(WeakPassphraseError);
      expect((error as WeakPassphraseError).problem).toBe(problem);
    }
    expect(server.writes).toBe(0);
  });

  test("the master key is stored on the device before the keyring exists", async () => {
    const server = new FakeServer();
    const saved: string[] = [];
    const created = await deviceOn(server).create(
      newVault({
        recoveryKey: newRecoveryKey(),
        saveKey: async (masterKey, keyId) => {
          expect(server.writes).toBe(0);
          saved.push(hex(masterKey), hex(keyId));
        },
      }),
    );
    expect(saved).toEqual([hex(created.masterKey), hex(created.keys.keyId)]);
  });

  test("nothing is created when the device cannot store the master key", async () => {
    const server = new FakeServer();
    const full = new Error("The secret storage is full.");
    const error = await errorOf(
      deviceOn(server).create(
        newVault({
          recoveryKey: newRecoveryKey(),
          saveKey: () => Promise.reject(full),
        }),
      ),
    );
    expect(error).toBe(full);
    expect(await server.connect().getKeyring()).toBeNull();
  });

  test("a creation whose answer is lost succeeds when the keyring is ours", async () => {
    const server = new FakeServer();
    const recoveryKey = newRecoveryKey();
    const created = await deviceOn(
      server,
      once("createKeyring", "after", cut),
    ).create(newVault({ recoveryKey }));
    expect(server.writes).toBe(1);
    const other = await deviceOn(server).unlock(recoveryKey);
    expect(hex(other.masterKey)).toBe(hex(created.masterKey));
  });

  test("a creation that never reached the server fails, and can start again", async () => {
    const server = new FakeServer();
    const recoveryKey = newRecoveryKey();
    const device = deviceOn(server, once("createKeyring", "before", cut));
    expect(
      await errorOf(device.create(newVault({ recoveryKey }))),
    ).toMatchObject({ kind: "offline" });
    expect(await server.connect().getKeyring()).toBeNull();
    await device.create(newVault({ recoveryKey }));
    await deviceOn(server).unlock(recoveryKey);
  });

  test("a creation interrupted before its check is recognized by its master key", async () => {
    const server = new FakeServer();
    const recoveryKey = newRecoveryKey();
    let masterKey = new Uint8Array();
    // The first reading happens before the creation, the second one after.
    let reads = 0;
    const interrupted = deviceOn(server, ({ method, when }) => {
      if (method === "getKeyring" && when === "before" && ++reads === 2) {
        cut();
      }
    });
    await errorOf(
      interrupted.create(
        newVault({
          recoveryKey,
          saveKey: async (key) => {
            masterKey = key.slice();
          },
        }),
      ),
    );
    expect(server.writes).toBe(1);

    const again = await deviceOn(server).create(
      newVault({ recoveryKey, masterKey }),
    );
    expect(hex(again.masterKey)).toBe(hex(masterKey));
    expect(
      await errorOf(
        deviceOn(server).create(
          newVault({ recoveryKey: newRecoveryKey(), masterKey }),
        ),
      ),
    ).toBeInstanceOf(WrongSecretError);
    expect(server.writes).toBe(1);
  });

  test("the second of two devices that create at once is told so, and changes nothing", async () => {
    const server = new FakeServer();
    const first = newRecoveryKey();
    const second = newRecoveryKey();
    const late = deviceOn(
      server,
      once("createKeyring", "before", () =>
        deviceOn(server).create(newVault({ recoveryKey: first })),
      ),
    );
    expect(await codeOf(late.create(newVault({ recoveryKey: second })))).toBe(
      "exists",
    );
    await deviceOn(server).unlock(first);
    expect(await errorOf(deviceOn(server).unlock(second))).toBeInstanceOf(
      WrongSecretError,
    );
  });

  test("a vault that has records and no keyring is never used again", async () => {
    const server = new FakeServer();
    const device = deviceOn(server);
    expect(await device.inspect()).toBe("unfinished");
    await server
      .connect()
      .applyWrites([
        { collection: "commit", key: "aa", body: randomBytes(50), blobs: [] },
      ]);
    expect(await device.inspect()).toBe("damaged");
    expect(
      await codeOf(device.create(newVault({ recoveryKey: newRecoveryKey() }))),
    ).toBe("damaged");
    expect(await server.connect().getKeyring()).toBeNull();
    expect(await deviceOn((await openVault()).server).inspect()).toBe("ready");
  });
});

describe("unlocking a vault", () => {
  test("a passphrase opens with a growing progress, and a wrong one does not", async () => {
    const server = new FakeServer();
    const vault = await newKeys();
    await server.connect().createKeyring(
      await keyringOf(vault, {
        slots: [await slotOf(vault, PASSPHRASE, cheap())],
      }),
    );
    const progress: number[] = [];
    const { masterKey } = await deviceOn(server).unlock(PASSPHRASE, {
      onProgress: (fraction) => progress.push(fraction),
    });
    expect(hex(masterKey)).toBe(hex(vault.masterKey));
    expect(progress.length).toBeGreaterThan(10);
    expect([...progress].sort((a, b) => a - b)).toEqual(progress);
    expect(
      await errorOf(deviceOn(server).unlock(OTHER_PASSPHRASE)),
    ).toBeInstanceOf(WrongSecretError);
  });

  test("an unlock stops when the user cancels it", async () => {
    const server = new FakeServer();
    const vault = await newKeys();
    await server.connect().createKeyring(
      await keyringOf(vault, {
        slots: [await slotOf(vault, PASSPHRASE, cheap())],
      }),
    );
    const controller = new AbortController();
    const error = await errorOf(
      deviceOn(server).unlock(PASSPHRASE, {
        signal: controller.signal,
        onProgress: () => controller.abort(),
      }),
    );
    expect(error).toMatchObject({ name: "AbortError" });
  });

  test("a vault without a keyring is told apart from a wrong secret", async () => {
    expect(
      await codeOf(deviceOn(new FakeServer()).unlock(newRecoveryKey())),
    ).toBe("absent");
  });

  test("the keyring of another vault is refused, even with a secret that opens it", async () => {
    const { server, secret } = await openVault();
    const mine = await openVault();
    const device = deviceOn(server);
    const { keyId } = mine.vault.keys;
    expect(await codeOf(device.unlock(secret, { keyId }))).toBe("other-key");
    expect(
      await codeOf(device.unlock(mine.secret, { known: mine.known })),
    ).toBe("other-key");
  });

  test("a slot whose parameters are too weak or too costly is never tried", async () => {
    const vault = await newKeys();
    const slot = await slotOf(vault, PASSPHRASE, cheap());
    for (const parameters of [{ m: 8 }, { t: 0 }, { m: 262144, t: 10 }]) {
      const server = new FakeServer();
      const altered = { ...slot, kdf: { ...slot.kdf, ...parameters } };
      await server
        .connect()
        .createKeyring(await keyringOf(vault, { slots: [altered] }));
      expect(await errorOf(deviceOn(server).unlock(PASSPHRASE))).toBeInstanceOf(
        UnsupportedKeyringError,
      );
    }
  });

  test("a keyring with altered metadata opens, and is reported", async () => {
    const { server, vault, secret, known } = await openVault();
    server.alterRecord("keyring", "self", randomBytes(300));
    const result = await deviceOn(server).unlock(secret, { known });
    expect(hex(result.masterKey)).toBe(hex(vault.masterKey));
    expect(result.check).toEqual({ kind: "info-altered" });
  });

  test("the current secret opens from the local copy when the server went back in time", async () => {
    const { server, vault, secret, known } = await openVault();
    const goBack = server.backup();
    const current = newRecoveryKey();
    const changed = await deviceOn(server).changeRecoveryKey(
      vault,
      known,
      current,
    );
    goBack();
    for (const typed of [secret, current]) {
      const result = await deviceOn(server).unlock(typed, {
        known: changed.keyring,
      });
      expect(hex(result.masterKey)).toBe(hex(vault.masterKey));
      expect(result.check).toEqual({ kind: "older" });
    }
    server.deleteRecord("keyring", "self");
    const result = await deviceOn(server).unlock(current, {
      known: changed.keyring,
    });
    expect(result.check).toEqual({ kind: "absent" });
  });

  test("a secret that another device replaced no longer opens, even with an old local copy", async () => {
    const { server, vault, secret, known } = await openVault();
    const current = newRecoveryKey();
    await deviceOn(server).changeRecoveryKey(vault, known, current);
    expect(
      await errorOf(deviceOn(server).unlock(secret, { known })),
    ).toBeInstanceOf(WrongSecretError);
    const { check } = await deviceOn(server).unlock(current, { known });
    expect(check).toMatchObject({ kind: "newer", keyring: { gen: 2 } });
  });
});

describe("comparing the server with the last accepted keyring", () => {
  test("each anomaly has its own result, and only a later authentic keyring is accepted", async () => {
    const vault = await newKeys();
    const stranger = await newKeys();
    const secret = newRecoveryKey();
    const slots = [await slotOf(vault, secret)];
    const first = await keyringOf(vault, { slots, gen: 4 });
    const known: AcceptedKeyring = { record: first, cid: "first", gen: 4 };
    const added = [...slots, await slotOf(vault, newRecoveryKey())];
    const later = await keyringOf(vault, { slots: added, gen: 5 });

    const cases: [KeyringCheck["kind"], KeyringRecord][] = [
      ["same", first],
      ["newer", later],
      ["older", await keyringOf(vault, { slots, gen: 3 })],
      ["forked", await keyringOf(vault, { slots: added, gen: 4 })],
      // The metadata of one keyring, with the slots of another one.
      ["slots-altered", { ...later, slots }],
      ["slots-altered", { ...first, slots: [...slots, FUTURE_SLOT] }],
      [
        "info-altered",
        {
          ...(await keyringOf(stranger, { slots: added, gen: 9 })),
          keyId: vault.keys.keyId,
        },
      ],
      ["info-altered", { ...later, info: new Uint8Array(0) }],
      ["other-key", await keyringOf(stranger, { slots, gen: 9 })],
    ];
    for (const [kind, record] of cases) {
      const server = new FakeServer();
      await server.connect().createKeyring(record);
      const check = await deviceOn(server).check(vault.keys, known);
      expect(check.kind).toBe(kind);
      if (kind === "newer") {
        expect(check).toMatchObject({
          keyring: { ...(await storedOn(server, 5)) },
        });
      }
    }
    expect(await deviceOn(new FakeServer()).check(vault.keys, known)).toEqual({
      kind: "absent",
    });
  });
});

describe("changing a secret", () => {
  test("a new passphrase replaces every passphrase, and keeps the other slots", async () => {
    const server = new FakeServer();
    const vault = await newKeys();
    const recoveryKey = newRecoveryKey();
    const old = await slotOf(vault, "the old passphrase", cheap());
    const recovery = await slotOf(vault, recoveryKey);
    await server.connect().createKeyring(
      await keyringOf(vault, {
        slots: [
          old,
          recovery,
          FUTURE_SLOT,
          // A passphrase of a stronger version, which this one cannot open.
          { ...old, kdf: { ...old.kdf, m: 1_048_576 } },
        ],
      }),
    );
    const known = await storedOn(server, 1);
    let opened = 0;
    const changed = await deviceOn(server).changePassphrase(
      vault,
      known,
      OTHER_PASSPHRASE,
      (fraction) => {
        opened = fraction;
      },
    );

    expect(opened).toBe(1);
    expect(changed.keyring).toEqual(await storedOn(server, 2));
    const { slots } = changed.keyring.record;
    expect(slots.slice(0, 2)).toEqual([recovery, FUTURE_SLOT]);
    // The cost of a new slot never comes from the keyring that it replaces.
    expect(slots[2]?.kdf).toMatchObject({ version: 19, m: 65536, t: 3, p: 1 });
    expect(changed.info).toMatchObject({ name: "Notes", color: "blue" });
    expect(await listSlots(vault.keys, changed.keyring)).toEqual([
      { label: "Slot 1", createdAt: 1, kind: "generated-key" },
      { label: "Slot 2", createdAt: 2, kind: "unsupported" },
      { label: "Passphrase", createdAt: 1234, kind: "passphrase" },
    ]);
    expect(await recordKeys(server.connect())).toEqual(["gen-1", "self"]);
    await deviceOn(server).unlock(recoveryKey);
    await deviceOn(server).unlock(OTHER_PASSPHRASE);
  });

  test("a weak passphrase changes nothing", async () => {
    const { server, vault, known } = await openVault();
    expect(
      await errorOf(
        deviceOn(server).changePassphrase(vault, known, "password123456"),
      ),
    ).toBeInstanceOf(WeakPassphraseError);
    expect(await storedOn(server, 1)).toEqual(known);
  });

  test("a new recovery key replaces the old one, and keeps the passphrase", async () => {
    const server = new FakeServer();
    const vault = await newKeys();
    const old = newRecoveryKey();
    const current = newRecoveryKey();
    await server.connect().createKeyring(
      await keyringOf(vault, {
        slots: [
          await slotOf(vault, PASSPHRASE, cheap()),
          await slotOf(vault, old),
        ],
      }),
    );
    await deviceOn(server).changeRecoveryKey(vault, null, current);
    await deviceOn(server).unlock(current);
    await deviceOn(server).unlock(PASSPHRASE);
    expect(await errorOf(deviceOn(server).unlock(old))).toBeInstanceOf(
      WrongSecretError,
    );
  });

  test("two devices that change at once both keep their change", async () => {
    const { server, vault, known } = await openVault();
    const recoveryKey = newRecoveryKey();
    const late = deviceOn(
      server,
      once("replaceKeyring", "before", () =>
        deviceOn(server).changeRecoveryKey(vault, known, recoveryKey),
      ),
    );
    const { keyring } = await late.changePassphrase(vault, known, PASSPHRASE);
    expect(keyring).toEqual(await storedOn(server, 3));
    expect(await listSlots(vault.keys, keyring)).toMatchObject([
      { kind: "generated-key" },
      { kind: "passphrase" },
    ]);
    await deviceOn(server).unlock(recoveryKey);
    await deviceOn(server).unlock(PASSPHRASE);
  });

  test("the last of many changes of the same secret is the one that opens", async () => {
    const { server, vault, known } = await openVault();
    // Every device reads the first generation before any of them writes.
    const results = await Promise.all(
      Array.from({ length: 4 }, async () => {
        const secret = newRecoveryKey();
        const failure = await deviceOn(server)
          .changeRecoveryKey(vault, known, secret)
          .then(
            () => null,
            (error: unknown) => error,
          );
        return { secret, failure };
      }),
    );
    const opened: boolean[] = [];
    for (const { secret, failure } of results) {
      if (failure !== null) {
        expect(failure).toMatchObject({ code: "superseded" });
      }
      const error = await deviceOn(server)
        .unlock(secret)
        .then(
          () => null,
          (reason: unknown) => reason,
        );
      expect(error === null || error instanceof WrongSecretError).toBe(true);
      opened.push(error === null);
      expect(error === null && failure !== null).toBe(false);
    }
    expect(opened.filter(Boolean)).toHaveLength(1);
    expect(await recordKeys(server.connect())).toEqual([
      "gen-1",
      "gen-2",
      "gen-3",
      "gen-4",
      "self",
    ]);
  });

  test("a change that another device replaced before its check is not announced", async () => {
    const { server, vault, known } = await openVault();
    const winner = newRecoveryKey();
    const device = deviceOn(
      server,
      once("replaceKeyring", "after", () =>
        deviceOn(server).changeRecoveryKey(vault, known, winner),
      ),
    );
    expect(
      await codeOf(device.changeRecoveryKey(vault, known, newRecoveryKey())),
    ).toBe("superseded");
    await deviceOn(server).unlock(winner);
  });

  test("a change whose answer is lost is made once, and succeeds", async () => {
    const { server, vault, known } = await openVault();
    const current = newRecoveryKey();
    const device = deviceOn(server, once("replaceKeyring", "after", cut));
    const changed = await device.changeRecoveryKey(vault, known, current);
    expect(changed.keyring).toEqual(await storedOn(server, 2));
    await deviceOn(server).unlock(current);
  });

  test("a change that never reached the server fails, and the old secret still opens", async () => {
    const { server, vault, secret, known } = await openVault();
    const device = deviceOn(server, once("replaceKeyring", "before", cut));
    expect(
      await errorOf(device.changeRecoveryKey(vault, known, newRecoveryKey())),
    ).toMatchObject({ kind: "offline" });
    await deviceOn(server).unlock(secret);
    expect(await storedOn(server, 1)).toEqual(known);
  });

  test("a change gives up when other devices always write first", async () => {
    const { server, vault, known } = await openVault();
    const other = deviceOn(server);
    let last = "";
    const device = deviceOn(server, async ({ method, when }) => {
      if (method === "replaceKeyring" && when === "before") {
        last = newRecoveryKey();
        await other.changeRecoveryKey(vault, known, last);
      }
    });
    expect(
      await codeOf(device.changeRecoveryKey(vault, known, newRecoveryKey())),
    ).toBe("busy");
    await deviceOn(server).unlock(last);
  });

  test("a keyring that is altered, older or gone is not a base for a change", async () => {
    const { server, vault, known } = await openVault();
    const goBack = server.backup();
    const changed = await deviceOn(server).changeRecoveryKey(
      vault,
      known,
      newRecoveryKey(),
    );
    const change = () =>
      codeOf(
        deviceOn(server).changeRecoveryKey(
          vault,
          changed.keyring,
          newRecoveryKey(),
        ),
      );
    goBack();
    expect(await change()).toBe("older");
    server.alterRecord("keyring", "self", randomBytes(300));
    expect(await change()).toBe("info-altered");
    server.dropRecord("keyring", "self");
    expect(await change()).toBe("absent");
    expect(await recordKeys(server.connect())).toEqual([]);
  });

  test("a keyring with 8 slots is refused a ninth one", async () => {
    const server = new FakeServer();
    const vault = await newKeys();
    await server.connect().createKeyring(
      await keyringOf(vault, {
        slots: Array.from({ length: 8 }, () => FUTURE_SLOT),
      }),
    );
    const known = await storedOn(server, 1);
    expect(
      await codeOf(
        deviceOn(server).changeRecoveryKey(vault, known, newRecoveryKey()),
      ),
    ).toBe("full");
    expect(await storedOn(server, 1)).toEqual(known);
  });
});

describe("repairing a keyring", () => {
  test("a lost, altered, old or forked keyring is replaced by the local copy, that every device accepts", async () => {
    const damages: ((
      server: FakeServer,
      vault: UnlockedVault,
      first: KeyringRecord,
    ) => Promise<void> | void)[] = [
      (server) => server.deleteRecord("keyring", "self"),
      (server) => server.alterRecord("keyring", "self", randomBytes(300)),
      (server, _, first) => server.connect().replaceKeyring(first, 2),
      async (server, vault) => {
        const slots = [await slotOf(vault, newRecoveryKey())];
        await server
          .connect()
          .replaceKeyring(await keyringOf(vault, { slots, gen: 2 }), 2);
      },
    ];
    for (const damage of damages) {
      const { server, vault, known } = await openVault();
      const current = newRecoveryKey();
      const { keyring } = await deviceOn(server).changeRecoveryKey(
        vault,
        known,
        current,
      );
      await damage(server, vault, known.record);
      const repaired = await deviceOn(server).repair(vault.keys, keyring);
      expect(repaired.keyring.gen).toBeGreaterThan(2);
      expect(repaired.keyring).toEqual(
        await storedOn(server, repaired.keyring.gen),
      );
      expect(repaired.keyring.record.slots).toEqual(keyring.record.slots);
      for (const accepted of [null, known, keyring]) {
        const { check } = await deviceOn(server).unlock(current, {
          known: accepted,
        });
        expect(check.kind).toBe("newer");
      }
      await deviceOn(server).changeRecoveryKey(
        vault,
        repaired.keyring,
        newRecoveryKey(),
      );
    }
  });

  test("a server that shows a generation already left is detected, then repaired", async () => {
    const { server, vault, secret, known } = await openVault();
    const changed = await deviceOn(server).changeRecoveryKey(
      vault,
      known,
      newRecoveryKey(),
    );
    await server.connect().replaceKeyring(known.record, 2);
    // This device never saw the second generation, so nothing looks wrong
    // until it writes.
    const device = deviceOn(server);
    const before = server.writes;
    expect((await device.check(vault.keys, known)).kind).toBe("same");
    expect(
      await codeOf(device.changeRecoveryKey(vault, known, newRecoveryKey())),
    ).toBe("older");
    expect(server.writes).toBe(before);

    await device.repair(vault.keys, known);
    await deviceOn(server).unlock(secret);
    const other = await deviceOn(server).check(vault.keys, changed.keyring);
    expect(other.kind).toBe("newer");
    await device.changeRecoveryKey(vault, known, newRecoveryKey());
  });

  test("the keyring of another vault is never overwritten", async () => {
    const { vault, known } = await openVault();
    const other = await openVault();
    expect(await codeOf(deviceOn(other.server).repair(vault.keys, known))).toBe(
      "other-key",
    );
    expect(await storedOn(other.server, 1)).toEqual(other.known);
  });

  test("a keyring that is fine, or that another device repaired, is left alone", async () => {
    const { server, vault, known } = await openVault();
    const device = deviceOn(server);
    expect((await device.repair(vault.keys, known)).keyring).toEqual(known);
    const changed = await device.changeRecoveryKey(
      vault,
      known,
      newRecoveryKey(),
    );
    const before = server.writes;
    expect((await device.repair(vault.keys, known)).keyring).toEqual(
      changed.keyring,
    );
    expect(server.writes).toBe(before);
  });

  test("two devices that repair at once end with the same keyring", async () => {
    const { server, vault, secret, known } = await openVault();
    server.deleteRecord("keyring", "self");
    const repaired = await Promise.all(
      [1, 2].map(() => deviceOn(server).repair(vault.keys, known)),
    );
    const stored = await storedOn(server, 2);
    expect(repaired.map(({ keyring }) => keyring)).toEqual([stored, stored]);
    await deviceOn(server).unlock(secret);
  });

  test("a repair whose answer is lost is made once, and one that never left fails", async () => {
    const { server, vault, known } = await openVault();
    server.deleteRecord("keyring", "self");
    const before = server.writes;
    expect(
      await errorOf(
        deviceOn(server, once("createKeyring", "before", cut)).repair(
          vault.keys,
          known,
        ),
      ),
    ).toMatchObject({ kind: "offline" });
    expect(server.writes).toBe(before);
    const { keyring } = await deviceOn(
      server,
      once("createKeyring", "after", cut),
    ).repair(vault.keys, known);
    expect(keyring).toEqual(await storedOn(server, 2));
    expect(server.writes).toBe(before + 1);
  });

  test("a repair gives up when the server never shows it", async () => {
    const { server, vault, known } = await openVault();
    server.deleteRecord("keyring", "self");
    // The server accepts each write, and serves the state before it.
    const goBack = server.backup();
    const device = deviceOn(server, ({ method, when }) => {
      if (method === "createKeyring" && when === "after") {
        goBack();
      }
    });
    expect(await codeOf(device.repair(vault.keys, known))).toBe("busy");
  });
});

describe("checking a secret before the key is erased", () => {
  test("only a secret that opens the current keyring is accepted", async () => {
    const { server, vault, secret, known } = await openVault();
    const device = deviceOn(server);
    const { keyring } = await device.verifySecret(vault.keys, known, secret);
    expect(keyring).toEqual(known);
    expect(
      await errorOf(device.verifySecret(vault.keys, known, newRecoveryKey())),
    ).toBeInstanceOf(WrongSecretError);
  });

  test("an old secret is refused when the server went back in time", async () => {
    const { server, vault, secret, known } = await openVault();
    const goBack = server.backup();
    const { keyring } = await deviceOn(server).changeRecoveryKey(
      vault,
      known,
      newRecoveryKey(),
    );
    goBack();
    expect(
      await codeOf(deviceOn(server).verifySecret(vault.keys, keyring, secret)),
    ).toBe("older");
  });
});
