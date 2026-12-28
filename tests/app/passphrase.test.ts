import { describe, expect, test } from "vitest";
import { UserError } from "../../src/core/app/model.js";
import {
  createVault,
  FakeAccount,
  FakePlatform,
  joinVault,
  Timers,
} from "../helpers/fake-platform.js";

/**
 * A passphrase that is accepted for a new vault.
 */
const PASSPHRASE = "seven lamps under a wooden bridge";

/**
 * Another accepted passphrase.
 */
const OTHER_PASSPHRASE = "nine kettles behind the old station";

describe("change of secrets", () => {
  test("the last passphrase opens the vault, the previous one does not", async () => {
    const account = new FakeAccount();
    const timers = new Timers();
    const platform = new FakePlatform(account, { timers });
    platform.vault.put("a.md", "note");
    const { app, recoveryKey } = await createVault(platform);
    expect(await app.keys()).toHaveLength(1);
    await app.changePassphrase(PASSPHRASE);
    expect((await app.keys()).map(({ kind }) => kind).sort()).toEqual([
      "passphrase",
      "recovery-key",
    ]);
    const steps: number[] = [];
    await app.changePassphrase(OTHER_PASSPHRASE, {
      onProgress: (fraction) => steps.push(fraction),
    });
    expect(steps[steps.length - 1]).toBe(1);
    expect(await app.keys()).toHaveLength(2);

    const phone = new FakePlatform(account, { name: "Phone", timers });
    await expect(joinVault(phone, PASSPHRASE)).rejects.toThrow(UserError);
    const other = await joinVault(phone, OTHER_PASSPHRASE);
    expect(phone.vault.text("a.md")).toBe("note");
    // The recovery key was not touched by the changes.
    await other.app.lock(recoveryKey);
    expect(other.app.status().activity.kind).toBe("locked");
    await app.stop();
    await other.app.stop();
  });

  test("a weak passphrase is refused, and changes nothing", async () => {
    const account = new FakeAccount();
    const platform = new FakePlatform(account);
    platform.vault.put("a.md", "note");
    const { app } = await createVault(platform);
    const [server] = account.vaults.values();
    const { writes } = server!;
    for (const [passphrase, problem] of [
      ["short", "too-short"],
      ["aaaaaaaaaaaaaaaa", "too-simple"],
      ["my someone.test phrase", "personal"],
      ["these are my notes 7", "personal"],
    ] as const) {
      expect(app.checkPassphrase(passphrase, "Notes")).toBe(problem);
      await expect(app.changePassphrase(passphrase)).rejects.toThrow(UserError);
    }
    expect(app.checkPassphrase(PASSPHRASE, "Notes")).toBeNull();
    expect(server!.writes).toBe(writes);
    expect(await app.keys()).toHaveLength(1);
    await app.stop();
  });
});
