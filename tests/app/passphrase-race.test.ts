import { describe, expect, test } from "vitest";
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
 * Another accepted passphrase.
 */
const OTHER_PASSPHRASE = "nine kettles behind the old station";

describe("two devices change the secrets", () => {
  test("two passphrases at the same time leave one, known by both devices", async () => {
    const account = new FakeAccount();
    const timers = new Timers();
    const laptop = new FakePlatform(account, { timers });
    laptop.vault.put("a.md", "note");
    const { app, recoveryKey } = await createVault(laptop);
    const phone = new FakePlatform(account, { name: "Phone", timers });
    const other = await joinVault(phone, recoveryKey);

    const results = await Promise.allSettled([
      app.changePassphrase(PASSPHRASE),
      other.app.changePassphrase(OTHER_PASSPHRASE),
    ]);
    expect(results.some(({ status }) => status === "fulfilled")).toBe(true);
    await settle(app, timers);
    await settle(other.app, timers);
    for (const device of [app, other.app]) {
      expect(device.status().activity.kind).toBe("synced");
      expect((await device.keys()).map(({ kind }) => kind).sort()).toEqual([
        "passphrase",
        "recovery-key",
      ]);
    }
    // Whoever was told that the change worked can open the vault with it,
    // unless the other device replaced it afterwards.
    const [mine, theirs] = results;
    const isMine = await app.lock(PASSPHRASE).then(
      () => true,
      () => false,
    );
    if (isMine) {
      expect(mine.status).toBe("fulfilled");
      await expect(app.unlock(OTHER_PASSPHRASE)).rejects.toThrow(UserError);
    } else {
      expect(theirs.status).toBe("fulfilled");
      await app.lock(OTHER_PASSPHRASE);
    }
    await app.stop();
    await other.app.stop();
  });
});
