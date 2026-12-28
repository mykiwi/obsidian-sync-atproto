import { beforeEach, describe, expect, test } from "vitest";
import { UserError } from "../../../src/core/app/model.js";
import { FakeModel } from "../../ui/fake-model.js";
import { NOON, version } from "../../ui/history-kit.js";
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
  model.deleted = [
    version({ commit: "c9", file: "f9", path: "Été.md", device: "Phone" }),
    version({ commit: "c5", file: "f5", path: "Été.md" }),
  ];
  model.versions = [
    version({ commit: "c3", kind: "deleted", hash: null }),
    version({ commit: "c2" }),
  ];
});

describe("restore", () => {
  test("the last deleted file of a path comes back, however its accents are typed", async () => {
    const answer = await cli.run("restore", {
      path: "Été.md".normalize("NFD"),
    });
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
      expect(await cli.run("restore", { path, version: id })).toMatchObject({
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
    expect(await cli.run("restore", parameters)).toEqual(refusal(code));
    expect(model.calls).toEqual([]);
  });

  test("passes on the reason that the user would read", async () => {
    model.fail("restore", new UserError("The content is lost.", "other"));
    expect(await cli.run("restore", { path: "Été.md" })).toEqual({
      ok: false,
      error: { code: "other", message: "The content is lost." },
    });
  });
});
