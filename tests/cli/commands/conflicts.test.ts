import { beforeEach, describe, expect, test } from "vitest";
import { FakeModel } from "../../ui/fake-model.js";
import { Cli, conflict } from "../kit.js";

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

describe("conflicts", () => {
  test("a conflict is told with the words that settle it", async () => {
    model.open = [
      conflict(),
      conflict({ originalPath: null, answer: "take-other" }),
    ];
    expect(await cli.run("conflicts")).toEqual({
      ok: true,
      total: 2,
      items: [
        { original: "Note.md", copy: "Note (conflict).md", answer: null },
        { original: null, copy: "Note (conflict).md", answer: "copy" },
      ],
    });
  });
});
