// @vitest-environment happy-dom
import type { App } from "obsidian";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
  type MockInstance,
} from "vitest";
import { closeWindows } from "../../src/obsidian/ui/common.js";
import { UserError } from "../../src/core/app/model.js";
import { describeDuration, openSetup } from "../../src/obsidian/ui/setup.js";
import { notices, pretendSystem } from "../mocks/obsidian.js";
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
 * Type the group of the recovery key that the window asks for.
 */
function typeGroup(): void {
  const label = front().querySelector("label")!.textContent;
  const asked = Number(/group (\d)/u.exec(label)![1]);
  type("Type group", RECOVERY_KEY.split("-")[asked - 1]!);
}

describe("setup assistant", () => {
  let app: App;
  let model: FakeModel;
  let opened: MockInstance;

  /**
   * Open the assistant, and wait for its first page.
   */
  const open = async () => {
    openSetup(app, model);
    await settle();
  };

  beforeEach(async () => {
    notices.length = 0;
    ({ app } = await startApp());
    model = new FakeModel();
    model.linkedVault = null;
    model.current = {
      ...model.current,
      activity: { kind: "not-set-up" },
    };
    opened = vi.spyOn(window, "open").mockReturnValue(null);
  });

  afterEach(() => {
    closeWindows(model);
    cleanUp();
    pretendSystem("linux");
    vi.restoreAllMocks();
    expect(model.listeners.size).toBe(0);
  });

  describe("account", () => {
    beforeEach(() => {
      model.signedInAs = null;
    });

    test("starts with the account, and the field for the link is there at once", async () => {
      await open();
      expect(title()).toBe("Set up sync");
      expect(said()).toContain("Step 1 of 4: Account");
      expect(field("Link of the last page").disabled).toBe(false);
      expect(buttons(front())).toEqual([
        "Continue",
        "Finish sign-in",
        "Cancel",
      ]);
    });

    test("asks for an account before it looks for a server", async () => {
      await open();
      await click("Continue");
      expect(shownError()).toBe(
        "Type your handle or the address of your server.",
      );
      expect(model.calls).toEqual([]);
    });

    test("gives a link to open, and opens it by itself on a computer", async () => {
      await open();
      type("Account", " alice.test ");
      await click("Continue");
      expect(model.callsOf("signIn")).toEqual([["alice.test"]]);
      const link = front().querySelector("a")!;
      expect(link.textContent).toBe("Open the sign-in page");
      expect(link.href).toContain("https://pds.test/oauth/authorize");
      expect(opened).toHaveBeenCalledTimes(1);
    });

    test("waits for a touch on a phone", async () => {
      pretendSystem("ios");
      await open();
      type("Account", "alice.test");
      await click("Continue");
      expect(front().querySelector("a")).not.toBeNull();
      expect(opened).not.toHaveBeenCalled();
    });

    test("shows why a sign-in cannot start, and allows another try", async () => {
      model.fail("signIn", new UserError("This handle does not exist."));
      await open();
      type("Account", "nobody.test");
      await click("Continue");
      expect(shownError()).toBe("This handle does not exist.");
      expect(front().querySelector("a")).toBeNull();
      await click("Continue");
      expect(shownError()).toBe("");
      expect(front().querySelector("a")).not.toBeNull();
    });

    test("goes on to the vaults after a pasted link", async () => {
      await open();
      await click("Finish sign-in");
      expect(shownError()).toBe("Paste the link of the last page first.");
      type("Link of the last page", "obsidian://atproto-oauth?code=1");
      await click("Finish sign-in");
      expect(model.callsOf("finishSignIn")).toEqual([
        ["obsidian://atproto-oauth?code=1"],
      ]);
      expect(said()).toContain("Step 2 of 4: Vault");
      expect(model.callsOf("setup.listVaults")).toHaveLength(1);
    });

    test("goes on by itself when the browser finished the sign-in", async () => {
      await open();
      model.signedInAs = "alice.test";
      model.emit();
      await settle();
      expect(said()).toContain("Step 2 of 4: Vault");
      openSetup(app, model);
      expect(document.querySelectorAll(".modal")).toHaveLength(1);
    });
  });

  describe("vault", () => {
    test("opens at the vaults when somebody is signed in", async () => {
      const release = model.hold("setup.listVaults");
      await open();
      expect(said()).toContain("Step 2 of 4: Vault");
      expect(said()).toContain("Looking for your vaults");
      release();
      await settle();
      expect(said()).toContain("This account has no vault yet.");
      expect(buttons(front())).toEqual([
        "Create a new vault",
        "Cancel",
        "Use another account",
      ]);
    });

    test("offers to try again when the list cannot be read", async () => {
      model.fail("setup.listVaults", new UserError("The server is offline."));
      await open();
      expect(shownError()).toBe("The server is offline.");
      await click("Try again");
      expect(shownError()).toBe("");
      expect(said()).toContain("This account has no vault yet.");
    });

    test("describes each vault, and never proposes a damaged one", async () => {
      model.vaults = [
        {
          uri: "at://1",
          createdAt: Date.UTC(2026, 5, 15, 12),
          state: "ready",
        },
        { uri: "at://2", createdAt: null, state: "unfinished" },
        {
          uri: "at://3",
          createdAt: Date.UTC(2026, 3, 15, 12),
          state: "damaged",
        },
      ];
      await open();
      const rows = Array.from(front().querySelectorAll("li"));
      expect(rows.map((row) => buttons(row))).toEqual([
        ["Open"],
        ["Finish"],
        [],
      ]);
      expect(rows[0]!.textContent).toMatch(/Vault created on .*2026/u);
      expect(rows[1]!.textContent).toContain("Unfinished vault");
      expect(rows[2]!.textContent).toContain("Damaged vault");
    });

    test("another account goes back to the first step", async () => {
      await open();
      await click("Use another account");
      expect(model.callsOf("signOut")).toHaveLength(1);
      expect(said()).toContain("Step 1 of 4: Account");
    });

    test("hides the secret, and never lets a keyboard change it", async () => {
      model.vaults = [{ uri: "at://1", createdAt: null, state: "ready" }];
      await open();
      await click("Open");
      const secret = field("Passphrase or recovery key");
      expect(secret.type).toBe("password");
      for (const [name, value] of [
        ["autocorrect", "off"],
        ["autocapitalize", "none"],
        ["spellcheck", "false"],
        ["autocomplete", "off"],
      ] as const) {
        expect(secret.getAttribute(name)).toBe(value);
      }
      await click("Show");
      expect(secret.type).toBe("text");
      await click("Hide");
      expect(secret.type).toBe("password");
    });

    test("tries the secret with a progress and a stop", async () => {
      model.vaults = [{ uri: "at://1", createdAt: null, state: "ready" }];
      await open();
      await click("Open");
      await click("Open");
      expect(shownError()).toBe("Type your passphrase or recovery key.");
      type("Passphrase or recovery key", "a wrong one");
      const release = model.hold("setup.chooseVault");
      await click("Open");
      model.work!.onProgress!(0.5);
      expect(front().querySelector("progress")!.value).toBe(0.5);
      await click("Stop");
      expect(shownError()).toBe("");
      expect(field("Passphrase or recovery key").value).toBe("a wrong one");
      release();
      model.fail("setup.chooseVault", new UserError("Wrong passphrase."));
      await click("Open");
      expect(shownError()).toBe("Wrong passphrase.");
      type("Passphrase or recovery key", "the good one");
      await click("Open");
      expect(model.callsOf("setup.chooseVault").pop()).toEqual([
        "at://1",
        "the good one",
      ]);
      expect(said()).toContain("Step 3 of 4: Device");
      expect(said()).toContain("Vault: Notes");
    });
  });

  describe("new vault", () => {
    /**
     * Go to the choice of the secret of a new vault.
     */
    const name = async () => {
      await open();
      await click("Create a new vault");
      type("Name of the vault", "Diary");
      await click("Continue");
    };

    test("starts from the name of the local vault, and refuses an empty one", async () => {
      await open();
      await click("Create a new vault");
      expect(field("Name of the vault").value).toBe(app.vault.getName());
      type("Name of the vault", " ");
      await click("Continue");
      expect(shownError()).toBe("Type a name.");
    });

    test("proposes the generated key first", async () => {
      await name();
      expect(buttons(front())).toEqual([
        "Create a recovery key",
        "Choose a passphrase",
        "Back",
        "Cancel",
      ]);
      expect(front().querySelector(".mod-cta")!.textContent).toBe(
        "Create a recovery key",
      );
    });

    test("records the key only after one group was typed again", async () => {
      await name();
      await click("Create a recovery key");
      expect(front().querySelector("code")!.textContent).toBe(RECOVERY_KEY);
      await click("I saved it");
      expect(said()).not.toContain(RECOVERY_KEY);
      type("Type group", "ZZZZ");
      await click("Continue");
      expect(shownError()).toMatch(/^This is not group \d\./u);
      expect(model.callsOf("setup.chooseNew")).toEqual([]);
      await click("Show the key again");
      expect(said()).toContain(RECOVERY_KEY);
      await click("I saved it");
      typeGroup();
      await click("Continue");
      expect(model.callsOf("setup.chooseNew")).toEqual([
        ["Diary", { recoveryKey: RECOVERY_KEY }],
      ]);
      expect(said()).toContain("Step 3 of 4: Device");
    });

    test("a passphrase is typed twice, with its warning, and comes with a key", async () => {
      await name();
      await click("Choose a passphrase");
      expect(said()).toContain(
        "The server can try passphrases without any limit.",
      );
      model.refusal = "too-short";
      type("New passphrase", "short");
      await click("Continue");
      expect(shownError()).toBe("Use at least 12 characters.");
      model.refusal = null;
      type("New passphrase", "seven quiet boats");
      type("Type it again", "seven quiet boat");
      await click("Continue");
      expect(shownError()).toBe("The two passphrases are different.");
      type("Type it again", "seven quiet boats");
      expect(field("Also create a recovery key").checked).toBe(true);
      await click("Continue");
      await click("I saved it");
      typeGroup();
      await click("Continue");
      expect(model.callsOf("setup.chooseNew")).toEqual([
        [
          "Diary",
          { recoveryKey: RECOVERY_KEY, passphrase: "seven quiet boats" },
        ],
      ]);
    });

    test("a passphrase alone is an explicit choice", async () => {
      await name();
      await click("Choose a passphrase");
      type("New passphrase", "seven quiet boats");
      type("Type it again", "seven quiet boats");
      field("Also create a recovery key").checked = false;
      await click("Continue");
      expect(model.callsOf("setup.chooseNew")).toEqual([
        ["Diary", { passphrase: "seven quiet boats" }],
      ]);
      expect(said()).toContain("Step 3 of 4: Device");
    });

    test("finishes an unfinished vault instead of another one", async () => {
      model.vaults = [{ uri: "at://2", createdAt: null, state: "unfinished" }];
      await open();
      await click("Finish");
      await click("Continue");
      await click("Create a recovery key");
      await click("I saved it");
      typeGroup();
      await click("Continue");
      expect(model.callsOf("setup.chooseNew")).toEqual([
        [app.vault.getName(), { recoveryKey: RECOVERY_KEY }, "at://2"],
      ]);
    });

    test("each page goes back to the previous one", async () => {
      await name();
      await click("Choose a passphrase");
      await click("Back");
      expect(buttons(front())[0]).toBe("Create a recovery key");
      await click("Back");
      expect(field("Name of the vault").value).toBe("Diary");
      await click("Back");
      expect(said()).toContain("This account has no vault yet.");
    });
  });

  describe("preview and start", () => {
    /**
     * Go to the name of the device, with an existing vault.
     */
    const choose = async () => {
      model.vaults = [{ uri: "at://1", createdAt: null, state: "ready" }];
      await open();
      await click("Open");
      type("Passphrase or recovery key", "the good one");
      await click("Open");
    };

    test("proposes the current name of the device, and refuses an empty one", async () => {
      await choose();
      expect(field("Name of this device").value).toBe("Laptop");
      type("Name of this device", "");
      await click("Continue");
      expect(shownError()).toBe("Type a name.");
    });

    test("shows the phase while it compares, then every count", async () => {
      model.expected = {
        send: 1200,
        sendBytes: 5e9,
        receive: 3,
        receiveBytes: 2048,
        same: 40,
        update: 2,
        both: 1,
        tooLarge: 0,
      };
      await choose();
      const release = model.hold("setup.preview");
      await click("Continue");
      model.previewProgress!({ phase: "checking-files", done: 7, total: 20 });
      expect(said()).toContain("Comparing the files: checking files, 7 of 20");
      expect(buttons(front())).toEqual(["(Back)", "Cancel"]);
      release();
      await settle();
      const lines = Array.from(front().querySelectorAll("li")).map(
        (item) => item.textContent,
      );
      expect(lines[0]).toBe(
        "Send 1,200 files (4.7 GB). At most 2,385 uploads. This takes about 3 days, because servers accept 1,000 uploads a day.",
      );
      expect(lines[1]).toBe("Receive 3 files (2 KB).");
      expect(lines[2]).toContain("40 files already the same");
      expect(lines[3]).toContain("2 files modified, renamed or deleted here");
      expect(lines[4]).toContain("1 file different on both sides.");
      expect(buttons(front())).toEqual(["Start", "Back", "Cancel"]);
      expect(model.callsOf("setup.start")).toEqual([]);
    });

    test.each([
      [1, "1 file larger than the maximum size", "It stays where it is."],
      [2, "2 files larger than the maximum size", "They stay where they are."],
    ])("tells that %i too large stays apart", async (count, what, then) => {
      model.expected = { ...model.expected, tooLarge: count };
      await choose();
      await click("Continue");
      expect(said()).toContain(`${what} of your settings. ${then}`);
      expect(said()).not.toContain("There is no file to send");
    });

    test("a preview that fails can be tried again", async () => {
      await choose();
      model.fail("setup.preview", new UserError("The server is offline."));
      await click("Continue");
      expect(shownError()).toBe("The server is offline.");
      await click("Try again");
      expect(said()).toContain("There is no file to send or to receive.");
    });

    test("starts once, says so, and closes without forgetting the choices", async () => {
      await choose();
      type("Name of this device", " Desk ");
      await click("Continue");
      const release = model.hold("setup.start");
      await click("Start");
      expect(said()).toContain("Preparing the vault");
      expect(buttons(front())).toEqual(["(Start)", "(Back)", "(Cancel)"]);
      release();
      await settle();
      expect(model.callsOf("setup.start")).toEqual([["Desk"]]);
      expect(frontModal()).toBeNull();
      expect(notices).toEqual([
        "Sync is set up. The first synchronization is running.",
      ]);
      expect(model.callsOf("setup.cancel")).toEqual([]);
    });

    test("a start that fails keeps the assistant open", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      await choose();
      await click("Continue");
      model.fail("setup.start", new Error("boom"));
      await click("Start");
      expect(shownError()).toMatch(/^Something went wrong\./u);
      expect(buttons(front())).toEqual(["Start", "Back", "Cancel"]);
    });
  });

  test("a cancel forgets the choices, even while something runs", async () => {
    model.hold("setup.listVaults");
    await open();
    await click("Cancel");
    expect(frontModal()).toBeNull();
    expect(model.callsOf("setup.cancel")).toHaveLength(1);
  });

  test("does not open on a vault that is already linked", async () => {
    model.linkedVault = "Notes";
    await open();
    expect(frontModal()).toBeNull();
    expect(notices).toEqual([
      "Sync is already set up. Disconnect this device first.",
    ]);
  });

  test("gives no number of days for a small vault", () => {
    expect(describeDuration(10)).toBe("");
  });
});
