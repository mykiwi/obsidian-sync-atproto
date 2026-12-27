import { beforeEach, describe, expect, test } from "vitest";
import type { IndexEntry } from "../../src/core/contracts.js";
import type { SyncContext } from "../../src/core/sync/context.js";
import {
  advanceTo,
  type CopyNaming,
  type FilePlan,
  type LiveFile,
  planCollision,
  planMerge,
  planTracked,
} from "../../src/core/sync/plan.js";
import { type Match, matchUntracked } from "../../src/core/sync/planner.js";
import type { DiskFile } from "../../src/core/sync/scan.js";
import { setMeta, type SyncState } from "../../src/core/sync/state.js";
import { Clock, Device, settle } from "../helpers/device.js";
import { FakeServer } from "../helpers/fake-remote.js";
import {
  changesOf,
  countRecords,
  fileAt,
  lastChange,
  race,
  textsOf,
} from "../helpers/scenes.js";
import { seedKeyring } from "../helpers/seed.js";
import { hashOf, keyAt, stateWith, Story } from "../helpers/story.js";

/**
 * The commit keys reserved for the versions to send.
 */
const KEYS = { local: keyAt(100), computed: keyAt(101) };

/**
 * Names that are easy to predict.
 */
const NAMING: CopyNaming = {
  copyId: (value) => hashOf(value).slice(0, 32),
  author: () => ({ at: Date.UTC(2026, 11, 27, 14, 32), device: "Phone" }),
  exists: () => false,
};

/**
 * Build the entry that a scan would give for some text.
 *
 * @param localPath Where the vault has the file.
 * @param content The text of the file.
 * @returns What a scan says of it.
 */
function onDisk(localPath: string, content: string): DiskFile {
  return {
    localPath,
    hash: hashOf(content),
    size: new TextEncoder().encode(content).length,
    mtime: 5_000,
  };
}

/**
 * Plan a tracked file.
 *
 * @param story The history of the file.
 * @param base The time of the version that the disk reflects.
 * @param disk The file on the disk, or `null` when it was deleted.
 * @param contentLost Whether the server lost the content.
 * @returns What to do.
 */
function track(
  story: Story,
  base: number,
  disk: DiskFile | null,
  contentLost = false,
): FilePlan {
  const { state, id } = story.node(base);
  const entry: IndexEntry = {
    file: story.file,
    path: state.path,
    localPath: state.path,
    base: id,
    hash: state.hash!,
    size: 1,
    mtime: 1_000,
  };
  return planTracked({
    entry,
    disk,
    path: disk?.localPath ?? state.path,
    graph: story.graph(),
    contentLost,
    keys: KEYS,
    contents: new Map(),
  });
}

/**
 * Get the version that the disk of a device goes to.
 *
 * @param story The history of the file, with a single state to go to.
 * @param base The time of the version that the disk reflects.
 * @returns The commit key, or `null` when the disk stays as it is.
 */
function advance(story: Story, base: number): string | null {
  const graph = story.graph();
  const [group, ...others] = graph.groups();
  expect(others).toEqual([]);
  return advanceTo(graph, group!, story.node(base))?.id ?? null;
}

/**
 * Tell a note that another device modified.
 *
 * @returns The story: `one` at 1, then `two` at 2.
 */
function twoVersions(): Story {
  return new Story()
    .tell(1, { content: "one" })
    .tell(2, { after: [1], content: "two" });
}

describe("a tracked file", () => {
  test("that already is at a later version takes it as its base, without a write", () => {
    const story = twoVersions().tell(3, { after: [2], content: "three" });
    const plan = track(story, 1, onDisk("note.md", "two"));
    expect(plan.local).toBeUndefined();
    expect(plan.adopt).toMatchObject({
      file: story.file,
      path: "note.md",
      base: keyAt(2),
      hash: hashOf("two"),
      mtime: 5_000,
    });
    // Read again from there, the file goes on to the last version.
    expect(advance(story, 2)).toBe(keyAt(3));
  });

  test("that was deleted here and elsewhere is forgotten, without a write", () => {
    const story = twoVersions().tell(3, { after: [2], content: null });
    const plan = track(story, 2, null);
    expect(plan.local).toBeUndefined();
    expect(plan.adopt).toBeNull();
  });

  test("that did not change anywhere needs nothing", () => {
    const plan = track(twoVersions(), 2, onDisk("note.md", "two"));
    expect(plan.local).toBeUndefined();
    expect(plan.adopt).toBeUndefined();
    expect(plan.graph.heads().map(({ id }) => id)).toEqual([keyAt(2)]);
  });

  test("whose content the server lost is sent again, in the same state", () => {
    const plan = track(twoVersions(), 2, onDisk("note.md", "two"), true);
    expect(plan.local).toMatchObject({
      parents: [keyAt(2)],
      path: "note.md",
      content: { hash: hashOf("two"), source: { kind: "disk" } },
    });
  });

  test("that did not change here goes to the version that descends from its base", () => {
    const story = twoVersions();
    const plan = track(story, 1, onDisk("note.md", "one"));
    expect(plan.local).toBeUndefined();
    expect(plan.adopt).toBeUndefined();
    expect(advance(story, 1)).toBe(keyAt(2));
  });

  test("that did not change here merges the heads that the others left", () => {
    const story = new Story()
      .tell(1, { content: "a\n\nb\n\nc\n" })
      .tell(2, { after: [1], content: "A\n\nb\n\nc\n" })
      .tell(3, { after: [1], content: "a\n\nb\n\nC\n" });
    const plan = track(story, 1, onDisk("note.md", "a\n\nb\n\nc\n"));
    expect(plan.local).toBeUndefined();
    const drafts = planMerge(story.file, plan.graph, story.contents, NAMING);
    expect(drafts).toMatchObject([
      {
        file: story.file,
        origin: "merge",
        parents: [keyAt(2), keyAt(3)],
        content: { source: { kind: "text", text: "A\n\nb\n\nC\n" } },
      },
    ]);
  });

  test("that only changed here is sent, from its base", () => {
    const plan = track(twoVersions(), 2, onDisk("note.md", "mine"));
    expect(plan.local).toMatchObject({
      file: twoVersions().file,
      parents: [keyAt(2)],
      path: "note.md",
      origin: "edit",
      content: { hash: hashOf("mine"), size: 4, source: { kind: "disk" } },
      entry: { base: KEYS.local, hash: hashOf("mine"), mtime: 5_000 },
    });
    expect(plan.graph.groups()).toHaveLength(1);
  });

  test("that was only renamed here is sent with the same content", () => {
    const plan = track(twoVersions(), 2, onDisk("dir/new.md", "two"));
    expect(plan.local).toMatchObject({
      parents: [keyAt(2)],
      path: "dir/new.md",
      content: { hash: hashOf("two") },
    });
  });

  test("that was only deleted here is sent as a deletion, from its base", () => {
    const plan = track(twoVersions(), 2, null);
    expect(plan.local).toMatchObject({
      parents: [keyAt(2)],
      path: "note.md",
      content: null,
      entry: null,
    });
  });

  test("that changed here replaces its base and the heads of the same state", () => {
    const story = new Story()
      .tell(1, { content: "one" })
      .tell(2, { after: [1], content: "two" })
      .tell(3, { after: [1], content: "tmp" })
      .tell(4, { after: [3], content: "two" });
    const plan = track(story, 2, onDisk("note.md", "mine"));
    expect(plan.local!.parents).toEqual([keyAt(2), keyAt(4)]);
    expect(plan.graph.groups()).toHaveLength(1);
  });

  test("that changed here and elsewhere is sent first, then merged", () => {
    const story = new Story()
      .tell(1, { content: "a\n\nb\n\nc\n" })
      .tell(2, { after: [1], content: "A\n\nb\n\nc\n" });
    const mine = "a\n\nb\n\nC\n";
    const plan = track(story, 1, onDisk("note.md", mine));
    expect(plan.local!.parents).toEqual([keyAt(1)]);
    const contents = new Map(story.contents).set(
      hashOf(mine),
      new TextEncoder().encode(mine),
    );
    expect(planMerge(story.file, plan.graph, contents, NAMING)).toMatchObject([
      {
        origin: "merge",
        parents: [keyAt(2), KEYS.local],
        content: { source: { kind: "text", text: "A\n\nb\n\nC\n" } },
      },
    ]);
  });

  test("never takes a head of the same state as its base", () => {
    const story = new Story()
      .tell(1, { content: "one" })
      .tell(2, { after: [1], content: "two" })
      .tell(3, { after: [1], content: "tmp" })
      .tell(4, { after: [3], content: "two" });
    const plan = track(story, 2, onDisk("note.md", "two"));
    expect(plan.adopt).toBeUndefined();
    expect(plan.local).toBeUndefined();
    expect(advance(story, 2)).toBeNull();
  });

  test("goes to the last of the equal heads that descend from its base", () => {
    const story = new Story()
      .tell(1, { content: "one" })
      .tell(2, { after: [1], content: "two" })
      .tell(3, { after: [1], content: "tmp" })
      .tell(4, { after: [2], content: "end" })
      .tell(5, { after: [2, 3], content: "end" })
      .tell(6, { after: [3], content: "end" });
    expect(advance(story, 2)).toBe(keyAt(5));
  });

  /**
   * Tell two versions of the merge code that disagree.
   *
   * @returns The story, with the results at 4 and 5.
   */
  const twoMerges = (): Story =>
    new Story()
      .tell(1, { content: "one" })
      .tell(2, { after: [1], content: "left" })
      .tell(3, { after: [1], content: "right" })
      .tell(4, { after: [2, 3], content: "old", more: { origin: "merge" } })
      .tell(5, { after: [2, 3], content: "new", more: { origin: "merge" } });

  test("goes from a merge to the later result of the same merge", () => {
    expect(advance(twoMerges(), 4)).toBe(keyAt(5));
    expect(advance(twoMerges(), 5)).toBeNull();
  });

  test("modified after two results of the same merge replaces both", () => {
    const plan = track(twoMerges(), 5, onDisk("note.md", "mine"));
    expect(plan.local!.parents).toEqual([keyAt(4), keyAt(5)]);
    expect(plan.graph.heads().map(({ id }) => id)).toEqual([KEYS.local]);
  });
});

/**
 * The identifiers of two files.
 */
const [FIRST, SECOND] = ["a1".repeat(16), "b2".repeat(16)];

/**
 * Find what local files are, given what was received.
 *
 * @param state The local state.
 * @param files The files on the disk that the index does not know.
 * @returns The matches, by path, in a short form.
 */
function match(
  state: SyncState,
  ...files: DiskFile[]
): Record<string, string | undefined> {
  const matches = matchUntracked(
    { state } as unknown as SyncContext,
    new Map(files.map((file) => [file.localPath, file])),
  );
  const show = (found: Match): string => {
    switch (found.kind) {
      case "adopt":
        return `adopt ${found.file} at ${parseInt(found.node.id.slice(0, 12), 16)}`;
      case "restore":
        return `restore ${found.file}`;
      case "keep-both":
        return `keep both with ${found.other}`;
      default:
        return found.kind;
    }
  };
  return Object.fromEntries(
    [...matches].map(([path, found]) => [path, show(found)]),
  );
}

describe("a file without an index entry, during a rebuild", () => {
  test("at the last version of a remote file is this file", async () => {
    const state = await stateWith(
      new Story(FIRST)
        .tell(1, { content: "one" })
        .tell(2, { after: [1], content: "two" }),
    );
    expect(match(state, onDisk("note.md", "two"))).toEqual({
      "note.md": `adopt ${FIRST} at 2`,
    });
  });

  test("at an old version of a remote file is this file, from that version", async () => {
    const state = await stateWith(
      new Story(FIRST)
        .tell(1, { content: "one" })
        .tell(2, { after: [1], content: "two" }),
    );
    expect(match(state, onDisk("note.md", "one"))).toEqual({
      "note.md": `adopt ${FIRST} at 1`,
    });
  });

  test("at the last of the old versions that fit starts from this one", async () => {
    const state = await stateWith(
      new Story(FIRST)
        .tell(1, { content: "one" })
        .tell(2, { after: [1], content: "two" })
        .tell(3, { after: [2], content: "one" })
        .tell(4, { after: [3], content: "end" }),
    );
    expect(match(state, onDisk("note.md", "one"))).toEqual({
      "note.md": `adopt ${FIRST} at 3`,
    });
  });

  test("that another device renamed or deleted since is this file", async () => {
    const state = await stateWith(
      new Story(FIRST)
        .tell(1, { content: "one" })
        .tell(2, { after: [1], path: "moved.md", content: "one" }),
      new Story(SECOND)
        .tell(3, { path: "gone.md", content: "bye" })
        .tell(4, { after: [3], path: "gone.md", content: null }),
    );
    expect(
      match(state, onDisk("note.md", "one"), onDisk("gone.md", "bye")),
    ).toEqual({
      "note.md": `adopt ${FIRST} at 1`,
      "gone.md": `adopt ${SECOND} at 3`,
    });
  });

  test("with an unknown content at the path of a remote file stays next to it", async () => {
    const state = await stateWith(new Story(FIRST).tell(1, { content: "one" }));
    expect(match(state, onDisk("note.md", "mine"))).toEqual({
      "note.md": `keep both with ${FIRST}`,
    });
  });

  test("with an unknown content at a free path is a new file", async () => {
    const state = await stateWith(new Story(FIRST).tell(1, { content: "one" }));
    expect(match(state, onDisk("other.md", "mine"))).toEqual({
      "other.md": "new",
    });
  });

  test("with a known content at a path that the file never had is a new file", async () => {
    const state = await stateWith(new Story(FIRST).tell(1, { content: "one" }));
    expect(match(state, onDisk("copy.md", "one"))).toEqual({
      "copy.md": "new",
    });
  });

  test("leaves a remote file to the local one that has its last version", async () => {
    const state = await stateWith(
      new Story(FIRST)
        .tell(1, { path: "a.md", content: "one" })
        .tell(2, { after: [1], path: "b.md", content: "one" }),
    );
    expect(match(state, onDisk("a.md", "one"), onDisk("b.md", "one"))).toEqual({
      "a.md": "new",
      "b.md": `adopt ${FIRST} at 2`,
    });
  });

  test("leaves alone a remote file that the index already has", async () => {
    const state = await stateWith(new Story(FIRST).tell(1, { content: "one" }));
    await state.save([
      {
        table: "index",
        key: FIRST,
        value: {
          file: FIRST,
          path: "note.md",
          base: keyAt(1),
          ...onDisk("moved.md", "one"),
        },
      },
    ]);
    expect(match(state, onDisk("note.md", "one"))).toEqual({
      "note.md": "new",
    });
  });
});

describe("a file without an index entry, in the normal cycle", () => {
  /**
   * Load a state whose first synchronization is over.
   *
   * @param stories The histories of the files.
   * @returns The state.
   */
  const settled = async (...stories: Story[]): Promise<SyncState> => {
    const state = await stateWith(...stories);
    await state.save([setMeta("firstDone", true)]);
    return state;
  };

  test("at the last version of a remote file is this file", async () => {
    const state = await settled(new Story(FIRST).tell(1, { content: "one" }));
    expect(match(state, onDisk("note.md", "one"))).toEqual({
      "note.md": `adopt ${FIRST} at 1`,
    });
  });

  test("that comes back from the trash is the deleted file again", async () => {
    const state = await settled(
      new Story(FIRST)
        .tell(1, { content: "one" })
        .tell(2, { after: [1], content: null }),
    );
    expect(match(state, onDisk("note.md", "one"))).toEqual({
      "note.md": `restore ${FIRST}`,
    });
  });

  test("with an older content of a deleted file is a new file", async () => {
    const state = await settled(
      new Story(FIRST)
        .tell(1, { content: "one" })
        .tell(2, { after: [1], content: "two" })
        .tell(3, { after: [2], content: null }),
    );
    expect(match(state, onDisk("note.md", "one"))).toEqual({
      "note.md": "new",
    });
  });

  test("only comes back as the last file that was deleted at this path", async () => {
    const state = await settled(
      new Story(FIRST)
        .tell(1, { content: "one" })
        .tell(2, { after: [1], content: null }),
      new Story(SECOND)
        .tell(3, { content: "two" })
        .tell(4, { after: [3], content: null }),
    );
    expect(match(state, onDisk("note.md", "one"))).toEqual({
      "note.md": "new",
    });
    expect(match(state, onDisk("note.md", "two"))).toEqual({
      "note.md": `restore ${SECOND}`,
    });
  });

  test("at an old version of a living file is a new file", async () => {
    const state = await settled(
      new Story(FIRST)
        .tell(1, { content: "one" })
        .tell(2, { after: [1], content: "two" }),
    );
    expect(match(state, onDisk("note.md", "one"))).toEqual({
      "note.md": "new",
    });
  });

  test("at a free path is a new file", async () => {
    const state = await settled(new Story(FIRST).tell(1, { content: "one" }));
    expect(match(state, onDisk("other.md", "mine"))).toEqual({
      "other.md": "new",
    });
  });
});

describe("two files at the same path", () => {
  /**
   * Describe a living file.
   *
   * @param file The file identifier.
   * @param first The time of its first version.
   * @param content The text of the file.
   * @returns The file, as the plan sees it.
   */
  const live = (file: string, first: number, content: string): LiveFile => ({
    file,
    state: { path: "daily.md", hash: hashOf(content) },
    first: keyAt(first),
    heads: [keyAt(first + 10)],
    content: { hash: hashOf(content), size: 1, source: { kind: "known" } },
  });

  test("with the same content leave the one that was created first", () => {
    const files = [live(FIRST, 2, "same"), live(SECOND, 1, "same")];
    expect(planCollision(files, NAMING)).toEqual([
      {
        file: FIRST,
        parents: [keyAt(12)],
        path: "daily.md",
        content: null,
        origin: "dedupe",
        counterpart: SECOND,
      },
    ]);
  });

  test("with two contents rename the one that was created last", () => {
    const files = [live(FIRST, 2, "late"), live(SECOND, 1, "early")];
    expect(planCollision(files, NAMING)).toEqual([
      {
        file: FIRST,
        parents: [keyAt(12)],
        path: `daily (conflict 2026-12-27 1432 Phone ${FIRST.slice(0, 4)}).md`,
        content: files[0]!.content,
        origin: "collision",
        counterpart: SECOND,
      },
    ]);
  });

  test("never plan a rename to the path that they share", () => {
    // The youngest file already has the name that a copy of it would get.
    const path = `daily (conflict 2026-12-27 1432 Phone ${FIRST.slice(0, 4)}).md`;
    const files = [live(FIRST, 2, "late"), live(SECOND, 1, "early")].map(
      (file) => ({ ...file, state: { ...file.state, path } }),
    );
    const plan = planCollision(files, NAMING);
    expect(plan).toHaveLength(1);
    expect(plan[0]!.path).not.toBe(path);
  });

  test("give the same plan whatever the order they are found in", () => {
    const files = [
      live(FIRST, 2, "late"),
      live(SECOND, 1, "early"),
      live("c3".repeat(16), 3, "early"),
    ];
    const plan = planCollision(files, NAMING);
    expect(plan.map(({ origin }) => origin)).toEqual(["collision", "dedupe"]);
    expect(planCollision([...files].reverse(), NAMING)).toEqual(plan);
  });
});

describe("on real devices", () => {
  /**
   * The time that every device shares.
   */
  let clock: Clock;

  /**
   * The server of the vault.
   */
  let server: FakeServer;

  /**
   * The device that has the first files.
   */
  let laptop: Device;

  /**
   * The device that joins it.
   */
  let phone: Device;

  beforeEach(async () => {
    clock = new Clock();
    server = new FakeServer({ now: clock.now });
    await seedKeyring(server);
    laptop = await Device.start(server, clock, { name: "Laptop", seed: 1 });
    phone = await Device.start(server, clock, { name: "Phone", seed: 2 });
  });

  /**
   * The name of the copy that the phone makes of its own note.
   */
  const COPY = /^daily \(conflict 2025-03-04 0506 Phone [0-9a-f]{4}\)\.md$/;

  /**
   * Prepare a vault with a note, and a phone that has another one there.
   */
  const joinWithAnotherNote = async (): Promise<void> => {
    laptop.vault.put("daily.md", "remote");
    await laptop.sync();
    phone.vault.put("daily.md", "local", Date.UTC(2025, 2, 4, 5, 6));
  };

  test("a joining device keeps its content in a copy named from its own date", async () => {
    await joinWithAnotherNote();
    const original = fileAt(laptop, "daily.md");
    await settle([phone, laptop]);
    const copy = phone.paths().find((path) => path !== "daily.md")!;
    expect(copy).toMatch(COPY);
    for (const device of [phone, laptop]) {
      expect(textsOf(device)).toEqual({
        "daily.md": "remote",
        [copy]: "local",
      });
      expect(fileAt(device, "daily.md")).toBe(original);
    }
    const file = fileAt(phone, copy);
    expect(copy).toContain(`${file.slice(0, 4)}).md`);
    expect(changesOf(laptop, file)).toMatchObject([
      { origin: "conflict-copy", counterpart: original, parents: [] },
    ]);
  });

  test("a joining device reports the copy that it made", async () => {
    await joinWithAnotherNote();
    const report = await phone.cycle();
    expect(report.conflicts).toEqual([expect.stringMatching(COPY)]);
  });

  test("the content of a joining device is on the server before its disk changes", async () => {
    await joinWithAnotherNote();
    const writes: number[] = [];
    phone.hook = ({ method, when }) => {
      if (when === "before" && ["move", "write", "remove"].includes(method)) {
        writes.push(server.writes);
        throw new Error("The application is killed.");
      }
    };
    await phone.cycle().catch(() => undefined);
    expect(writes).toHaveLength(1);
    expect(phone.vault.text("daily.md")).toBe("local");
    // Another device already gives it back.
    await laptop.sync();
    expect(Object.values(textsOf(laptop)).sort()).toEqual(["local", "remote"]);
  });

  test("a device that joins twice does not send its copy twice", async () => {
    await joinWithAnotherNote();
    phone.hook = ({ method, when }) => {
      if (when === "before" && method === "move") {
        throw new Error("The application is killed.");
      }
    };
    await phone.cycle().catch(() => undefined);
    phone.hook = undefined;
    const before = await countRecords(server);
    await phone.forget();
    await settle([phone, laptop]);
    expect(await countRecords(server)).toEqual(before);
    expect(Object.values(textsOf(phone)).sort()).toEqual(["local", "remote"]);
    expect(phone.vault.text("daily.md")).toBe("remote");
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });

  test("a note modified before it moved to its copy loses nothing", async () => {
    await joinWithAnotherNote();
    phone.hook = ({ method, when }) => {
      if (when === "before" && method === "move") {
        phone.vault.put("daily.md", "local, then more");
      }
    };
    await phone.cycle();
    phone.hook = undefined;
    await settle([phone, laptop]);
    const texts = Object.values(textsOf(phone));
    expect(texts).toContain("remote");
    expect(texts).toContain("local, then more");
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
  });

  test("the local content keeps the path when the server lost its last commits", async () => {
    await joinWithAnotherNote();
    await phone.store.write([setMeta("keepLocal", true)]);
    await phone.restart();
    await settle([phone, laptop]);
    for (const device of [phone, laptop]) {
      expect(device.vault.text("daily.md")).toBe("local");
      expect(Object.values(textsOf(device)).sort()).toEqual([
        "local",
        "remote",
      ]);
    }
  });

  test("a remote file that is not here is received", async () => {
    laptop.vault.put("dir/far.md", "far");
    await laptop.sync();
    expect((await phone.sync()).applied).toBe(1);
    expect(textsOf(phone)).toEqual({ "dir/far.md": "far" });
  });

  test("a file that comes back from the trash keeps its identity", async () => {
    laptop.vault.put("note.md", "one");
    laptop.vault.put("other.md", "stays");
    await settle([laptop, phone]);
    const file = fileAt(laptop, "note.md");
    laptop.vault.delete("note.md");
    await settle([laptop, phone]);
    expect(phone.paths()).toEqual(["other.md"]);
    laptop.vault.restore("note.md");
    await settle([laptop, phone]);
    expect(fileAt(phone, "note.md")).toBe(file);
    expect(lastChange(phone, file)).toMatchObject({
      origin: "restore",
      hash: hashOf("one"),
    });
  });

  test("the same note created on two devices stays one file, without touching a disk", async () => {
    await settle([laptop, phone]);
    laptop.vault.put("daily.md", "same", 1_000);
    phone.vault.put("daily.md", "same", 2_000);
    await race(laptop, phone);
    const reports = [await laptop.sync(), await phone.sync()];
    await settle([laptop, phone]);
    expect(reports.map(({ applied }) => applied)).toEqual([0, 0]);
    for (const [device, mtime] of [
      [laptop, 1_000],
      [phone, 2_000],
    ] as const) {
      expect(textsOf(device)).toEqual({ "daily.md": "same" });
      expect(device.vault.trash).toEqual([]);
      expect((await device.vault.stat("daily.md"))!.mtime).toBe(mtime);
    }
    expect(fileAt(laptop, "daily.md")).toBe(fileAt(phone, "daily.md"));
  });

  test("two notes created at the same path rename the last one, on both devices", async () => {
    await settle([laptop, phone]);
    laptop.vault.put("daily.md", "laptop");
    phone.vault.put("daily.md", "phone");
    // The phone writes its commit first: the laptop planned earlier, though.
    await race(laptop, phone);
    await settle([laptop, phone]);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    const copy = laptop.paths().find((path) => path !== "daily.md")!;
    expect(copy).toMatch(
      /^daily \(conflict 2026-01-15 0930 Phone [0-9a-f]{4}\)\.md$/,
    );
    expect(laptop.vault.text("daily.md")).toBe("laptop");
    expect(laptop.vault.text(copy)).toBe("phone");
    expect(lastChange(laptop, fileAt(laptop, copy))).toMatchObject({
      origin: "collision",
      counterpart: fileAt(laptop, "daily.md"),
    });
  });

  test("a note renamed to the path of an older one becomes its copy", async () => {
    laptop.vault.put("target.md", "older");
    await settle([laptop, phone]);
    laptop.vault.put("source.md", "younger");
    await settle([laptop, phone]);
    laptop.vault.rename("target.md", "daily.md");
    phone.vault.rename("source.md", "daily.md");
    await race(laptop, phone);
    await settle([laptop, phone]);
    expect(phone.vault.snapshot()).toEqual(laptop.vault.snapshot());
    expect(laptop.vault.text("daily.md")).toBe("older");
    expect(Object.values(textsOf(laptop)).sort()).toEqual(["older", "younger"]);
  });

  test("two names that differ by case are both kept, without a rename", async () => {
    await settle([laptop, phone]);
    laptop.vault.put("Daily.md", "upper");
    phone.vault.put("daily.md", "lower");
    await settle([laptop, phone]);
    for (const device of [laptop, phone]) {
      expect(textsOf(device)).toEqual({
        "Daily.md": "upper",
        "daily.md": "lower",
      });
    }
  });
});
