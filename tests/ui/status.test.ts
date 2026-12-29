// @vitest-environment happy-dom
import type { App, Plugin as RealPlugin } from "obsidian";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Problem, ProblemCode } from "../../src/core/contracts.js";
import { closeWindows, formatTime } from "../../src/obsidian/ui/common.js";
import { UserError, type Activity } from "../../src/core/app/model.js";
import {
  addStatusIndicators,
  describeStatus,
  mainRow,
  openDeletions,
  openStatus,
} from "../../src/obsidian/ui/status.js";
import { notices, Plugin, type App as FakeApp } from "../mocks/obsidian.js";
import { pretendSystem } from "../mocks/obsidian-platform.js";
import { FakeModel, settle } from "./fake-model.js";
import {
  button,
  buttons,
  cleanUp,
  frontModal,
  startApp,
} from "./history-kit.js";
import { click, front, said, shownError, title } from "./screen-kit.js";

/**
 * The bytes in a megabyte.
 */
const MB = 1024 * 1024;

/**
 * A moment of today, for the hours without a day.
 */
const TODAY = new Date().setHours(14, 30, 0, 0);

/**
 * Create a problem.
 *
 * @param code The nature of the problem.
 * @param path The path to show.
 */
function problem(code: ProblemCode, path = `${code}.md`): Problem {
  return {
    subject: `file-${code}`,
    path,
    code,
    detail: `detail of ${code}`,
    since: 0,
    lastTry: 0,
    tries: 1,
  };
}

/**
 * Create the problem of a file that is too large.
 *
 * @param path The path to show.
 * @param size The size of the file, in bytes.
 * @param code Whether the settings or the server refuse it.
 */
function tooLarge(
  path: string,
  size: number,
  code: ProblemCode = "too-large",
): Problem {
  return { ...problem(code, path), subject: path, detail: String(size) };
}

/**
 * Read why each file has a problem.
 *
 * @returns The path and the sentence of each row.
 */
function reasons(): (string | null)[][] {
  return Array.from(front().querySelectorAll("li")).map((row) =>
    [".atproto-path", ".setting-item-description"].map(
      (part) => row.querySelector(part)!.textContent,
    ),
  );
}

/**
 * The app under the windows.
 */
let app: App;

/**
 * The same app, with what only a test can see.
 */
let fake: FakeApp;

/**
 * The model that each test prepares.
 */
let model: FakeModel;

/**
 * What opens the screen of conflicts.
 */
const showConflicts = vi.fn();

beforeEach(async () => {
  ({ app, fake } = await startApp());
  model = new FakeModel();
  showConflicts.mockClear();
  notices.length = 0;
  vi.spyOn(window, "open").mockReturnValue(null);
});

afterEach(() => {
  closeWindows(model);
  cleanUp();
  vi.restoreAllMocks();
  pretendSystem("linux");
});

/**
 * Every activity, with its text, its button and the window that this opens.
 */
const ACTIVITIES: [Activity, string | RegExp, string | null, string | null][] =
  [
    [
      { kind: "not-set-up" },
      "Sync is not set up",
      "Set up sync",
      "Set up sync",
    ],
    [
      { kind: "synced", at: null, pending: false },
      "Not synced yet",
      null,
      null,
    ],
    [
      { kind: "synced", at: TODAY, pending: false },
      `Synced at ${formatTime(TODAY)}`,
      null,
      null,
    ],
    [{ kind: "syncing", progress: null }, "Syncing", null, null],
    [
      {
        kind: "syncing",
        progress: { phase: "receiving", done: 3, total: 10 },
      },
      "Syncing ↓ 30% (3/10 files)",
      null,
      null,
    ],
    [{ kind: "offline" }, "Offline", null, null],
    [
      { kind: "waiting", until: TODAY },
      `Waiting for the server until ${formatTime(TODAY)}`,
      null,
      null,
    ],
    [{ kind: "signed-out" }, "Sign in again", "Sign in", "Sign in again"],
    [{ kind: "locked" }, "Locked", "Unlock", "Unlock this device"],
    [{ kind: "update-needed" }, "Update the plugin to continue", null, null],
    [
      { kind: "stopped", reason: "vault-missing" },
      "Sync stopped: the vault is no longer on the server",
      "Disconnect this device",
      "Disconnect this device",
    ],
    [
      { kind: "stopped", reason: "history-lost" },
      "Sync stopped: the server lost a part of the history",
      "Resync from scratch",
      "Resync from scratch",
    ],
    [
      { kind: "stopped", reason: "other-key" },
      "Sync stopped: the vault on the server has another key",
      "Disconnect this device",
      "Disconnect this device",
    ],
    [
      { kind: "stopped", reason: "account-unavailable" },
      "Sync stopped: the account is suspended or deactivated",
      "Disconnect this device",
      "Disconnect this device",
    ],
    [
      { kind: "stopped", reason: "app-refused" },
      "Sync stopped: the server does not accept this plugin",
      "Disconnect this device",
      "Disconnect this device",
    ],
    [
      { kind: "failed", detail: "Unexpected error (TypeError)." },
      "Sync failed",
      null,
      null,
    ],
    [
      { kind: "keyring-damaged" },
      "Vault damaged on the server",
      "Repair",
      "Repair the vault",
    ],
  ];

describe("status window", () => {
  test.each(ACTIVITIES)(
    "%j says what happens, and what to do",
    async (activity, text, action, opens) => {
      if (activity.kind === "not-set-up") {
        model.linkedVault = null;
      }
      model.become(activity);
      openStatus(app, model, showConflicts);
      const row = front().querySelector<HTMLElement>(".atproto-status")!;
      expect(row.querySelector(".atproto-status-text")!.textContent).toBe(text);
      expect(buttons(row)).toEqual(action === null ? [] : [action]);
      if (action !== null) {
        button(row, action).click();
        await settle();
        expect(title()).toBe(opens);
        expect(document.querySelectorAll(".modal")).toHaveLength(1);
      }
    },
  );

  test("syncs now, unless it is running or impossible", async () => {
    openStatus(app, model, showConflicts);
    const release = model.hold("syncNow");
    await click("Sync now");
    expect(buttons(front())).toEqual(["(Sync now)"]);
    model.become({ kind: "syncing", progress: null });
    release();
    await settle();
    expect(model.callsOf("syncNow")).toHaveLength(1);
    expect(buttons(front())).toEqual(["(Sync now)"]);
    model.become({ kind: "offline" });
    expect(buttons(front())).toEqual(["Sync now"]);
  });

  test("a long cycle does not hold the rest of the window", async () => {
    model.show({ conflicts: 2 });
    openStatus(app, model, showConflicts);
    const release = model.hold("syncNow");
    model.fail("syncNow", new UserError("The server is offline."));
    await click("Sync now");
    expect(buttons(front())).toEqual(["Show conflicts", "(Sync now)"]);
    release();
    await settle();
    expect(shownError()).toBe("The server is offline.");
    expect(buttons(front())).toEqual(["Show conflicts", "Sync now"]);
  });

  test("follows the progress without drawing the buttons again", () => {
    model.show({ conflicts: 2 });
    openStatus(app, model, showConflicts);
    model.become({ kind: "syncing", progress: null });
    const conflicts = button(front(), "Show conflicts");
    model.become({
      kind: "syncing",
      progress: { phase: "sending", done: 1, total: 2 },
    });
    expect(said()).toContain("Syncing ↑ 50% (1/2 files)");
    const detail = front().querySelector(".setting-item-description")!;
    expect(detail.textContent).toBe("Sending");
    for (const [done, percent] of [
      [10, 17],
      [20, 35],
    ] as const) {
      const bytes = { done: done * 1024 * 1024, total: 57 * 1024 * 1024 };
      model.become({
        kind: "syncing",
        progress: { phase: "sending", done: 1, total: 2, bytes },
      });
      expect(detail.textContent).toBe(`Sent ${done} MB of 57 MB`);
      expect(said()).toContain(`Syncing ↑ ${percent}% (1/2 files)`);
    }
    model.become({ kind: "syncing", progress: null });
    expect(detail.textContent).toBe("Looking for changes");
    expect(detail.isConnected).toBe(true);
    expect(button(front(), "Show conflicts")).toBe(conflicts);
  });

  test("lists what waits for a decision", async () => {
    model.held = [{ file: "1", base: "c", path: "A.md", side: "local" }];
    model.show({ deletions: 12, conflicts: 1, problems: 3 });
    openStatus(app, model, showConflicts);
    const texts = Array.from(
      front().querySelectorAll(".atproto-status-text"),
    ).map((item) => item.textContent);
    expect(texts.slice(1)).toEqual([
      "Waiting for your decision: 12 deletions",
      "1 conflict",
      "3 problems",
    ]);
    await click("Show conflicts");
    expect(showConflicts).toHaveBeenCalledTimes(1);
    expect(frontModal()).toBeNull();
    openStatus(app, model, showConflicts);
    await click("Review");
    expect(title()).toBe("Review deletions");
  });

  test("explains each problem, with an action when there is one", () => {
    const expected: Record<ProblemCode, string[]> = {
      excluded: [],
      hidden: [],
      "path-invalid": [],
      "too-large": [],
      "too-large-for-server": [],
      "name-impossible": [],
      "case-clash": [],
      "not-downloaded": [],
      "read-failed": ["Retry"],
      "write-failed": ["Retry"],
      "write-interrupted": ["Retry"],
      "move-interrupted": [],
      "content-missing": ["Retry", "Delete from the vault"],
      "content-altered": ["Retry"],
      "history-incomplete": ["Continue from the newest version"],
      "change-invalid": ["Delete from the vault"],
      "commit-unreadable": [],
      "server-refused": ["Retry"],
    };
    const codes = Object.keys(expected) as ProblemCode[];
    model.trouble = codes.map((code) => problem(code));
    openStatus(app, model, showConflicts);
    const rows = Array.from(front().querySelectorAll("li"));
    rows.forEach((row, at) => {
      const code = codes[at]!;
      expect(row.querySelector(".atproto-path")!.textContent).toBe(
        code === "commit-unreadable" ? "An entry of the history" : `${code}.md`,
      );
      expect(
        row.querySelector(".setting-item-description")!.textContent,
      ).toMatch(/\.$/u);
      expect(row.textContent.includes(`detail of ${code}`)).toBe(
        !code.startsWith("too-large"),
      );
      expect(buttons(row)).toEqual(expected[code]);
    });
  });

  test("says how large a file is, and what holds it back", () => {
    model.trouble = [
      tooLarge("a.m4a", 76_178_164),
      tooLarge("b.mkv", 2560 * MB),
      tooLarge("c.zip", 30 * MB, "too-large-for-server"),
      tooLarge("d.m4a", 40 * MB),
    ];
    openStatus(app, model, showConflicts);
    expect(reasons()).toEqual([
      ["a.m4a", "72.6 MB, larger than the maximum size of your settings."],
      ["b.mkv", "2.5 GB. The plugin cannot synchronize a file over 1.8 GB."],
      ["c.zip", "30 MB, too large for your server."],
      ["d.m4a", "40 MB. Waiting to be synchronized."],
    ]);
    expect(said()).not.toContain("Technical detail");
  });

  test("never gives a file the size of the limit that it exceeds", () => {
    model.preferences.maxSize = 50.4 * MB;
    model.trouble = [
      tooLarge("a.m4a", 50.41 * MB),
      tooLarge("b.m4a", 50.6 * MB),
      tooLarge("c.mkv", 1801 * MB),
    ];
    openStatus(app, model, showConflicts);
    expect(said()).toContain("Maximum file size of this device: 50.4 MB");
    expect(reasons()).toEqual([
      [
        "a.m4a",
        "A little over 50.4 MB, larger than the maximum size of your settings.",
      ],
      ["b.m4a", "50.6 MB, larger than the maximum size of your settings."],
      [
        "c.mkv",
        "A little over 1.8 GB. The plugin cannot synchronize a file over 1.8 GB.",
      ],
    ]);
  });

  test("raises the limit to the largest file it can take, then syncs", async () => {
    model.trouble = [
      tooLarge("a.m4a", 76_178_164),
      tooLarge("b.m4a", 85_200_307),
      tooLarge("c.mkv", 2560 * MB),
      tooLarge("d.zip", 900 * MB, "too-large-for-server"),
    ];
    openStatus(app, model, showConflicts);
    expect(said()).toContain("Maximum file size of this device: 50 MB");
    expect(said()).toContain("2 files can sync with a higher limit.");
    expect(said()).not.toContain("on a phone");
    const raise = button(front(), "Raise it to 82 MB");
    expect(raise.getAttribute("aria-label")).toMatch(/^Raise it to 82 MB/u);
    raise.focus();
    await click("Raise it to 82 MB");
    expect(model.calls).toEqual([
      ["updateSettings", { maxSize: 82 * MB }],
      ["syncNow"],
    ]);
    expect(buttons(front())).toEqual(["Sync now"]);
    expect(reasons()[1]).toEqual([
      "b.m4a",
      "81.3 MB. Waiting to be synchronized.",
    ]);
    expect(notices).toEqual(["Maximum file size raised to 82 MB."]);
    expect(document.activeElement?.textContent).toBe("Problems");
  });

  test("a limit equal to the size of the file is enough", async () => {
    model.trouble = [tooLarge("a.m4a", 60 * MB)];
    openStatus(app, model, showConflicts);
    await click("Raise it to 60 MB");
    expect(reasons()).toEqual([
      ["a.m4a", "60 MB. Waiting to be synchronized."],
    ]);
    expect(buttons(front())).toEqual(["Sync now"]);
  });

  test("the limit cannot be raised while something else runs", async () => {
    model.trouble = [problem("read-failed"), tooLarge("a.m4a", 60 * MB)];
    openStatus(app, model, showConflicts);
    const release = model.hold("retry");
    await click("Retry");
    // The model tells that the file is tried long before the end of the sync.
    model.trouble = [tooLarge("a.m4a", 60 * MB)];
    model.show({ problems: 1 });
    expect(buttons(front())).toContain("(Raise it to 60 MB)");
    release();
    await settle();
    expect(buttons(front())).toEqual(["Sync now", "Raise it to 60 MB"]);
    expect(reasons()).toHaveLength(1);
  });

  test("does not sync when the new limit is not saved", async () => {
    model.trouble = [tooLarge("a.m4a", 60 * MB)];
    openStatus(app, model, showConflicts);
    expect(said()).toContain("1 file can sync with a higher limit.");
    model.fail("updateSettings", new UserError("The disk is full."));
    await click("Raise it to 60 MB");
    expect(shownError()).toBe("The disk is full.");
    expect(model.callsOf("syncNow")).toEqual([]);
    expect(buttons(front())).toEqual(["Sync now", "Raise it to 60 MB"]);
  });

  test("offers no limit that the settings cannot have", () => {
    model.trouble = [
      tooLarge("a.mkv", 1800 * MB + 1),
      tooLarge("b.zip", 60 * MB, "too-large-for-server"),
    ];
    openStatus(app, model, showConflicts);
    expect(buttons(front())).toEqual(["Sync now"]);
    model.trouble = [tooLarge("a.mkv", 1800 * MB)];
    model.show({ problems: 1 });
    expect(buttons(front())).toEqual(["Sync now", "Raise it to 1.8 GB"]);
    expect(reasons()).toEqual([
      ["a.mkv", "1.8 GB, larger than the maximum size of your settings."],
    ]);
  });

  test("warns on a phone before the limit is raised", () => {
    pretendSystem("android");
    model.trouble = [tooLarge("a.m4a", 60 * MB)];
    openStatus(app, model, showConflicts);
    expect(said()).toContain("A large file can close Obsidian on a phone.");
  });

  test("a retry removes the problem that it solved", async () => {
    model.trouble = [problem("read-failed"), problem("history-incomplete")];
    model.show({ problems: 2 });
    openStatus(app, model, showConflicts);
    model.fail("retry", new UserError("Still not readable."));
    await click("Retry");
    expect(shownError()).toBe("Still not readable.");
    await click("Retry");
    expect(model.callsOf("retry")).toEqual([
      ["file-read-failed"],
      ["file-read-failed"],
    ]);
    expect(said()).not.toContain("read-failed.md");
    await click("Continue from the newest version");
    expect(model.callsOf("continueFile")).toEqual([
      ["file-history-incomplete"],
    ]);
    expect(front().querySelectorAll("li")).toHaveLength(0);
    expect(said()).not.toContain("Problems");
  });

  test("stops listening once it is closed", () => {
    openStatus(app, model, showConflicts);
    expect(model.listeners.size).toBe(1);
    closeWindows(model);
    expect(model.listeners.size).toBe(0);
  });
});

describe("review of deletions", () => {
  beforeEach(() => {
    model.held = [
      { file: "1", base: "c1", path: "A.md", side: "local" },
      { file: "2", base: "c2", path: "B.md", side: "remote" },
      { file: "3", base: "c3", path: "C.md", side: "remote" },
    ];
    model.show({ deletions: 3 });
    openDeletions(app, model);
  });

  test("shows the files of each side, and three answers", () => {
    expect(said()).toContain("Deleted on this device: 1");
    expect(said()).toContain("Deleted on another device: 2");
    expect(
      Array.from(front().querySelectorAll("li")).map((li) => li.textContent),
    ).toEqual(["A.md", "B.md", "C.md"]);
    expect(buttons(front())).toEqual([
      "Delete 3 files",
      "Restore these files",
      "Decide later",
    ]);
  });

  test.each([
    ["Delete 3 files", "delete"],
    ["Restore these files", "restore"],
  ])("%s gives the answer and closes", async (label, answer) => {
    await click(label);
    expect(model.callsOf("decideDeletions")).toEqual([[answer]]);
    expect(frontModal()).toBeNull();
  });

  test("deciding later answers nothing", async () => {
    await click("Decide later");
    expect(model.calls).toEqual([]);
    expect(frontModal()).toBeNull();
    expect(model.current.deletions).toBe(3);
  });

  test("a failure keeps the question", async () => {
    model.fail("decideDeletions", new UserError("Not now."));
    await click("Delete 3 files");
    expect(shownError()).toBe("Not now.");
    expect(buttons(front())[0]).toBe("Delete 3 files");
  });

  test("says when the list changed under the eyes of the user", () => {
    model.held = [
      ...model.held,
      { file: "4", base: "c4", path: "D.md", side: "local" },
    ];
    model.show({ deletions: 4 });
    expect(shownError()).toBe("The list has changed. Check it again.");
    expect(buttons(front())[0]).toBe("Delete 4 files");
    model.held = [];
    model.show({ deletions: 0 });
    expect(said()).toContain("No deletion waits for your decision.");
    expect(buttons(front())).toEqual(["Close"]);
  });
});

describe("status bar and ribbon", () => {
  /**
   * The plugin that owns the indicators.
   */
  class TestPlugin extends Plugin {}

  let plugin: TestPlugin;
  let bar: HTMLElement;
  let ribbon: HTMLElement;

  beforeEach(() => {
    plugin = new TestPlugin(fake);
    void plugin.load();
    addStatusIndicators(plugin as unknown as RealPlugin, model, showConflicts);
    bar = fake.statusBar[0]!;
    ribbon = fake.ribbon[0]!.element;
  });

  test("show the state, also to a screen reader", () => {
    model.become({ kind: "locked" });
    expect(bar.textContent).toBe("Locked");
    expect(bar.querySelector("[data-icon]")!.getAttribute("data-icon")).toBe(
      "lock",
    );
    expect(ribbon.querySelector("[data-icon]")!.getAttribute("data-icon")).toBe(
      "lock",
    );
    model.show({
      activity: { kind: "synced", at: null, pending: false },
      conflicts: 2,
    });
    expect(bar.textContent).toBe("2 conflicts");
    for (const el of [bar, ribbon]) {
      expect(el.getAttribute("aria-label")).toBe(
        "Sync status: Not synced yet, 2 conflicts",
      );
    }
  });

  test("show a running cycle, even when problems wait", () => {
    const icons = () =>
      [bar, ribbon].map((el) => {
        const icon = el.querySelector("[data-icon]")!;
        return [
          icon.getAttribute("data-icon"),
          icon.closest(".atproto-spin") !== null,
        ];
      });
    model.show({
      activity: { kind: "synced", at: TODAY, pending: false },
      problems: 5,
    });
    expect(bar.textContent).toBe("5 problems");
    expect(icons()).toEqual([
      ["file-warning", false],
      ["file-warning", false],
    ]);
    const bytes = { done: 1024, total: 2048 };
    model.become({
      kind: "syncing",
      progress: { phase: "sending", done: 12, total: 83, bytes },
    });
    expect(bar.textContent).toBe("Syncing ↑ 50% (12/83 files) · 5 problems");
    expect(bar.getAttribute("aria-label")).toBe(
      "Sync status: Sending 50% (12/83 files), 5 problems",
    );
    expect(icons()).toEqual([
      ["refresh-cw", true],
      ["refresh-cw", true],
    ]);
    model.show({ problems: 0 });
    expect(bar.textContent).toBe("Syncing ↑ 50% (12/83 files)");
    model.become({
      kind: "syncing",
      progress: { phase: "receiving", done: 12, total: 83, bytes },
    });
    expect(bar.textContent).toBe("Syncing ↓ 50% (12/83 files)");
    expect(bar.getAttribute("aria-label")).toBe(
      "Sync status: Receiving 50% (12/83 files)",
    );
  });

  test("open the status with a click or the keyboard", () => {
    for (const open of [
      () => bar.click(),
      () => ribbon.click(),
      () => bar.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" })),
    ]) {
      open();
      expect(title()).toBe("Sync status");
      closeWindows(model);
    }
  });

  test("stop with the plugin", () => {
    expect(model.listeners.size).toBe(1);
    plugin.unload();
    expect(model.listeners.size).toBe(0);
    bar.click();
    expect(frontModal()).toBeNull();
  });
});

test("one line prefers what blocks sync, then a running cycle, then what waits for the user", () => {
  const status = {
    activity: { kind: "syncing", progress: null },
    deletions: 0,
    conflicts: 1,
    problems: 1,
    requests: 0,
    signInNeeded: false,
  } as const;
  expect(mainRow(status).text).toBe("Syncing · 1 conflict");
  expect(mainRow({ ...status, activity: { kind: "offline" } }).text).toBe(
    "1 conflict",
  );
  expect(mainRow({ ...status, activity: { kind: "update-needed" } }).text).toBe(
    "Update the plugin to continue",
  );
  expect(mainRow({ ...status, conflicts: 0, problems: 0 }).text).toBe(
    "Syncing",
  );
  expect(describeStatus(status)).toHaveLength(3);
});
