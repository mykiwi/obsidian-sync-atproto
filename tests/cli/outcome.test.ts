import { beforeEach, describe, expect, test } from "vitest";
import { FakeModel } from "../ui/fake-model.js";
import { version } from "../ui/history-kit.js";
import { Cli, conflict } from "./kit.js";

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

describe("the end of a wait", () => {
  test("stops to wait after a while, and says that it goes on", async () => {
    const release = model.hold("syncNow");
    model.become({ kind: "syncing", progress: null });
    const answer = cli.run("sync", { timeout: "5" });
    await Promise.resolve();
    expect(cli.waits.map(({ ms }) => ms)).toEqual([5_000]);
    cli.waits[0]!.end();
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
    const answer = cli.run("sync");
    await Promise.resolve();
    cli.waits[0]!.end();
    await answer;
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  test("an answer that takes long is not lost", async () => {
    model.open = [conflict()];
    const release = model.hold("resolve");
    const answer = cli.run("resolve", {
      path: "Note.md",
      keep: "copy",
      timeout: "1",
    });
    await Promise.resolve();
    cli.waits[0]!.end();
    expect(await answer).toMatchObject({
      ok: true,
      done: false,
      message: expect.stringContaining("still running") as unknown,
    });
    release();
  });

  test("says what it waits for", async () => {
    model.deleted = [version({ path: "Été.md" })];
    model.outcome = "later";
    model.become({ kind: "offline" });
    const answer = await cli.run("restore", { path: "Été.md" });
    expect(answer).toMatchObject({ ok: true, done: false });
    expect(answer.message).toContain("cannot be reached");
  });
});
