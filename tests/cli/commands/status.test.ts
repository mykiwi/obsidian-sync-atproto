import { beforeEach, describe, expect, test } from "vitest";
import { FakeModel } from "../../ui/fake-model.js";
import { NOON } from "../../ui/history-kit.js";
import { Cli, NOON_TEXT } from "../kit.js";

/**
 * What the plugin knows, as each test prepares it.
 */
let model: FakeModel;

/**
 * The commands on this model.
 */
let cli: Cli;

beforeEach(() => {
  model = new FakeModel();
  cli = new Cli(model);
});

describe("status", () => {
  test("gives the last sync and the names", async () => {
    model.become({ kind: "synced", at: NOON, pending: false });
    expect(await cli.run("status")).toEqual({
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
    expect(await cli.run("status")).toMatchObject({ lastSync: null });
    model.become({ kind: "synced", at: NOON, pending: true });
    const { changesToSend, message } = await cli.run("status");
    expect(changesToSend).toBe(true);
    expect(message).toContain("changes wait");
  });

  test("gives the progress of a running sync", async () => {
    const progress = { phase: "sending", done: 2, total: 5 } as const;
    const bytes = { done: 10, total: 20 };
    model.become({ kind: "syncing", progress: { ...progress, bytes } });
    expect((await cli.run("status")).progress).toEqual(progress);
    model.become({ kind: "syncing", progress: null });
    expect((await cli.run("status")).progress).toBeNull();
  });

  test("tells that a locked device also needs a sign-in", async () => {
    model.show({ activity: { kind: "locked" }, signInNeeded: true });
    expect((await cli.run("status")).signIn).toContain("Sign in again");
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
    const text = await cli.text("status", { limit: "2" });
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
