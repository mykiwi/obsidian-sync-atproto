import { describe, expect, test } from "vitest";
import type { App } from "../../src/core/app/app.js";
import { UserError } from "../../src/core/app/model.js";
import {
  createVault,
  FakeAccount,
  FakePlatform,
  joinVault,
  settle,
  Timers,
} from "../helpers/fake-platform.js";

/**
 * A passphrase that is accepted for a new vault.
 */
const PASSPHRASE = "seven lamps under a wooden bridge";

/**
 * Get which of these secrets lock a device, and unlock it each time.
 *
 * @param app The plugin of the device.
 * @param secrets The secrets to try.
 * @returns The secrets that open the current key record.
 */
async function accepted(app: App, secrets: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const secret of secrets) {
    try {
      await app.lock(secret);
    } catch (error) {
      expect(error).toBeInstanceOf(UserError);
      continue;
    }
    found.push(secret);
    await app.unlock(secret);
  }
  return found;
}

describe("two devices change the secrets", () => {
  test("a passphrase and a recovery key changed at the same time both stay", async () => {
    const account = new FakeAccount();
    const timers = new Timers();
    const laptop = new FakePlatform(account, { timers });
    laptop.vault.put("a.md", "note");
    const { app, recoveryKey } = await createVault(laptop);
    const phone = new FakePlatform(account, { name: "Phone", timers });
    const other = await joinVault(phone, recoveryKey);
    const next = app.generateRecoveryKey();
    await Promise.all([
      app.changePassphrase(PASSPHRASE),
      other.app.changeRecoveryKey(next),
    ]);
    await settle(app, timers);
    expect(await accepted(app, [PASSPHRASE, next, recoveryKey])).toEqual([
      PASSPHRASE,
      next,
    ]);
    await app.stop();
    await other.app.stop();
  });
});
