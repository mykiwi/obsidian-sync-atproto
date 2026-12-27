import { beforeEach, describe, expect, test } from "vitest";
import {
  deletedFiles,
  fileAt,
  fileHistory,
  openConflicts,
  vaultHistory,
} from "../../src/core/history/view.js";
import { Clock, Device, settle } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import { seedKeyring } from "../helpers/seed.js";

/**
 * The first device.
 */
let laptop: Device;

/**
 * The second device.
 */
let phone: Device;

beforeEach(async () => {
  const clock = new Clock();
  const server = new FakeServer({ now: clock.now });
  await seedKeyring(server);
  laptop = await Device.start(server, clock, { name: "Laptop", seed: 1 });
  phone = await Device.start(server, clock, { name: "Phone", seed: 2 });
  laptop.vault.put("other.md", "stays");
});

describe("history screens", () => {
  test("a file shows every version, renames included, with its device", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    phone.vault.put("a.md", "one two");
    await settle([phone, laptop]);
    laptop.vault.rename("a.md", "b.md");
    await settle([laptop, phone]);
    const { journal } = phone.engine.state;
    const file = fileAt(journal, "b.md")!;
    expect(
      fileHistory(journal, file).map(
        ({ kind, device, path, oldPath, size, sizeDelta }) => ({
          kind,
          device,
          path,
          oldPath,
          size,
          sizeDelta,
        }),
      ),
    ).toEqual([
      {
        kind: "renamed",
        device: "Laptop",
        path: "b.md",
        oldPath: "a.md",
        size: 7,
        sizeDelta: 0,
      },
      {
        kind: "modified",
        device: "Phone",
        path: "a.md",
        oldPath: undefined,
        size: 7,
        sizeDelta: 4,
      },
      {
        kind: "created",
        device: "Laptop",
        path: "a.md",
        oldPath: undefined,
        size: 3,
        sizeDelta: 3,
      },
    ]);
    expect(fileAt(journal, "a.md")).toBeNull();
  });

  test("a deleted file is listed with its last content, and leaves once restored", async () => {
    laptop.vault.put("a.md", "one");
    await settle([laptop, phone]);
    laptop.vault.put("a.md", "last");
    await laptop.sync();
    laptop.vault.delete("a.md");
    await settle([laptop, phone]);
    const [gone, ...others] = deletedFiles(phone.engine.state.journal);
    expect(others).toEqual([]);
    expect(gone).toMatchObject({ path: "a.md", size: 4, device: "Laptop" });
    await phone.engine.request({
      kind: "restore",
      file: gone!.file,
      commit: gone!.commit,
    });
    await settle([phone, laptop]);
    expect(laptop.vault.text("a.md")).toBe("last");
    expect(deletedFiles(laptop.engine.state.journal)).toEqual([]);
    expect(fileHistory(laptop.engine.state.journal, gone!.file)[0]!.kind).toBe(
      "restored",
    );
  });

  test("a conflict is open until its copy changes", async () => {
    laptop.vault.put("a.md", "line\n");
    await settle([laptop, phone]);
    laptop.vault.put("a.md", "laptop\n");
    phone.vault.put("a.md", "phone\n");
    await settle([laptop, phone]);
    const [conflict, ...others] = openConflicts(laptop.engine.state.journal);
    expect(others).toEqual([]);
    expect(conflict!.originalPath).toBe("a.md");
    expect(laptop.vault.text(conflict!.copyPath)).toBe("laptop\n");
    laptop.vault.put(conflict!.copyPath, "laptop, reviewed\n");
    await settle([laptop, phone]);
    expect(openConflicts(phone.engine.state.journal)).toEqual([]);
  });

  test("the vault journal lists the commits by page, the most recent first", async () => {
    for (let i = 0; i < 5; i++) {
      laptop.vault.put("a.md", `version ${i}`);
      await laptop.sync();
    }
    const { journal } = laptop.engine.state;
    const first = vaultHistory(journal, 3);
    const second = vaultHistory(journal, 3, first[2]!.commit);
    const times = [...first, ...second].map(({ at }) => at);
    expect(times).toHaveLength(5);
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(second[1]!.versions.map(({ path }) => path)).toEqual([
      "a.md",
      "other.md",
    ]);
  });
});
