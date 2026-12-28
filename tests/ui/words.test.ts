// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import type { App } from "obsidian";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { explained } from "../../src/core/app/errors.js";
import { SignInError } from "../../src/core/auth/session.js";
import type { HeldDeletion } from "../../src/core/contracts.js";
import { WrongSecretError } from "../../src/core/crypto/keyring.js";
import { RemoteError } from "../../src/core/remote/errors.js";
import { StoreError } from "../../src/core/errors.js";
import {
  closeWindows,
  describeError,
  openOnce,
} from "../../src/obsidian/ui/common.js";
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
import { openSetup } from "../../src/obsidian/ui/setup.js";
import { openDeletions, openStatus } from "../../src/obsidian/ui/status.js";
import { VersionModal } from "../../src/obsidian/ui/version.js";
import { FakeModel, RECOVERY_KEY, settle } from "./fake-model.js";
import {
  bytes,
  cleanUp,
  frontModal,
  startApp,
  version,
} from "./history-kit.js";
import { click, field, front, said, type } from "./screen-kit.js";

/**
 * The files whose texts reach the user.
 */
const SCREENS = [
  ...readdirSync("src/obsidian/ui").map((name) => `src/obsidian/ui/${name}`),
  ...readdirSync("src/cli", { encoding: "utf8", recursive: true })
    .filter((name) => name.endsWith(".ts"))
    .map((name) => `src/cli/${name}`),
  "src/core/app/errors.ts",
  "src/core/app/model.ts",
];

/**
 * Read a text file of the project.
 *
 * @param path The path from its root.
 */
function read(path: string): string {
  return readFileSync(path, "utf8");
}

/**
 * List the sentences and the labels that a file holds.
 *
 * @param path The path of the source.
 * @returns The texts, without what is only for the code: a name, a class or an
 *   address of a module.
 */
function textsOf(path: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddleOrTemplateTail(node)
    ) {
      found.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest));
  return found.filter((text) => /^[A-Z]|[a-z]\s|\s[a-z]/u.test(text));
}

/**
 * Every text of the screens.
 */
const TEXTS = SCREENS.flatMap(textsOf);

/**
 * The app under the windows.
 */
let app: App;

/**
 * The model that each test prepares.
 */
let model: FakeModel;

beforeEach(async () => {
  ({ app } = await startApp());
  model = new FakeModel();
  vi.spyOn(window, "open").mockReturnValue(null);
});

afterEach(() => {
  closeWindows(model);
  cleanUp();
  vi.restoreAllMocks();
  document.body.className = "";
  document.head.replaceChildren();
});

describe("the words of the screens", () => {
  test("are found in the sources", () => {
    expect(TEXTS.length).toBeGreaterThan(200);
    expect(TEXTS).toContain("Unlock this device");
    expect(TEXTS).toContain("Sign in again to continue.");
  });

  test.each([
    ["one name for what opens a vault", /\bsecrets?\b/iu],
    ["no identifier of the protocol", /\bDIDs?\b/u],
    ["no session", /\bsessions?\b/iu],
    ["no key record", /key ?r(?:ecord|ing)/iu],
    ["no Space", /\bSpaces?\b/u],
    ["the same words to unlock everywhere", /unlock (?:sync|the vault)/iu],
  ])("use %s", (_, refused) => {
    expect(TEXTS.filter((text) => refused.test(text))).toEqual([]);
  });

  test("name a handle only where the user types it", () => {
    const texts = TEXTS.filter((text) => /\bhandle/iu.test(text));
    expect(texts).toHaveLength(2);
    expect(texts).toContain("Type your handle or the address of your server.");
    expect(texts.join(" ")).toContain("for instance alice.bsky.social");
  });

  test("tell who receives the handle, and how to avoid it", async () => {
    model.linkedVault = null;
    model.signedInAs = null;
    openSetup(app, model);
    await settle();
    expect(said()).toContain("The service bsky.social receives it");
    expect(said()).toContain("type the address of your server instead");
  });

  test("the plugin says what it does before it is installed", () => {
    const { description } = JSON.parse(read("manifest.json")) as {
      description: string;
    };
    expect(description).toBe(
      "Sync your vault, encrypted, through your own AT Protocol account.",
    );
  });
});

describe("a failure", () => {
  /**
   * Get what the screens receive for a failure.
   */
  const shown = (error: Error) =>
    explained(() => Promise.reject(error)).catch(
      (failure: unknown) => failure as UserError,
    );

  test("nobody expected gives a next step", () => {
    vi.spyOn(console, "error").mockReturnValue();
    const text = describeError(new Error("boom"));
    expect(text).toMatch(/^Something went wrong\. Try again\. .*\.$/u);
    expect(text).toContain("copy the debug info");
  });

  test("of a full disk talks about space", async () => {
    const full = new DOMException("", "QuotaExceededError");
    expect(await shown(new StoreError("failed", "Refused.", full))).toEqual(
      new UserError(
        "This device has no space left. Free some space, then try again.",
        "no-space",
      ),
    );
    const other = await shown(new StoreError("failed", "Refused."));
    expect(other).toMatchObject({ code: "other" });
    expect(other.message).not.toContain("space");
  });

  test.each([
    [new WrongSecretError(), "wrong-secret"],
    [new RemoteError("session", "Ended"), "sign-in"],
    [new RemoteError("offline", "Offline"), "unreachable"],
    [new SignInError("offline"), "unreachable"],
    [new RemoteError("request", "Refused"), "other"],
  ])("tells the screens what to offer: %o", async (error, code) => {
    expect(await shown(error)).toMatchObject({ name: "UserError", code });
  });

  test("of a forgotten passphrase has a way out", async () => {
    const help = "open the settings of this plugin on a device that is still";
    model.become({ kind: "locked" });
    openUnlock(app, model);
    expect(said()).toContain("Use your recovery key");
    expect(said()).toContain(help);
    await click("Cancel");
    model.linkedVault = null;
    model.vaults = [{ uri: "at://1", createdAt: null, state: "ready" }];
    openSetup(app, model);
    await settle();
    await click("Open");
    expect(said()).toContain(help);
  });

  test("shows between the fields and the buttons of its own form", async () => {
    model.linkedVault = null;
    model.signedInAs = null;
    openSetup(app, model);
    await settle();
    for (const [label, submit] of [
      ["Account", "Continue"],
      ["Link of the last page", "Finish sign-in"],
      ["Account", "Continue"],
    ] as const) {
      await click(submit);
      const error = front().querySelector('[role="alert"]')!;
      const form = field(label).closest("form")!;
      expect(error.textContent).not.toBe("");
      expect(error.closest("form")).toBe(form);
      expect(error.nextElementSibling).toBe(
        form.querySelector(".atproto-buttons"),
      );
    }
  });
});

describe("the preview", () => {
  test("gives no upload and no day for a small file", async () => {
    model.linkedVault = null;
    model.vaults = [{ uri: "at://1", createdAt: null, state: "ready" }];
    model.expected = { ...model.expected, send: 1, sendBytes: 3 };
    openSetup(app, model);
    await settle();
    await click("Open");
    type("Passphrase or recovery key", "seven quiet boats");
    await click("Open");
    await click("Continue");
    expect(
      Array.from(front().querySelectorAll("li")).map((el) => el.textContent),
    ).toEqual(["Send 1 file (3 B)."]);
  });
});

describe("on a phone", () => {
  /**
   * What Obsidian does to the buttons of every window on a phone.
   */
  const OBSIDIAN =
    ".modal-button-container{display:flex}.is-mobile .modal-button-container{display:flex;flex-direction:column-reverse}";

  beforeEach(() => {
    document.body.className = "is-mobile";
    for (const css of [OBSIDIAN, read("styles.css")]) {
      const style = document.createElement("style");
      style.textContent = css;
      document.head.append(style);
    }
  });

  test("the plugin has the last word on the order of its buttons", () => {
    openRepair(app, model);
    const row = front().querySelector(".atproto-buttons")!;
    expect(row.classList.contains("modal-button-container")).toBe(true);
    expect(getComputedStyle(row).flexDirection).toBe("column");
    row.classList.remove("atproto-buttons");
    expect(getComputedStyle(row).flexDirection).toBe("column-reverse");
  });

  /**
   * The windows, with how to reach a page with a choice.
   */
  const WINDOWS: [string, () => unknown][] = [
    ["unlock", () => openUnlock(app, model)],
    ["passphrase", () => openChangePassphrase(app, model)],
    ["recovery key", () => openNewRecoveryKey(app, model)],
    [
      "recovery key on the screen",
      async () => {
        openNewRecoveryKey(app, model);
        await click("Show the new key");
      },
    ],
    ["lock", () => openLock(app, model)],
    [
      "lock without a proof",
      async () => {
        openLock(app, model);
        await click("I do not have it");
        await click("Lock anyway");
      },
    ],
    ["disconnect", () => openDisconnect(app, model)],
    ["sign in", () => openSignIn(app, model)],
    ["repair", () => openRepair(app, model)],
    ["resync", () => openResync(app, model)],
    ["status", () => openStatus(app, model, () => {})],
    [
      "version",
      () => {
        model.versions = [version()];
        model.contents.set("c1:f1", bytes("text"));
        openOnce("version", new VersionModal(app, model, version()));
      },
    ],
    [
      "setup",
      () => {
        model.linkedVault = null;
        openSetup(app, model);
      },
    ],
    [
      "setup of a passphrase",
      async () => {
        model.linkedVault = null;
        openSetup(app, model);
        await settle();
        await click("Create a new vault");
        await click("Continue");
        await click("Choose a passphrase");
      },
    ],
  ];

  test.each(WINDOWS)(
    "%s has its main button first, and Cancel last",
    async (_, open) => {
      await open();
      await settle();
      const rows = Array.from(front().querySelectorAll(".atproto-buttons"));
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        const items = Array.from(row.querySelectorAll("button"));
        const main = items.findIndex((el) => el.classList.contains("mod-cta"));
        const cancel = items.findIndex((el) => el.textContent === "Cancel");
        expect(main).toBeLessThanOrEqual(0);
        expect([-1, items.length - 1]).toContain(cancel);
      }
    },
  );

  test("a long list of deletions is folded, so that the answers stay near", () => {
    /**
     * Create deletions of one side.
     */
    const held = (side: HeldDeletion["side"], count: number) =>
      Array.from({ length: count }, (_, at) => ({
        file: `${side}-${at}`,
        base: "c1",
        path: `${side} ${at}.md`,
        side,
      }));
    model.held = [...held("local", 150), ...held("remote", 5)];
    openDeletions(app, model);
    const lists = Array.from(front().querySelectorAll("details"));
    expect(lists.map((list) => list.open)).toEqual([false, true]);
    expect(lists[0]!.textContent).toContain("local 0.md");
    expect(said()).toContain("Deleted on this device: 150");
  });

  test("the recovery key is two lines of four groups", async () => {
    openNewRecoveryKey(app, model);
    await click("Show the new key");
    const lines = Array.from(front().querySelectorAll("code span"));
    expect(
      lines.map((line) => line.textContent.split("-").filter(Boolean).length),
    ).toEqual([4, 4]);
    expect(lines.map((line) => line.textContent).join("")).toBe(RECOVERY_KEY);
    expect(getComputedStyle(lines[0]!).whiteSpace).toBe("nowrap");
    expect(frontModal()).not.toBeNull();
  });
});
