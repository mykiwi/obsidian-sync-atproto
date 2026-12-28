import { beforeEach, describe, expect, test } from "vitest";
import type { Activity } from "../../../src/core/app/model.js";
import { FakeModel } from "../../ui/fake-model.js";
import { NOON } from "../../ui/history-kit.js";
import { Cli, refusal } from "../kit.js";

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

describe("sync", () => {
  test("waits for the end, then gives the status", async () => {
    expect(await cli.run("sync")).toMatchObject({
      ok: true,
      done: true,
      state: "synced",
    });
    expect(model.callsOf("syncNow")).toHaveLength(1);
    expect(cli.waits).toEqual([]);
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
    expect(await cli.run("sync")).toEqual(refusal(activity.kind));
    expect(model.callsOf("syncNow")).toHaveLength(1);
  });

  test("does not touch a vault that is not ready", async () => {
    for (const kind of ["not-set-up", "starting"] as const) {
      model.become({ kind });
      expect(await cli.run("sync")).toEqual(refusal(kind));
    }
    expect(model.calls).toEqual([]);
  });
});
