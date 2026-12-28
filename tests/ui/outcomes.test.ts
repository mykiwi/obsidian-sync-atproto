// @vitest-environment happy-dom
import type { App, Plugin as RealPlugin } from "obsidian";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { OpenConflict, Problem } from "../../src/core/contracts.js";
import { closeWindows, openOnce } from "../../src/obsidian/ui/common.js";
import { ConflictsModal } from "../../src/obsidian/ui/conflicts.js";
import { DeletedFilesModal } from "../../src/obsidian/ui/deleted-files.js";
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
import { AtprotoSettingTab } from "../../src/obsidian/ui/settings.js";
import { openSetup } from "../../src/obsidian/ui/setup.js";
import {
  describeStatus,
  mainRow,
  openDeletions,
  openStatus,
} from "../../src/obsidian/ui/status.js";
import { VersionModal } from "../../src/obsidian/ui/version.js";
import { notices, Plugin } from "../mocks/obsidian.js";
import { FakeModel, RECOVERY_KEY, settle } from "./fake-model.js";
import {
  button,
  buttons,
  bytes,
  cleanUp,
  frontModal,
  startApp,
  version,
} from "./history-kit.js";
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
 * The label of the field that opens or proves a vault.
 */
const SECRET = "Passphrase or recovery key";

/**
 * What the user reads after an order that no cycle carried out.
 */
const LATER = "Saved. This will be done at the next sync.";

/**
 * A plugin that only holds the settings tab.
 */
class TestPlugin extends Plugin {}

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

/**
 * Create a conflict between `<name>.md` and its copy.
 *
 * @param name The identifier of the original.
 * @param answer What the user already chose.
 */
function conflict(
  name: string,
  answer: OpenConflict["answer"] = null,
): OpenConflict {
  return {
    copy: `copy-${name}`,
    copyPath: `${name} (conflict).md`,
    original: name,
    originalPath: `${name}.md`,
    commit: `c-${name}`,
    answer,
  };
}

/**
 * Create a problem of the file `Lost.md`.
 *
 * @param code What is wrong with it.
 */
function problem(code: Problem["code"]): Problem {
  return {
    subject: "f9",
    path: "Lost.md",
    code,
    detail: "",
    since: 0,
    lastTry: 0,
    tries: 1,
  };
}

/**
 * List the buttons that are in no hidden part of the front window.
 */
function visible(): string[] {
  return Array.from(front().querySelectorAll("button"))
    .filter((item) => !item.closest("[hidden]"))
    .map((item) => item.textContent);
}

/**
 * Type the group of the recovery key that the window asks for.
 *
 * @param key The key on the screen.
 */
function typeGroup(key = RECOVERY_KEY): void {
  const label = front().querySelector("label")!.textContent;
  const asked = Number(/group (\d)/u.exec(label)![1]);
  type("Type group", key.split("-")[asked - 1]!);
}

describe("an order that no cycle carried out", () => {
  beforeEach(() => {
    model.outcome = "later";
  });

  test("a restored version", async () => {
    const shown = version();
    model.versions = [shown];
    model.contents.set("c1:f1", bytes("text"));
    openOnce("version", new VersionModal(app, model, shown));
    await settle();
    await click("Restore this version");
    expect(model.callsOf("restore")).toEqual([[[shown]]]);
    expect(notices).toEqual([LATER]);
  });

  test("restored files", async () => {
    model.deleted = [version()];
    openOnce("deleted", new DeletedFilesModal(app, model));
    front()
      .querySelector<HTMLInputElement>(".atproto-deleted-file input")!
      .click();
    await click("Restore 1 file");
    expect(notices).toEqual([LATER]);
  });

  test("an answer about deletions", async () => {
    model.held = [{ file: "f1", base: "c1", path: "a.md", side: "local" }];
    openDeletions(app, model);
    await click("Restore these files");
    expect(notices).toEqual([LATER]);
  });

  test("a retry, and a file that goes on without its lost history", async () => {
    model.trouble = [problem("content-missing"), problem("history-incomplete")];
    openStatus(app, model, () => {});
    await click("Retry");
    await click("Continue from the newest version");
    expect(notices).toEqual([LATER, LATER]);
  });

  test("a file deleted from the vault", async () => {
    model.trouble = [problem("change-invalid")];
    openStatus(app, model, () => {});
    await click("Delete from the vault");
    await click("Delete from the vault");
    expect(model.callsOf("removeFile")).toEqual([["f9"]]);
    expect(notices).toEqual([LATER]);
  });

  test("the state counts what waits", () => {
    model.show({ requests: 1 });
    openStatus(app, model, () => {});
    expect(said()).toContain("1 request saved for the next sync");
    model.show({ requests: 2 });
    expect(said()).toContain("2 requests saved for the next sync");
    model.show({ requests: 0 });
    expect(said()).not.toContain("saved for the next sync");
  });

  test("an answer to a conflict stays on the screen, and can be changed", async () => {
    model.open = [conflict("A"), conflict("B")];
    openOnce("conflicts", new ConflictsModal(app, model));
    expect(said()).not.toContain("Your answer");
    await click("Take other version");
    expect(notices).toEqual([LATER]);
    const items = () =>
      Array.from(front().querySelectorAll<HTMLElement>(".atproto-conflict"));

    /**
     * List the buttons that are marked as the answer.
     */
    const marked = (el: HTMLElement) =>
      Array.from(el.querySelectorAll('[aria-pressed="true"]')).map(
        (item) => item.textContent,
      );
    expect(items()).toHaveLength(2);
    expect(items()[0]!.textContent).toContain(
      "Your answer: Take other version.",
    );
    expect(items().map(marked)).toEqual([["Take other version"], []]);
    await click("Keep current version");
    expect(model.callsOf("resolve")).toEqual([
      [["copy-A"], "take-other"],
      [["copy-A"], "keep-current"],
    ]);
    expect(items().map(marked)).toEqual([["Keep current version"], []]);
    expect(items()[0]!.textContent).not.toContain(
      "Your answer: Take other version.",
    );
  });

  test("an answer given before the window opened is shown too", () => {
    model.open = [conflict("A", "keep-both")];
    openOnce("conflicts", new ConflictsModal(app, model));
    expect(said()).toContain("Your answer: Keep both.");
  });
});

describe("work that cannot be cancelled anymore", () => {
  test("a new passphrase can be stopped until the server has it", async () => {
    const release = model.hold("changePassphrase");
    openChangePassphrase(app, model);
    type("New passphrase", "seven quiet boats");
    type("Type it again", "seven quiet boats");
    await click("Change passphrase");
    expect(button(front(), "Stop").disabled).toBe(false);
    expect(button(front(), "Cancel").disabled).toBe(false);
    model.work!.onFinal!();
    expect(button(front(), "Stop").disabled).toBe(true);
    expect(button(front(), "Cancel").disabled).toBe(true);
    expect(model.work!.signal!.aborted).toBe(false);
    release();
    await settle();
    expect(notices).toEqual(["The passphrase was changed."]);
  });

  test("a failure after that moment gives the buttons back", async () => {
    const release = model.hold("changePassphrase");
    model.fail("changePassphrase", new UserError("The server is offline."));
    openChangePassphrase(app, model);
    type("New passphrase", "seven quiet boats");
    type("Type it again", "seven quiet boats");
    await click("Change passphrase");
    model.work!.onFinal!();
    release();
    await settle();
    expect(shownError()).toBe("The server is offline.");
    expect(buttons(front())).toEqual([
      "Show",
      "Show",
      "Change passphrase",
      "Cancel",
    ]);
  });

  /**
   * The actions without a way back, with how to reach them.
   */
  const FINAL: [
    string,
    Parameters<FakeModel["hold"]>[0],
    () => Promise<void>,
  ][] = [
    [
      "a disconnection without a proof",
      "disconnect",
      async () => {
        openDisconnect(app, model);
        await settle();
        await click("I do not have it");
        await click("Disconnect anyway");
      },
    ],
    [
      "a lock without a proof",
      "lock",
      async () => {
        openLock(app, model);
        await click("I do not have it");
        await click("Lock anyway");
        await click("Lock anyway");
      },
    ],
    [
      "a repair",
      "repairKeyring",
      async () => {
        openRepair(app, model);
        await click("Repair");
      },
    ],
    [
      "a resync",
      "resync",
      async () => {
        openResync(app, model);
        await click("Resync from scratch");
      },
    ],
    [
      "a new recovery key",
      "changeRecoveryKey",
      async () => {
        openNewRecoveryKey(app, model);
        await click("Show the new key");
        await click("I saved it");
        typeGroup();
        await click("Use this key");
      },
    ],
    [
      "an answer about deletions",
      "decideDeletions",
      async () => {
        model.held = [{ file: "f1", base: "c1", path: "a.md", side: "local" }];
        openDeletions(app, model);
        await click("Delete 1 file");
      },
    ],
    [
      "a file deleted from the vault",
      "removeFile",
      async () => {
        model.trouble = [problem("change-invalid")];
        openStatus(app, model, () => {});
        await click("Delete from the vault");
        await click("Delete from the vault");
      },
    ],
  ];

  test.each(FINAL)("%s leaves no active button", async (_, method, start) => {
    const release = model.hold(method);
    await start();
    expect(model.callsOf(method)).toHaveLength(1);
    const active = Array.from(front().querySelectorAll("button")).filter(
      (item) => !item.disabled,
    );
    expect(active.map((item) => item.textContent)).toEqual([]);
    release();
    await settle();
  });
});

describe("a disconnection", () => {
  test("of a locked device does not say that everything is sent", async () => {
    model.become({ kind: "locked" });
    model.unsentFiles = null;
    openDisconnect(app, model);
    await settle();
    expect(said()).not.toContain("is on the server.");
    expect(said()).toContain("changes made since then cannot be checked");
    await click("Unlock");
    expect(title()).toBe("Unlock this device");
    expect(document.querySelectorAll(".modal")).toHaveLength(1);
  });

  test("says when the changes cannot be counted for another reason", async () => {
    model.unsentFiles = null;
    openDisconnect(app, model);
    await settle();
    expect(said()).not.toContain("is on the server.");
    expect(said()).toContain("cannot be checked now");
    model.unsentFiles = 2;
    await click("Sync now");
    expect(said()).toContain("2 files with changes");
  });

  test("tells that it waits for the running sync", async () => {
    model.become({ kind: "syncing", progress: null });
    const release = model.hold("disconnect");
    openDisconnect(app, model);
    await settle();
    await click("I do not have it");
    await click("Disconnect anyway");
    expect(front().querySelector(".atproto-work")!.textContent).toBe(
      "Disconnecting, once the current sync has stopped",
    );
    release();
    await settle();
  });
});

describe("a proof that cannot be checked", () => {
  const OFFLINE = new UserError("The server cannot be reached.", "unreachable");

  test.each([
    [openDisconnect, "Disconnect", "disconnect", []],
    [openLock, "Lock", "lock", [null]],
  ] as const)(
    "does not hold the device: %o",
    async (open, action, method, args) => {
      open(app, model);
      await settle();
      expect(visible()).not.toContain(`${action} without checking`);
      model.fail("lock", OFFLINE);
      type(SECRET, "seven quiet boats");
      await click(action);
      expect(shownError()).toBe("The server cannot be reached.");
      expect(visible()).toContain(`${action} without checking`);
      // Nothing says that the passphrase is lost.
      expect(visible()).not.toContain("Lock anyway");
      model.calls = [];
      await click(`${action} without checking`);
      expect(model.calls).toEqual([]);
      expect(said()).toContain("nobody can ever read the vault");
      await click(`${action} without checking`);
      expect(model.calls).toEqual([[method, ...args]]);
      expect(frontModal()).toBeNull();
    },
  );

  test("is not the same as a wrong one", async () => {
    openDisconnect(app, model);
    await settle();
    model.fail("lock", new UserError("Wrong passphrase.", "wrong-secret"));
    type(SECRET, "wrong");
    await click("Disconnect");
    expect(visible()).not.toContain("Disconnect without checking");
  });

  test("and one that was stopped offer nothing more", async () => {
    openLock(app, model);
    model.hold("lock");
    type(SECRET, "seven quiet boats");
    await click("Lock");
    await click("Stop");
    expect(shownError()).toBe("");
    expect(visible()).toEqual(["Show", "Lock", "Cancel", "I do not have it"]);
  });
});

describe("a sign-in that is needed", () => {
  test("can be done from the window that unlocks", async () => {
    model.show({ activity: { kind: "locked" }, signInNeeded: true });
    openUnlock(app, model);
    type(SECRET, "seven quiet boats");
    await click("Sign in");
    expect(title()).toBe("Sign in again");
    type("Link of the last page", "obsidian://atproto-oauth?code=1");
    await click("Finish sign-in");
    expect(title()).toBe("Unlock this device");
    expect(field(SECRET).value).toBe("seven quiet boats");
    expect(buttons(front())).toEqual(["Show", "Unlock", "Cancel"]);
  });

  test("is offered when the server refuses while it unlocks", async () => {
    model.become({ kind: "locked" });
    openUnlock(app, model);
    expect(buttons(front())).not.toContain("Sign in");
    model.fail(
      "unlock",
      new UserError("Sign in again to continue.", "sign-in"),
    );
    type(SECRET, "seven quiet boats");
    await click("Unlock");
    expect(buttons(front())).toContain("Sign in");
  });

  test("is on the status of a locked device", () => {
    model.show({ activity: { kind: "locked" }, signInNeeded: true });
    expect(describeStatus(model.status()).map((row) => row.action)).toEqual([
      "unlock",
      "sign-in",
    ]);
  });

  test("names the account of the vault, even when nobody is signed in", async () => {
    model.signedInAs = null;
    model.linkedTo = "bob.example.com";
    model.become({ kind: "signed-out" });
    openSignIn(app, model);
    await settle();
    expect(said()).toContain("Use the account of this vault: bob.example.com.");
  });

  test("keeps an identifier out of the sentence", async () => {
    model.signedInAs = null;
    model.linkedTo = "did:plc:abc";
    model.become({ kind: "signed-out" });
    openSignIn(app, model);
    await settle();
    expect(front().querySelector("details")!.textContent).toContain(
      "did:plc:abc",
    );
    front().querySelector("details")!.remove();
    expect(said()).toContain("Use the account of this vault.");
    expect(said()).not.toContain("did:");
  });
});

describe("the setup assistant", () => {
  beforeEach(() => {
    model.linkedVault = null;
  });

  test("goes back to the account when its session is over", async () => {
    model.fail(
      "setup.listVaults",
      new UserError("Sign in again to continue.", "sign-in"),
    );
    openSetup(app, model);
    await settle();
    expect(said()).toContain("Step 1 of 4: Account");
    expect(field("Account").value).toBe("alice.test");
    expect(shownError()).toBe("Sign in again to continue.");
    type("Link of the last page", "obsidian://atproto-oauth?code=1");
    await click("Finish sign-in");
    expect(said()).toContain("Step 2 of 4: Vault");
    expect(said()).toContain("This account has no vault yet.");
  });

  test("keeps the recovery key that the user already saved", async () => {
    const generate = vi
      .spyOn(model, "generateRecoveryKey")
      .mockReturnValueOnce(RECOVERY_KEY)
      .mockReturnValue(RECOVERY_KEY.replaceAll("0", "Z"));
    openSetup(app, model);
    await settle();
    await click("Create a new vault");
    await click("Continue");
    await click("Create a recovery key");
    await click("I saved it");
    typeGroup();
    await click("Continue");
    expect(said()).toContain("Step 3 of 4: Device");
    await click("Back");
    expect(front().querySelector("code")!.textContent).toBe(RECOVERY_KEY);
    await click("Back");
    await click("Create a recovery key");
    expect(front().querySelector("code")!.textContent).toBe(RECOVERY_KEY);
    await click("I saved it");
    typeGroup();
    await click("Continue");
    expect(generate).toHaveBeenCalledTimes(1);
    const [first, last] = model.callsOf("setup.chooseNew");
    expect(last).toEqual(first);
  });
});

describe("the state", () => {
  /**
   * Get the only line of a state where nothing waits.
   */
  const line = () => describeStatus(model.status())[0]!;

  test("a start is not a lock", () => {
    model.become({ kind: "starting" });
    expect(line()).toEqual({ text: "Starting", icon: "refresh-cw" });
    expect(mainRow(model.status()).text).toBe("Starting");
  });

  test("changes that wait are not synced", () => {
    model.become({ kind: "synced", at: 0, pending: true });
    expect(line().text).toBe("Changes to send");
    model.become({ kind: "synced", at: 0, pending: false });
    expect(line().text).toMatch(/^Synced at/u);
    model.become({ kind: "synced", at: null, pending: true });
    expect(line().text).toBe("Not synced yet");
  });
});

describe("a file that cannot be used anymore", () => {
  test("is deleted only after a confirmation that names it", async () => {
    model.trouble = [problem("content-missing")];
    openStatus(app, model, () => {});
    await click("Delete from the vault");
    expect(title()).toBe("Delete from the vault");
    expect(said()).toContain("Lost.md");
    expect(said()).toContain("Every device loses this file.");
    // Another device may have the last copy of what the server lost.
    expect(said()).toContain("make a copy of it there first");
    await click("Cancel");
    expect(model.calls).toEqual([]);
    await click("Delete from the vault");
    await click("Delete from the vault");
    expect(model.callsOf("removeFile")).toEqual([["f9"]]);
    expect(notices).toEqual(["Deleted from the vault: Lost.md"]);
    expect(title()).toBe("Sync status");
    expect(said()).not.toContain("Lost.md");
  });
});

describe("what the vault does not have yet", () => {
  test.each([
    [
      "recovery-key",
      "Add a passphrase",
      "Create a new recovery key",
      "like your recovery key",
    ],
    [
      "passphrase",
      "Add a recovery key",
      "Change passphrase",
      "like your passphrase",
    ],
  ] as const)(
    "with only a %s, it is added and replaces nothing",
    async (kind, add, change, reason) => {
      model.secrets = [{ kind, label: "", createdAt: 0 }];
      const { app: own, fake } = await startApp();
      const tab = new AtprotoSettingTab(
        own,
        new TestPlugin(fake) as unknown as RealPlugin,
        model,
      );
      document.body.append(tab.containerEl);
      tab.update();
      await settle();
      const labels = buttons(tab.containerEl);
      expect(labels).toContain(add);
      expect(labels).toContain(change);
      button(tab.containerEl, add).click();
      expect(title()).toBe(add);
      expect(said()).toContain(reason);
      expect(said()).not.toContain("replaces");
      tab.getSettingDefinitions = () => [];
      tab.update();
    },
  );
});
