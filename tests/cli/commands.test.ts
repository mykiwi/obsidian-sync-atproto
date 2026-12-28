import { beforeEach, describe, expect, test } from "vitest";
import { FakeModel } from "../ui/fake-model.js";
import { version } from "../ui/history-kit.js";
import { Cli, conflict, refusal } from "./kit.js";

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

describe("the commands", () => {
  test("cover what can be read and what can be undone, and nothing else", () => {
    expect([...cli.commands.keys()]).toEqual([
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
    await cli.run("status");
    await cli.run("sync");
    await cli.run("history");
    await cli.run("conflicts");
    await cli.run("deleted");
    await cli.run("restore", { path: "Gone.md" });
    await cli.run("resolve", { path: "Note (conflict).md", keep: "both" });
    expect(model.calls.map(([name]) => name)).toEqual([
      "syncNow",
      "restore",
      "resolve",
    ]);
    expect(model.held).toHaveLength(1);
  });

  test("an unexpected failure is an answer without any detail", async () => {
    model.fail("syncNow", new TypeError("secret-key-42 is not iterable"));
    const text = await cli.text("sync");
    expect(JSON.parse(text)).toEqual(refusal("unexpected"));
    expect(text).not.toContain("42");
  });
});
