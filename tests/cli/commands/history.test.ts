import { beforeEach, describe, expect, test } from "vitest";
import { FakeModel } from "../../ui/fake-model.js";
import { NOON, version } from "../../ui/history-kit.js";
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

describe("history", () => {
  test("gives the versions of a file, with what restores them", async () => {
    model.versions = [
      version({ commit: "c3", oldPath: "Old.md", kind: "renamed" }),
      version({ commit: "c2" }),
      version({ commit: "c1", kind: "created" }),
    ];
    expect(await cli.run("history", { path: "Note.md", limit: "2" })).toEqual({
      ok: true,
      path: "Note.md",
      total: 3,
      items: [
        {
          version: "c3",
          path: "Note.md",
          oldPath: "Old.md",
          kind: "renamed",
          at: NOON_TEXT,
          device: "Laptop",
          size: 100,
        },
        expect.objectContaining({ version: "c2", kind: "modified" }),
      ],
    });
  });

  test("gives the entries of the vault, page by page", async () => {
    model.commits = ["k3", "k2", "k1"].map((commit) => ({
      commit,
      at: NOON,
      device: "Phone",
      versions: [version({ commit: `${commit}-file` })],
    }));
    const first = await cli.run("history", { limit: "2" });
    expect(first).toMatchObject({
      next: "k2",
      items: [
        {
          at: NOON_TEXT,
          device: "Phone",
          files: 1,
          changes: [{ version: "k3-file", path: "Note.md", kind: "modified" }],
        },
        {},
      ],
    });
    const last = await cli.run("history", { limit: "2", before: "k2" });
    expect(last).toMatchObject({ next: null });
    expect(last.items).toHaveLength(1);
  });

  test("does not list a thousand files for one entry", async () => {
    model.commits = [
      {
        commit: "k1",
        at: NOON,
        device: "Phone",
        versions: Array.from({ length: 1000 }, () => version()),
      },
    ];
    const [entry] = (await cli.run("history")).items as {
      files: number;
      changes: unknown[];
    }[];
    expect(entry!.files).toBe(1000);
    expect(entry!.changes).toHaveLength(50);
  });
});
