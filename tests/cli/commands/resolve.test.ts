import { beforeEach, describe, expect, test } from "vitest";
import { FakeModel } from "../../ui/fake-model.js";
import { Cli, conflict, refusal } from "../kit.js";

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

describe("resolve", () => {
  test.each([
    ["original", "keep-current"],
    ["copy", "take-other"],
    ["both", "keep-both"],
  ])("keep=%s asks for %s", async (keep, action) => {
    model.open = [conflict()];
    expect(
      await cli.run("resolve", { path: "Note (conflict).md", keep }),
    ).toMatchObject({ ok: true, done: true, keep, original: "Note.md" });
    expect(model.callsOf("resolve")).toEqual([[["f2"], action]]);
  });

  test("the original is enough when it has one conflict only", async () => {
    model.open = [conflict()];
    const parameters = { path: "Note.md", keep: "both" };
    expect(await cli.run("resolve", parameters)).toMatchObject({ ok: true });
    model.open = [conflict(), conflict({ copy: "f3", copyPath: "Other.md" })];
    expect(await cli.run("resolve", parameters)).toEqual(refusal("ambiguous"));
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
    expect(await cli.run("resolve", parameters)).toEqual(refusal(code));
    expect(model.calls).toEqual([]);
  });
});
