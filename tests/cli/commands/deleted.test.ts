import { beforeEach, describe, expect, test } from "vitest";
import { FakeModel } from "../../ui/fake-model.js";
import { version } from "../../ui/history-kit.js";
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
  model.deleted = [
    version({ commit: "c9", file: "f9", path: "Été.md", device: "Phone" }),
    version({ commit: "c5", file: "f5", path: "Été.md" }),
  ];
});

describe("deleted", () => {
  test("the deleted files say when, and by which device", async () => {
    expect(await cli.run("deleted", { limit: "1" })).toEqual({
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
});
