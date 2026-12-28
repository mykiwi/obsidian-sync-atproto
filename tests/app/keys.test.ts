import { describe, expect, test } from "vitest";
import { hex, unbase64 } from "../../src/core/crypto/bytes.js";
import type { TableName } from "../../src/core/contracts.js";
import { UserError } from "../../src/core/app/model.js";
import {
  createVault,
  FakeAccount,
  FakePlatform,
  launch,
  settle,
} from "../helpers/fake-platform.js";

/**
 * A passphrase that is accepted for a new vault.
 */
const PASSPHRASE = "seven lamps under a wooden bridge";

/**
 * Every table of a local state, to look for something that leaked in it.
 */
const TABLES: Record<TableName, true> = {
  commits: true,
  index: true,
  intents: true,
  requests: true,
  events: true,
  aside: true,
  problems: true,
  packs: true,
  ready: true,
  refusals: true,
  hashes: true,
  meta: true,
};

/**
 * Write a value as a text, with each byte string in hexadecimal.
 *
 * @param value The value to describe.
 * @returns The text to search in.
 */
function dump(value: unknown): string {
  return JSON.stringify(value, (_, item: unknown) =>
    item instanceof Uint8Array ? hex(item) : item,
  );
}

/**
 * Get everything that a device and its server keep, except the secrets of the
 * device.
 *
 * @param account The account of the device.
 * @param platform The device.
 * @returns The texts to search in, by place.
 */
async function visible(
  account: FakeAccount,
  platform: FakePlatform,
): Promise<Record<string, string>> {
  const places: Record<string, string> = {
    settings: dump(platform.settings),
    values: dump([...platform.values]),
    notices: dump(platform.notices),
  };
  for (const [name, store] of platform.stores) {
    for (const table of Object.keys(TABLES) as TableName[]) {
      places[`${name}/${table}`] = dump([...(await store.readAll(table))]);
    }
  }
  for (const [uri, server] of account.vaults) {
    const remote = server.connect();
    const packs = await remote.listKeys("pack");
    places[uri] = dump([
      await remote.getKeyring(),
      await remote.listCommits(),
      await Promise.all(packs.items.map(({ key }) => remote.getPack(key))),
    ]);
  }
  return places;
}

/**
 * Get the name of the only secret of a device, and its value.
 *
 * @param platform The device.
 * @returns The name and the value.
 */
function secretOf(platform: FakePlatform): [string, string] {
  expect(platform.secrets.size).toBe(1);
  return [...platform.secrets][0]!;
}

describe("where the secrets are", () => {
  test("the key is in the secret storage only, and no typed secret is kept", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("a.md", "note");
    const { app, recoveryKey } = await createVault(platform, PASSPHRASE);
    await app.updateSettings({ delayMs: 20_000 });
    platform.vault.put("a.md", "note, changed");
    await settle(app, platform.timers);

    const [name, value] = secretOf(platform);
    const masterKey = unbase64(value);
    expect(masterKey).toHaveLength(32);
    expect(name).toMatch(/^atproto-mk-[0-9a-f]{32}$/);
    const places = await visible(account, platform);
    places["report"] = app.debugInfo();
    for (const [place, text] of Object.entries(places)) {
      for (const secret of [
        value,
        hex(masterKey),
        PASSPHRASE,
        recoveryKey,
        recoveryKey.replaceAll("-", ""),
      ]) {
        expect(text, place).not.toContain(secret);
      }
    }
    // The words of the note prove that the search looks at real contents.
    expect(platform.vault.text("a.md")).toBe("note, changed");
    expect(Object.keys(places).length).toBeGreaterThan(12);
    await app.stop();
  });

  test("a secret storage that refuses keeps the key in memory, and says it", async () => {
    const platform = new FakePlatform(new FakeAccount());
    Object.assign(platform, {
      saveSecret: () => {
        throw new Error("No keychain.");
      },
    });
    platform.vault.put("a.md", "note");
    const { app, recoveryKey } = await createVault(platform);
    expect(app.status().activity.kind).toBe("synced");
    expect(platform.notices.join()).toContain("cannot be stored");
    await app.stop();

    const again = await launch(platform);
    expect(again.status().activity.kind).toBe("locked");
    await again.unlock(recoveryKey);
    await settle(again, platform.timers);
    expect(again.status().activity.kind).toBe("synced");
    await again.stop();
  });
});

describe("lock and unlock", () => {
  test("a locked device shows nothing and synchronizes nothing", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("a.md", "note");
    const { app, recoveryKey } = await createVault(platform);
    const [version] = app.fileHistory("a.md");
    await app.lock(recoveryKey);
    const [server] = account.vaults.values();
    const requests = server!.requests.length;

    platform.vault.put("b.md", "written while locked");
    app.changed(false);
    app.flush();
    await app.wake();
    await app.syncNow();
    platform.timers.pass(3_600_000);
    expect(platform.timers.planned).toBe(0);
    expect(server!.requests).toHaveLength(requests);
    expect(app.status()).toEqual({
      activity: { kind: "locked" },
      deletions: 0,
      conflicts: 0,
      problems: 0,
      requests: 0,
      signInNeeded: false,
    });
    expect(app.vaultHistory(10)).toEqual([]);
    expect(app.deletedFiles()).toEqual([]);
    expect(app.conflicts()).toEqual([]);
    expect(app.problems()).toEqual([]);
    expect(app.heldDeletions()).toEqual([]);
    expect(app.version(version!.file, version!.commit)).toBeNull();
    expect(await app.keys()).toEqual([]);
    for (const action of [
      () => app.restore([version!]),
      () => app.changePassphrase(PASSPHRASE),
      () => app.changeRecoveryKey(recoveryKey),
      () => app.repairKeyring(),
      () => app.resync(),
    ]) {
      await expect(action()).rejects.toThrow(UserError);
    }

    await app.unlock(recoveryKey);
    await settle(app, platform.timers);
    expect(app.fileHistory("b.md")).toHaveLength(1);
    expect(secretOf(platform)[1]).not.toBe("");
    await app.stop();
  });

  test("a device can be locked without any proof", async () => {
    const platform = new FakePlatform(new FakeAccount());
    platform.vault.put("a.md", "note");
    const { app } = await createVault(platform);
    await app.lock(null);
    expect(app.status().activity.kind).toBe("locked");
    expect(secretOf(platform)[1]).toBe("");
    await app.stop();
    const again = await launch(platform);
    expect(again.status().activity.kind).toBe("locked");
    await again.stop();
  });

  test("a proof cannot be checked without network, so nothing is locked", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("a.md", "note");
    const { app, recoveryKey } = await createVault(platform);
    account.offline = true;
    await expect(app.lock(recoveryKey)).rejects.toThrow(UserError);
    expect(secretOf(platform)[1]).not.toBe("");
    expect(app.fileHistory("a.md")).toHaveLength(1);
    account.offline = false;
    await settle(app, platform.timers);
    expect(app.status().activity.kind).toBe("synced");
    await app.stop();
  });

  test("a wrong secret unlocks nothing and keeps nothing", async () => {
    const platform = new FakePlatform(new FakeAccount());
    platform.vault.put("a.md", "note");
    const { app, recoveryKey } = await createVault(platform);
    await app.lock(recoveryKey);
    await expect(app.unlock(app.generateRecoveryKey())).rejects.toThrow(
      "does not open the vault",
    );
    expect(app.status().activity.kind).toBe("locked");
    expect(secretOf(platform)[1]).toBe("");
    await app.stop();
  });

  test("a key that comes late to the secret storage is found without asking", async () => {
    const platform = new FakePlatform(new FakeAccount());
    platform.vault.put("a.md", "note");
    const { app } = await createVault(platform);
    await app.stop();
    const [name, value] = secretOf(platform);
    platform.secrets.delete(name);
    const again = await launch(platform);
    expect(again.status().activity.kind).toBe("locked");
    platform.secrets.set(name, value);
    await again.wake();
    await settle(again, platform.timers);
    expect(again.status().activity.kind).toBe("synced");
    await again.stop();
  });

  test("a stored key of another vault is not used", async () => {
    const platform = new FakePlatform(new FakeAccount());
    platform.vault.put("a.md", "note");
    const { app } = await createVault(platform);
    await app.stop();
    const [name] = secretOf(platform);
    platform.secrets.set(name, btoa("k".repeat(32)));
    const again = await launch(platform);
    expect(again.status().activity.kind).toBe("locked");
    await again.stop();
  });

  test("an unreadable stored key asks for the secret", async () => {
    const platform = new FakePlatform(new FakeAccount());
    platform.vault.put("a.md", "note");
    const { app } = await createVault(platform);
    await app.stop();
    const [name] = secretOf(platform);
    for (const damaged of ["c2hvcnQ=", "%%% not base64 %%%"]) {
      platform.secrets.set(name, damaged);
      const again = await launch(platform);
      expect(again.status().activity.kind, damaged).toBe("locked");
      await again.stop();
    }
  });
});
