// @vitest-environment happy-dom
import type { App } from "obsidian";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { closeWindows } from "../../src/obsidian/ui/common.js";
import {
  openChangePassphrase,
  openDisconnect,
  openLock,
  openNewRecoveryKey,
  openRepair,
  openResync,
  openSignIn,
  openUnlock,
} from "../../src/obsidian/ui/keys.js";
import { UserError } from "../../src/core/app/model.js";
import { notices } from "../mocks/obsidian.js";
import { FakeModel, RECOVERY_KEY, settle } from "./fake-model.js";
import { buttons, cleanUp, frontModal, startApp } from "./history-kit.js";
import {
  click,
  field,
  front,
  said,
  shownError,
  title,
  type,
} from "./screen-kit.js";

/**
 * The label of the field that takes any secret.
 */
const SECRET = "Passphrase or recovery key";

/**
 * The app under the windows.
 */
let app: App;

/**
 * The model that each test prepares.
 */
let model: FakeModel;

beforeEach(async () => {
  notices.length = 0;
  ({ app } = await startApp());
  model = new FakeModel();
  vi.spyOn(window, "open").mockReturnValue(null);
});

afterEach(() => {
  closeWindows(model);
  cleanUp();
  vi.restoreAllMocks();
  expect(model.listeners.size).toBe(0);
});

describe("unlock", () => {
  beforeEach(() => {
    model.become({ kind: "locked" });
    openUnlock(app, model);
  });

  test("asks for a secret in a hidden field", async () => {
    expect(title()).toBe("Unlock this device");
    expect(field(SECRET).type).toBe("password");
    expect(buttons(front())).toEqual(["Show", "Unlock", "Cancel"]);
    await click("Unlock");
    expect(shownError()).toBe("Type your passphrase or recovery key.");
    expect(model.calls).toEqual([]);
  });

  test("shows the progress, then closes", async () => {
    const release = model.hold("unlock");
    type(SECRET, "seven quiet boats");
    await click("Unlock");
    model.work!.onProgress!(0.25);
    expect(front().querySelector("progress")!.value).toBe(0.25);
    release();
    await settle();
    expect(model.callsOf("unlock")).toEqual([["seven quiet boats"]]);
    expect(frontModal()).toBeNull();
    expect(notices).toEqual(["This device is unlocked."]);
  });

  test("stays open after a wrong secret", async () => {
    model.fail("unlock", new UserError("Wrong passphrase."));
    type(SECRET, "wrong");
    await click("Unlock");
    expect(shownError()).toBe("Wrong passphrase.");
    expect(field(SECRET).value).toBe("wrong");
    expect(buttons(front())).toEqual(["Show", "Unlock", "Cancel"]);
  });

  test("a cancel stops the work", async () => {
    model.hold("unlock");
    type(SECRET, "seven quiet boats");
    await click("Unlock");
    await click("Cancel");
    expect(model.work!.signal!.aborted).toBe(true);
    expect(frontModal()).toBeNull();
    expect(notices).toEqual([]);
  });

  test("closes by itself when the key comes back", () => {
    model.become({ kind: "synced", at: null, pending: false });
    expect(frontModal()).toBeNull();
  });
});

describe("change passphrase", () => {
  beforeEach(() => openChangePassphrase(app, model));

  test("warns about the server and about a leak", () => {
    expect(said()).toContain(
      "The server can try passphrases without any limit.",
    );
    expect(said()).toContain("If someone knows the old one");
  });

  test("explains each refusal, and records nothing meanwhile", async () => {
    for (const [problem, text] of [
      ["too-short", "Use at least 12 characters."],
      ["too-simple", "Use at least 6 different characters."],
      ["sequence", "Do not use a row of keys or a series of digits."],
      ["repeated", "Do not repeat the same block."],
      ["common", "This is a common password. Use several unrelated words."],
      ["personal", "Do not use the name of your account or of the vault."],
    ] as const) {
      model.refusal = problem;
      await click("Change passphrase");
      expect(shownError()).toBe(text);
    }
    model.refusal = null;
    type("New passphrase", "seven quiet boats");
    await click("Change passphrase");
    expect(shownError()).toBe("The two passphrases are different.");
    expect(model.calls).toEqual([]);
  });

  test("records the passphrase, and says so", async () => {
    type("New passphrase", "seven quiet boats");
    type("Type it again", "seven quiet boats");
    await click("Change passphrase");
    expect(model.callsOf("changePassphrase")).toEqual([["seven quiet boats"]]);
    expect(notices).toEqual(["The passphrase was changed."]);
    expect(frontModal()).toBeNull();
  });
});

describe("new recovery key", () => {
  /**
   * Show the key, then type the group that the window asks for.
   */
  const prove = async () => {
    await click("Show the new key");
    expect(front().querySelector("code")!.textContent).toBe(RECOVERY_KEY);
    await click("I saved it");
    const label = front().querySelector("label")!.textContent;
    const asked = Number(/group (\d)/u.exec(label)![1]);
    type("Type group", ` ${RECOVERY_KEY.split("-")[asked - 1]!} `);
  };

  beforeEach(() => openNewRecoveryKey(app, model));

  test("records the key once a group was typed again", async () => {
    expect(said()).toContain("If someone knows the old one");
    await prove();
    expect(model.calls).toEqual([]);
    await click("Use this key");
    expect(model.callsOf("changeRecoveryKey")).toEqual([[RECOVERY_KEY]]);
    expect(notices).toEqual(["The recovery key was changed."]);
    expect(frontModal()).toBeNull();
  });

  test("a wrong group records nothing", async () => {
    await prove();
    type("Type group", "ZZZZ");
    await click("Use this key");
    expect(shownError()).toMatch(/^This is not group/u);
    expect(model.calls).toEqual([]);
  });

  test("a failure keeps the window open for another try", async () => {
    await prove();
    model.fail("changeRecoveryKey", new UserError("The server is offline."));
    await click("Use this key");
    expect(shownError()).toBe("The server is offline.");
    await click("Use this key");
    expect(model.callsOf("changeRecoveryKey")).toHaveLength(2);
    expect(frontModal()).toBeNull();
  });

  test("the key can be copied", async () => {
    const write = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue();
    await click("Show the new key");
    await click("Copy");
    expect(write).toHaveBeenCalledWith(RECOVERY_KEY);
    expect(notices).toEqual(["Recovery key copied."]);
    write.mockRejectedValue(new Error("denied"));
    await click("Copy");
    expect(notices[1]).toBe(
      "Could not copy. Select the text and copy it yourself.",
    );
  });
});

describe("lock", () => {
  beforeEach(() => openLock(app, model));

  /**
   * List the buttons that are not in a hidden part.
   */
  const visible = () =>
    Array.from(front().querySelectorAll("button"))
      .filter((item) => !item.closest("[hidden]"))
      .map((item) => item.textContent);

  test("checks the secret, then locks", async () => {
    expect(visible()).toEqual(["Show", "Lock", "Cancel", "I do not have it"]);
    type(SECRET, "seven quiet boats");
    await click("Lock");
    expect(model.callsOf("lock")).toEqual([["seven quiet boats"]]);
    expect(notices).toEqual(["This device is locked."]);
    expect(frontModal()).toBeNull();
  });

  test("a wrong secret leads to the ways to set a new one", async () => {
    model.fail("lock", new UserError("Wrong passphrase.", "wrong-secret"));
    type(SECRET, "wrong");
    await click("Lock");
    expect(shownError()).toBe("Wrong passphrase.");
    expect(visible()).toContain("Lock anyway");
    await click("Change passphrase");
    expect(title()).toBe("Change passphrase");
    expect(document.querySelectorAll(".modal")).toHaveLength(1);
  });

  test("a lost secret leads to a new recovery key", async () => {
    await click("I do not have it");
    await click("Create a new recovery key");
    expect(title()).toBe("Create a new recovery key");
    expect(model.calls).toEqual([]);
  });

  test("locks without a proof only after a warning", async () => {
    await click("I do not have it");
    await click("Lock anyway");
    expect(model.calls).toEqual([]);
    expect(said()).toContain("nobody can ever read the vault on the server");
    await click("Back");
    expect(visible()).toContain("Lock");
    await click("I do not have it");
    await click("Lock anyway");
    await click("Lock anyway");
    expect(model.callsOf("lock")).toEqual([[null]]);
    expect(frontModal()).toBeNull();
  });
});

describe("disconnect", () => {
  test("checks the secret, then removes everything", async () => {
    openDisconnect(app, model);
    await settle();
    expect(said()).toContain("Every change of this device is on the server.");
    type(SECRET, "seven quiet boats");
    await click("Disconnect");
    expect(model.calls).toEqual([
      ["unsent"],
      ["lock", "seven quiet boats"],
      ["disconnect"],
    ]);
    expect(notices).toEqual([
      "This device is disconnected. Your notes are still here.",
    ]);
    expect(frontModal()).toBeNull();
  });

  test("counts the unsent files, and can send them first", async () => {
    model.unsentFiles = 3;
    openDisconnect(app, model);
    expect(said()).toContain("Looking for changes that were not sent");
    await settle();
    expect(said()).toContain(
      "3 files with changes that are not on the server.",
    );
    model.unsentFiles = 0;
    await click("Sync now");
    expect(model.callsOf("syncNow")).toHaveLength(1);
    expect(said()).toContain("Every change of this device is on the server.");
  });

  test("a count that fails does not hide the rest", async () => {
    model.fail("unsent", new UserError("The database is closed."));
    openDisconnect(app, model);
    await settle();
    expect(said()).toContain(
      "Could not look for changes that were not sent. The database is closed.",
    );
    expect(buttons(front())).toContain("Disconnect");
  });

  test("a wrong secret removes nothing", async () => {
    openDisconnect(app, model);
    model.fail("lock", new UserError("Wrong passphrase.", "wrong-secret"));
    type(SECRET, "wrong");
    await click("Disconnect");
    expect(shownError()).toBe("Wrong passphrase.");
    expect(model.callsOf("disconnect")).toEqual([]);
  });

  test("disconnects without a proof only after a warning", async () => {
    openDisconnect(app, model);
    await settle();
    await click("I do not have it");
    expect(said()).toContain("nobody can ever read the vault on the server");
    await click("Disconnect anyway");
    expect(model.callsOf("lock")).toEqual([]);
    expect(model.callsOf("disconnect")).toHaveLength(1);
  });

  test("asks for no secret when no check is possible", async () => {
    for (const activity of [
      { kind: "locked" },
      { kind: "stopped", reason: "vault-missing" },
      { kind: "stopped", reason: "other-key" },
    ] as const) {
      model.become(activity);
      openDisconnect(app, model);
      await settle();
      expect(buttons(front())).toEqual(["Disconnect", "Cancel"]);
      await click("Cancel");
    }
    expect(model.callsOf("disconnect")).toEqual([]);
  });

  test("can go on when only the key was removed", async () => {
    openDisconnect(app, model);
    await settle();
    model.fail("disconnect", new UserError("The database is busy."));
    type(SECRET, "seven quiet boats");
    await click("Disconnect");
    expect(said()).toContain("The key was removed from this device");
    await click("Disconnect");
    expect(model.callsOf("lock")).toHaveLength(1);
    expect(model.callsOf("disconnect")).toHaveLength(2);
    expect(frontModal()).toBeNull();
  });
});

describe("sign in again", () => {
  beforeEach(() => {
    model.signedInAs = null;
    model.become({ kind: "signed-out" });
  });

  test("prepares the link at once, without asking for the account", async () => {
    openSignIn(app, model);
    await settle();
    expect(model.callsOf("signIn")).toEqual([[""]]);
    expect(front().querySelector("a")!.textContent).toBe(
      "Open the sign-in page",
    );
    expect(buttons(front())).toEqual([
      "Get a new link",
      "Finish sign-in",
      "Cancel",
    ]);
  });

  test("closes after a pasted link", async () => {
    openSignIn(app, model);
    await settle();
    model.fail("finishSignIn", new UserError("This is another account."));
    type("Link of the last page", "obsidian://atproto-oauth?code=1");
    await click("Finish sign-in");
    expect(shownError()).toBe("This is another account.");
    await click("Finish sign-in");
    expect(notices).toEqual(["You are signed in."]);
    expect(frontModal()).toBeNull();
  });

  test("closes when the browser finished the sign-in", async () => {
    openSignIn(app, model);
    await settle();
    model.signedInAs = "alice.test";
    model.become({ kind: "syncing", progress: null });
    // What received the link already said it.
    expect(notices).toEqual([]);
    expect(frontModal()).toBeNull();
  });

  test("does not claim that the server asks for it while the session works", async () => {
    model.signedInAs = "alice.test";
    model.become({ kind: "syncing", progress: null });
    openSignIn(app, model);
    await settle();
    expect(said()).not.toContain("Your server asks you");
    expect(said()).toContain("Use the account of this vault: alice.test.");
    type("Link of the last page", "obsidian://atproto-oauth?code=1");
    await click("Finish sign-in");
    expect(notices).toEqual(["You are signed in."]);
    expect(frontModal()).toBeNull();
  });

  test("can get another link when the first attempt failed", async () => {
    model.fail("signIn", new UserError("The server is offline."));
    openSignIn(app, model);
    await settle();
    expect(shownError()).toBe("The server is offline.");
    await click("Get a new link");
    expect(front().querySelector("a")).not.toBeNull();
  });
});

describe("repair and resync", () => {
  test("a repair explains itself, then runs", async () => {
    openRepair(app, model);
    expect(title()).toBe("Repair the vault");
    model.fail("repairKeyring", new UserError("The server is offline."));
    await click("Repair");
    expect(shownError()).toBe("The server is offline.");
    await click("Repair");
    expect(model.callsOf("repairKeyring")).toHaveLength(2);
    expect(notices).toEqual(["The vault was repaired."]);
    expect(frontModal()).toBeNull();
  });

  test("a resync does nothing before its confirmation", async () => {
    openResync(app, model);
    expect(said()).toContain("No note is lost.");
    await click("Cancel");
    expect(model.calls).toEqual([]);
    openResync(app, model);
    await click("Resync from scratch");
    expect(model.callsOf("resync")).toHaveLength(1);
    expect(frontModal()).toBeNull();
  });
});
