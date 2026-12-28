import { beforeEach, describe, expect, test } from "vitest";
import { FakeModel } from "../ui/fake-model.js";
import { Cli, refusal } from "./kit.js";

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

describe("the numbers that the caller gives", () => {
  test.each(["0", "-1", "1.5", "1001", "many", "true", ""])(
    "refuse “%s” as a number of items",
    async (limit) => {
      for (const name of ["status", "history", "conflicts", "deleted"]) {
        expect(await cli.run(name, { limit })).toEqual(
          refusal("invalid-parameter"),
        );
      }
    },
  );

  test("refuses a wait that is not a number of seconds", async () => {
    expect(await cli.run("sync", { timeout: "soon" })).toEqual(
      refusal("invalid-parameter"),
    );
    expect(model.calls).toEqual([]);
  });
});
