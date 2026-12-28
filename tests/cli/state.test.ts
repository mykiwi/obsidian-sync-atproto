import { beforeEach, describe, expect, test } from "vitest";
import type { Activity } from "../../src/core/app/model.js";
import { FakeModel } from "../ui/fake-model.js";
import { NOON } from "../ui/history-kit.js";
import { Cli, NOON_TEXT, refusal } from "./kit.js";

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

describe("a vault that cannot be read", () => {
  test.each(["history", "conflicts", "deleted", "restore", "resolve"])(
    "%s says why the vault cannot be read, instead of an empty list",
    async (name) => {
      const parameters = { path: "Note.md", keep: "both" };
      for (const kind of ["not-set-up", "starting", "locked"] as const) {
        model.become({ kind });
        expect(await cli.run(name, parameters)).toEqual(refusal(kind));
      }
      expect(model.calls).toEqual([]);
    },
  );

  test.each(["history", "conflicts", "deleted"])(
    "%s does not take a failure for an empty list",
    async (name) => {
      expect(await cli.run(name)).toMatchObject({ ok: true, items: [] });
      model.become({ kind: "failed", detail: "The database is closed." });
      expect(await cli.run(name)).toEqual(refusal("failed"));
    },
  );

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
    const answer = await cli.run("status");
    expect(answer).toMatchObject({ ok: true, state: activity.kind });
    expect(answer.message).toContain(words);
    expect(answer).not.toHaveProperty("lastSync");
  });
});
