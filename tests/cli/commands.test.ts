import { beforeEach, describe, expect, test } from "vitest";
import { type CliCommand, createCommands } from "../../src/cli/commands.js";
import { type Activity, UserError } from "../../src/core/app/model.js";
import type { OpenConflict } from "../../src/core/contracts.js";
import { FakeModel } from "../ui/fake-model.js";
import { NOON, version } from "../ui/history-kit.js";

/**
 * The date of `NOON`, as the answers write it.
 */
const NOON_TEXT = "2026-12-20T12:00:00.000Z";

/**
 * The model that each test prepares.
 */
let model: FakeModel;

/**
 * The commands on this model.
 */
let commands: Map<string, CliCommand>;

/**
 * The waits that run, with how to end each one.
 */
let waits: { ms: number; end: () => void }[];

beforeEach(() => {
  model = new FakeModel();
  waits = [];
  const list = createCommands(model, (end, ms) => {
    const wait = { ms, end };
    waits.push(wait);
    return () => {
      waits = waits.filter((other) => other !== wait);
    };
  });
  commands = new Map(list.map((command) => [command.name, command]));
});

/**
 * Run a command, and read its answer as a program does.
 *
 * @param name The name of the command.
 * @param parameters What follows it.
 * @returns The answer.
 */
async function run(
  name: string,
  parameters: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  return JSON.parse(await commands.get(name)!.run(parameters)) as Record<
    string,
    unknown
  >;
}

/**
 * Create a conflict on `Note.md`.
 *
 * @param patch The fields that matter for the test.
 */
function conflict(patch: Partial<OpenConflict> = {}): OpenConflict {
  return {
    copy: "f2",
    copyPath: "Note (conflict).md",
    original: "f1",
    originalPath: "Note.md",
    commit: "c2",
    answer: null,
    ...patch,
  };
}

/**
 * Write a refusal as the commands answer it.
 *
 * @param code The expected word.
 */
function refusal(code: string): unknown {
  return {
    ok: false,
    error: { code, message: expect.stringMatching(/^[A-Z].*\.$/u) as unknown },
  };
}

describe("the commands", () => {
  test("cover what can be read and what can be undone, and nothing else", () => {
    expect([...commands.keys()]).toEqual([
      "status",
      "sync",
      "history",
      "conflicts",
      "deleted",
      "restore",
      "resolve",
    ]);
  });

  test("never call what takes a person", async () => {
    model.versions = [version()];
    model.deleted = [version({ file: "f3", path: "Gone.md" })];
    model.open = [conflict()];
    model.held = [{ file: "f1", base: "c1", path: "Note.md", side: "local" }];
    await run("status");
    await run("sync");
    await run("history");
    await run("conflicts");
    await run("deleted");
    await run("restore", { path: "Gone.md" });
    await run("resolve", { path: "Note (conflict).md", keep: "both" });
    expect(model.calls.map(([name]) => name)).toEqual([
      "syncNow",
      "restore",
      "resolve",
    ]);
    expect(model.held).toHaveLength(1);
  });

  test.each(["history", "conflicts", "deleted", "restore", "resolve"])(
    "%s says why the vault cannot be read, instead of an empty list",
    async (name) => {
      const parameters = { path: "Note.md", keep: "both" };
      for (const kind of ["not-set-up", "starting", "locked"] as const) {
        model.become({ kind });
        expect(await run(name, parameters)).toEqual(refusal(kind));
      }
      expect(model.calls).toEqual([]);
    },
  );

  test.each(["history", "conflicts", "deleted"])(
    "%s does not take a failure for an empty list",
    async (name) => {
      expect(await run(name)).toMatchObject({ ok: true, items: [] });
      model.become({ kind: "failed", detail: "The database is closed." });
      expect(await run(name)).toEqual(refusal("failed"));
    },
  );

  test("an unexpected failure is an answer without any detail", async () => {
    model.fail("syncNow", new TypeError("secret-key-42 is not iterable"));
    const text = await commands.get("sync")!.run({});
    expect(JSON.parse(text)).toEqual(refusal("unexpected"));
    expect(text).not.toContain("42");
  });

  test.each(["0", "-1", "1.5", "1001", "many", "true", ""])(
    "refuse “%s” as a number of items",
    async (limit) => {
      for (const name of ["status", "history", "conflicts", "deleted"]) {
        expect(await run(name, { limit })).toEqual(
          refusal("invalid-parameter"),
        );
      }
    },
  );
});

describe("status", () => {
  test("gives the last sync and the names", async () => {
    model.become({ kind: "synced", at: NOON, pending: false });
    expect(await run("status")).toEqual({
      ok: true,
      state: "synced",
      message: "Everything is synced.",
      vault: "Notes",
      device: "Laptop",
      lastSync: NOON_TEXT,
      changesToSend: false,
      ordersWaiting: 0,
      conflicts: 0,
      deletionsWaiting: { total: 0, items: [] },
      problems: { total: 0, items: [] },
    });
  });

  test("tells a sync that never ended, and changes that wait", async () => {
    model.become({ kind: "synced", at: null, pending: false });
    expect(await run("status")).toMatchObject({ lastSync: null });
    model.become({ kind: "synced", at: NOON, pending: true });
    const { changesToSend, message } = await run("status");
    expect(changesToSend).toBe(true);
    expect(message).toContain("changes wait");
  });

  test.each<[Activity, string]>([
    [{ kind: "not-set-up" }, "Set up sync"],
    [{ kind: "starting" }, "Try again"],
    [{ kind: "syncing", progress: null }, "running"],
    [{ kind: "offline" }, "cannot be reached"],
    [{ kind: "waiting", until: NOON }, NOON_TEXT],
    [{ kind: "signed-out" }, "Sign in again"],
    [{ kind: "locked" }, "Unlock this device"],
    [{ kind: "update-needed" }, "update"],
    [{ kind: "stopped", reason: "history-lost" }, "history"],
    [{ kind: "failed", detail: "The disk is full." }, "The disk is full."],
    [{ kind: "keyring-damaged" }, "repair"],
  ])("explains $kind", async (activity, words) => {
    model.become(activity);
    const answer = await run("status");
    expect(answer).toMatchObject({ ok: true, state: activity.kind });
    expect(answer.message).toContain(words);
    expect(answer).not.toHaveProperty("lastSync");
  });

  test("gives the progress of a running sync", async () => {
    const progress = { phase: "sending", done: 2, total: 5 } as const;
    model.become({ kind: "syncing", progress });
    expect(await run("status")).toMatchObject({ progress });
  });

  test("tells that a locked device also needs a sign-in", async () => {
    model.show({ activity: { kind: "locked" }, signInNeeded: true });
    expect((await run("status")).signIn).toContain("Sign in again");
  });

  test("lists what waits, and cuts long lists without hiding it", async () => {
    model.held = ["a.md", "b.md", "c.md"].map((path) => ({
      file: path,
      base: "c1",
      path,
      side: "remote",
    }));
    model.trouble = ["d.md", undefined].map((path) => ({
      subject: "x",
      path,
      code: "too-large",
      detail: "a technical detail",
      since: 0,
      lastTry: 0,
      tries: 1,
    }));
    const text = await commands.get("status")!.run({ limit: "2" });
    expect(JSON.parse(text)).toMatchObject({
      deletionsWaiting: {
        total: 3,
        message: expect.stringContaining("Only the user") as unknown,
        items: [
          { path: "a.md", deletedOn: "another-device" },
          { path: "b.md", deletedOn: "another-device" },
        ],
      },
      problems: {
        total: 2,
        items: [
          {
            path: "d.md",
            code: "too-large",
            message: "It is larger than the maximum size.",
          },
          { path: null },
        ],
      },
    });
    expect(text).not.toContain("a technical detail");
  });
});

describe("sync", () => {
  test("waits for the end, then gives the status", async () => {
    expect(await run("sync")).toMatchObject({
      ok: true,
      done: true,
      state: "synced",
    });
    expect(model.callsOf("syncNow")).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  test("stops to wait after a while, and says that it goes on", async () => {
    const release = model.hold("syncNow");
    model.become({ kind: "syncing", progress: null });
    const answer = run("sync", { timeout: "5" });
    await Promise.resolve();
    expect(waits.map(({ ms }) => ms)).toEqual([5_000]);
    waits[0]!.end();
    expect(await answer).toMatchObject({
      ok: true,
      done: false,
      state: "syncing",
    });
    release();
  });

  test("a failure after the end of the wait disturbs nobody", async () => {
    const release = model.hold("syncNow");
    model.fail("syncNow", new Error("too late"));
    const answer = run("sync");
    await Promise.resolve();
    waits[0]!.end();
    await answer;
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  test.each<Activity>([
    { kind: "offline" },
    { kind: "waiting", until: NOON },
    { kind: "signed-out" },
    { kind: "locked" },
    { kind: "update-needed" },
    { kind: "stopped", reason: "other-key" },
    { kind: "failed", detail: "The disk is full." },
  ])("answers $kind as a refusal, once it tried", async (activity) => {
    model.become(activity);
    expect(await run("sync")).toEqual(refusal(activity.kind));
    expect(model.callsOf("syncNow")).toHaveLength(1);
  });

  test("does not touch a vault that is not ready", async () => {
    for (const kind of ["not-set-up", "starting"] as const) {
      model.become({ kind });
      expect(await run("sync")).toEqual(refusal(kind));
    }
    expect(model.calls).toEqual([]);
  });

  test("refuses a wait that is not a number of seconds", async () => {
    expect(await run("sync", { timeout: "soon" })).toEqual(
      refusal("invalid-parameter"),
    );
    expect(model.calls).toEqual([]);
  });
});

describe("history", () => {
  test("gives the versions of a file, with what restores them", async () => {
    model.versions = [
      version({ commit: "c3", oldPath: "Old.md", kind: "renamed" }),
      version({ commit: "c2" }),
      version({ commit: "c1", kind: "created" }),
    ];
    expect(await run("history", { path: "Note.md", limit: "2" })).toEqual({
      ok: true,
      path: "Note.md",
      total: 3,
      items: [
        {
          version: "c3",
          path: "Note.md",
          oldPath: "Old.md",
          kind: "renamed",
          at: NOON_TEXT,
          device: "Laptop",
          size: 100,
        },
        expect.objectContaining({ version: "c2", kind: "modified" }),
      ],
    });
  });

  test("gives the entries of the vault, page by page", async () => {
    model.commits = ["k3", "k2", "k1"].map((commit) => ({
      commit,
      at: NOON,
      device: "Phone",
      versions: [version({ commit: `${commit}-file` })],
    }));
    const first = await run("history", { limit: "2" });
    expect(first).toMatchObject({
      next: "k2",
      items: [
        {
          at: NOON_TEXT,
          device: "Phone",
          files: 1,
          changes: [{ version: "k3-file", path: "Note.md", kind: "modified" }],
        },
        {},
      ],
    });
    const last = await run("history", { limit: "2", before: "k2" });
    expect(last).toMatchObject({ next: null });
    expect(last.items).toHaveLength(1);
  });

  test("does not list a thousand files for one entry", async () => {
    model.commits = [
      {
        commit: "k1",
        at: NOON,
        device: "Phone",
        versions: Array.from({ length: 1000 }, () => version()),
      },
    ];
    const [entry] = (await run("history")).items as {
      files: number;
      changes: unknown[];
    }[];
    expect(entry!.files).toBe(1000);
    expect(entry!.changes).toHaveLength(50);
  });
});

describe("deleted and restore", () => {
  beforeEach(() => {
    model.deleted = [
      version({ commit: "c9", file: "f9", path: "Été.md", device: "Phone" }),
      version({ commit: "c5", file: "f5", path: "Été.md" }),
    ];
    model.versions = [
      version({ commit: "c3", kind: "deleted", hash: null }),
      version({ commit: "c2" }),
    ];
  });

  test("the deleted files say when, and by which device", async () => {
    expect(await run("deleted", { limit: "1" })).toEqual({
      ok: true,
      total: 2,
      items: [
        {
          path: "Été.md",
          version: "c9",
          deletedAt: NOON_TEXT,
          deletedBy: "Phone",
          size: 100,
        },
      ],
    });
  });

  test("the last deleted file of a path comes back, however its accents are typed", async () => {
    const answer = await run("restore", { path: "Été.md".normalize("NFD") });
    expect(answer).toEqual({
      ok: true,
      path: "Été.md",
      version: "c9",
      done: true,
    });
    expect(model.callsOf("restore")).toEqual([[[model.deleted[0]]]]);
  });

  test("a version is found in the file, the deleted ones and the past names", async () => {
    model.commits = [
      {
        commit: "k1",
        at: NOON,
        device: "Phone",
        versions: [version({ commit: "c1", file: "f1", path: "Before.md" })],
      },
    ];
    for (const [path, id] of [
      ["Note.md", "c2"],
      ["Été.md", "c5"],
      ["Before.md", "c1"],
    ] as const) {
      expect(await run("restore", { path, version: id })).toMatchObject({
        ok: true,
        version: id,
      });
    }
    expect(model.callsOf("restore")).toHaveLength(3);
  });

  test.each<[string, Record<string, string>, string]>([
    ["no path", {}, "invalid-parameter"],
    ["a path without value", { path: "true" }, "invalid-parameter"],
    ["a file that is not deleted", { path: "Note.md" }, "not-found"],
    ["an unknown version", { path: "Note.md", version: "x" }, "not-found"],
    [
      "the version of another file",
      { path: "Note.md", version: "c9" },
      "not-found",
    ],
    [
      "a version that is a deletion",
      { path: "Note.md", version: "c3" },
      "invalid-parameter",
    ],
    [
      "a version without value",
      { path: "Été.md", version: "true" },
      "invalid-parameter",
    ],
  ])("refuses %s", async (_, parameters, code) => {
    expect(await run("restore", parameters)).toEqual(refusal(code));
    expect(model.calls).toEqual([]);
  });

  test("says what it waits for", async () => {
    model.outcome = "later";
    model.become({ kind: "offline" });
    const answer = await run("restore", { path: "Été.md" });
    expect(answer).toMatchObject({ ok: true, done: false });
    expect(answer.message).toContain("cannot be reached");
  });

  test("passes on the reason that the user would read", async () => {
    model.fail("restore", new UserError("The content is lost.", "other"));
    expect(await run("restore", { path: "Été.md" })).toEqual({
      ok: false,
      error: { code: "other", message: "The content is lost." },
    });
  });
});

describe("conflicts and resolve", () => {
  test("a conflict is told with the words that settle it", async () => {
    model.open = [
      conflict(),
      conflict({ originalPath: null, answer: "take-other" }),
    ];
    expect(await run("conflicts")).toEqual({
      ok: true,
      total: 2,
      items: [
        { original: "Note.md", copy: "Note (conflict).md", answer: null },
        { original: null, copy: "Note (conflict).md", answer: "copy" },
      ],
    });
  });

  test.each([
    ["original", "keep-current"],
    ["copy", "take-other"],
    ["both", "keep-both"],
  ])("keep=%s asks for %s", async (keep, action) => {
    model.open = [conflict()];
    expect(
      await run("resolve", { path: "Note (conflict).md", keep }),
    ).toMatchObject({ ok: true, done: true, keep, original: "Note.md" });
    expect(model.callsOf("resolve")).toEqual([[["f2"], action]]);
  });

  test("the original is enough when it has one conflict only", async () => {
    model.open = [conflict()];
    const parameters = { path: "Note.md", keep: "both" };
    expect(await run("resolve", parameters)).toMatchObject({ ok: true });
    model.open = [conflict(), conflict({ copy: "f3", copyPath: "Other.md" })];
    expect(await run("resolve", parameters)).toEqual(refusal("ambiguous"));
    expect(model.callsOf("resolve")).toHaveLength(1);
  });

  test.each<[string, Record<string, string>, string]>([
    ["no path", { keep: "both" }, "invalid-parameter"],
    ["no choice", { path: "Note.md" }, "invalid-parameter"],
    [
      "an unknown choice",
      { path: "Note.md", keep: "mine" },
      "invalid-parameter",
    ],
    ["a file without conflict", { path: "Else.md", keep: "both" }, "not-found"],
  ])("refuses %s", async (_, parameters, code) => {
    model.open = [conflict()];
    expect(await run("resolve", parameters)).toEqual(refusal(code));
    expect(model.calls).toEqual([]);
  });

  test("an answer that takes long is not lost", async () => {
    model.open = [conflict()];
    const release = model.hold("resolve");
    const answer = run("resolve", {
      path: "Note.md",
      keep: "copy",
      timeout: "1",
    });
    await Promise.resolve();
    waits[0]!.end();
    expect(await answer).toMatchObject({
      ok: true,
      done: false,
      message: expect.stringContaining("still running") as unknown,
    });
    release();
  });
});
