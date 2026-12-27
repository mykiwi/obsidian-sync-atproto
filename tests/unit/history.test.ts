import { describe, expect, test } from "vitest";
import { text } from "../../src/core/crypto/bytes.js";
import { FileGraph } from "../../src/core/history/graph.js";
import {
  mergeHeads,
  mergeStates,
  NeedsContent,
} from "../../src/core/history/merge.js";
import { hashOf, keyAt, Story } from "../helpers/story.js";

/**
 * A note whose lines are far enough from each other to be merged apart.
 */
const LINES = ["one", "", "two", "", "three", "", "four", "", "five", ""];

/**
 * Get the note with some lines replaced.
 *
 * @param changes The new text of each modified line, `null` to remove it.
 * @returns The text of the note.
 */
function note(changes: Record<string, string | null> = {}): string {
  return LINES.map((line) => (line in changes ? changes[line]! : line))
    .filter((line) => line !== null)
    .join("\n");
}

/**
 * Merge the heads of a story, and give what a reader would see.
 *
 * @param story The history to merge.
 * @returns The path, the text, and the times of the versions worth a copy.
 */
function merged(story: Story): {
  path: string;
  content: string | null;
  losers: number[];
} {
  const graph = story.graph();
  const { state, losers } = mergeHeads(graph, graph.groups(), story.contents);
  return {
    path: state.path,
    content:
      state.hash === null
        ? null
        : (state.text ?? text(story.contents.get(state.hash)!)),
    losers: losers.map(({ id }) => parseInt(id.slice(0, 12), 16)),
  };
}

/**
 * Get the times of the heads of a story, twins counted once.
 *
 * @param story The history to read.
 * @returns The times, in order.
 */
function headsOf(story: Story): number[] {
  return story
    .graph()
    .heads()
    .map(({ id }) => parseInt(id.slice(0, 12), 16));
}

describe("the versions of a file", () => {
  test("a version that nobody replaced is a head", () => {
    const story = new Story()
      .tell(1, { content: "a" })
      .tell(2, { after: [1], content: "b" })
      .tell(3, { after: [1], content: "c" });
    expect(headsOf(story)).toEqual([2, 3]);
  });

  test("a version that cites every head is the only one left", () => {
    const story = new Story()
      .tell(1, { content: "a" })
      .tell(2, { after: [1], content: "b" })
      .tell(3, { after: [1], content: "c" })
      .tell(4, { after: [2, 3], content: "d" });
    expect(headsOf(story)).toEqual([4]);
  });

  test("the order of reception changes nothing", () => {
    const story = new Story()
      .tell(1, { content: "a" })
      .tell(2, { after: [1], content: "b" })
      .tell(3, { after: [1], content: "c" })
      .tell(4, { after: [2, 3], content: "d" })
      .tell(5, { after: [2, 3], content: "d" });
    const reversed = new FileGraph([...story.versions].reverse());
    expect([...reversed.nodes]).toEqual([...story.graph().nodes]);
  });

  test("two versions with the same state and the same parents are one", () => {
    const story = new Story()
      .tell(1, { content: "a" })
      .tell(2, { after: [1], content: "b" })
      .tell(3, { after: [1], content: "b" });
    expect(headsOf(story)).toEqual([2]);
    expect(story.node(3).id).toBe(keyAt(2));
  });

  test("replacing one twin replaces the other one", () => {
    const story = new Story()
      .tell(1, { content: "a" })
      .tell(2, { after: [1], content: "b" })
      .tell(3, { after: [1], content: "b" })
      .tell(4, { after: [3], content: "c" });
    expect(headsOf(story)).toEqual([4]);
  });

  test("versions that cite different twins are twins themselves", () => {
    const story = new Story()
      .tell(1, { content: "a" })
      .tell(2, { after: [1], content: "b" })
      .tell(3, { after: [1], content: "b" })
      .tell(4, { after: [2], content: "c" })
      .tell(5, { after: [3], content: "c" });
    expect(headsOf(story)).toEqual([4]);
  });

  test("the same content at another path is another version", () => {
    const story = new Story()
      .tell(1, { content: "a" })
      .tell(2, { after: [1], content: "b" })
      .tell(3, { after: [1], content: "b", path: "other.md" });
    expect(headsOf(story)).toEqual([2, 3]);
  });

  test("the same state from other parents is another version to replace", () => {
    const story = new Story()
      .tell(1, { content: "a" })
      .tell(2, { after: [1], content: "b" })
      .tell(3, { after: [2], content: "c" })
      .tell(4, { after: [1], content: "c" });
    expect(headsOf(story)).toEqual([3, 4]);
    expect(story.graph().groups()).toHaveLength(1);
  });

  test("two different merges of the same versions are not merged: the last one wins", () => {
    const story = new Story()
      .tell(1, { content: "a" })
      .tell(2, { after: [1], content: "b" })
      .tell(3, { after: [1], content: "c" })
      .tell(4, { after: [2, 3], content: "old", more: { origin: "merge" } })
      .tell(5, { after: [2, 3], content: "new", more: { origin: "merge" } });
    const groups = story.graph().groups();
    expect(groups.map(({ state }) => state.hash)).toEqual([hashOf("new")]);
    expect(headsOf(story)).toEqual([4, 5]);
  });

  test("two different edits of the same versions still have to be merged", () => {
    const story = new Story()
      .tell(1, { content: "a" })
      .tell(2, { after: [1], content: "b" })
      .tell(3, { after: [1], content: "c" })
      .tell(4, { after: [2, 3], content: "old", more: { origin: "merge" } })
      .tell(5, { after: [2, 3], content: "new", more: { origin: "edit" } });
    expect(story.graph().groups()).toHaveLength(2);
  });
});

describe("a missing parent", () => {
  /**
   * Tell a history whose first version never arrived.
   *
   * @returns The story, with two versions that cite the missing one.
   */
  const broken = (): Story =>
    new Story()
      .tell(2, { after: [1], content: "b" })
      .tell(3, { after: [1], content: "c" });

  test("makes the history incomplete", () => {
    expect(broken().graph().gaps()).toEqual([keyAt(1)]);
  });

  test("is reported even when a later version replaces the one that cites it", () => {
    const story = new Story()
      .tell(2, { after: [1], content: "b" })
      .tell(3, { after: [2], content: "c" });
    expect(story.graph().gaps()).toEqual([keyAt(1)]);
  });

  test("stops counting once a version replaces the heads and cites it", () => {
    const story = broken().tell(4, { after: [1, 2, 3], content: "c" });
    expect(story.graph().gaps()).toEqual([]);
  });

  test("still counts when only one of the versions that cite it was replaced", () => {
    const story = broken().tell(4, { after: [1, 2], content: "c" });
    expect(story.graph().gaps()).toEqual([keyAt(1)]);
  });

  test("counts again when another version that cites it arrives late", () => {
    const story = broken()
      .tell(4, { after: [1, 2, 3], content: "c" })
      .tell(5, { after: [1], content: "late" });
    expect(story.graph().gaps()).toEqual([keyAt(1)]);
  });

  test("is not looked for on the word of a version that was refused", () => {
    const story = new Story()
      .tell(2, { content: "a" })
      .tell(3, { after: [1], content: "b", more: { refused: "bad path" } });
    expect(story.graph().gaps()).toEqual([]);
  });
});

describe("the merge of two states", () => {
  /**
   * The common state of every case.
   */
  const base = { path: "note.md", hash: hashOf("base") };

  /**
   * The file as a device deleted it.
   */
  const gone = { path: "note.md", hash: null };

  test("two deletions stay a deletion", () => {
    expect(mergeStates(gone, gone, base, new Map()).state.hash).toBeNull();
  });

  test("a deletion wins over a file that did not change, on both sides", () => {
    expect(mergeStates(gone, base, base, new Map()).state.hash).toBeNull();
    expect(mergeStates(base, gone, base, new Map()).state.hash).toBeNull();
  });

  test("a modification wins over a deletion, on both sides", () => {
    const edited = { path: "note.md", hash: hashOf("edited") };
    for (const [older, newer] of [
      [gone, edited],
      [edited, gone],
    ] as const) {
      expect(mergeStates(older, newer, base, new Map())).toEqual({
        state: edited,
        conflict: false,
      });
    }
  });

  test("a rename wins over a deletion, on both sides", () => {
    const renamed = { ...base, path: "renamed.md" };
    for (const [older, newer] of [
      [gone, renamed],
      [renamed, gone],
    ] as const) {
      expect(mergeStates(older, newer, base, new Map())).toEqual({
        state: renamed,
        conflict: false,
      });
    }
  });

  test("a deletion that knew another path does not take the path of the living file", () => {
    const moved = { path: "moved.md", hash: null };
    const edited = { path: "note.md", hash: hashOf("edited") };
    expect(mergeStates(edited, moved, base, new Map()).state).toEqual(edited);
  });

  test("a living file wins over a deletion without a common version", () => {
    expect(mergeStates(base, gone, null, new Map()).state).toEqual(base);
    expect(mergeStates(gone, base, null, new Map()).state).toEqual(base);
  });

  test("a rename and a modification are both kept", () => {
    const renamed = { ...base, path: "renamed.md" };
    const edited = { ...base, hash: hashOf("edited") };
    const both = { path: "renamed.md", hash: hashOf("edited") };
    expect(mergeStates(renamed, edited, base, new Map())).toEqual({
      state: both,
      conflict: false,
    });
    expect(mergeStates(edited, renamed, base, new Map())).toEqual({
      state: both,
      conflict: false,
    });
  });

  test("the most recent of two renames wins, without a conflict", () => {
    const first = { ...base, path: "first.md" };
    const last = { ...base, path: "last.md" };
    expect(mergeStates(first, last, base, new Map())).toEqual({
      state: last,
      conflict: false,
    });
  });

  test("the most recent path wins without a common version", () => {
    const first = { ...base, path: "first.md" };
    const last = { ...base, path: "last.md" };
    expect(mergeStates(first, last, null, new Map()).state.path).toBe(
      "last.md",
    );
  });

  test("the same content on both sides is not a conflict", () => {
    const same = { path: "note.md", hash: hashOf("same") };
    expect(mergeStates(same, same, null, new Map()).conflict).toBe(false);
  });

  test("two contents without a common version are a conflict that the last one wins", () => {
    const older = { path: "note.md", hash: hashOf("older") };
    const newer = { path: "note.md", hash: hashOf("newer") };
    expect(mergeStates(older, newer, null, new Map())).toEqual({
      state: newer,
      conflict: true,
    });
  });

  test("two binary contents are a conflict that the last one wins, without reading them", () => {
    const image = { path: "photo.png", hash: hashOf("base") };
    const older = { path: "photo.png", hash: hashOf("older") };
    const newer = { path: "photo.png", hash: hashOf("newer") };
    expect(mergeStates(older, newer, image, new Map())).toEqual({
      state: newer,
      conflict: true,
    });
  });

  test("texts that are not loaded are asked for, and nothing else", () => {
    const older = { path: "note.md", hash: hashOf("older") };
    const newer = { path: "note.md", hash: hashOf("newer") };
    const contents = new Map([[older.hash, new Uint8Array(1)]]);
    let asked: string[] = [];
    try {
      mergeStates(older, newer, base, contents);
    } catch (error) {
      asked = (error as NeedsContent).hashes;
    }
    expect(asked.sort()).toEqual([base.hash, newer.hash].sort());
  });

  test("a common version that nobody has anymore makes a conflict", () => {
    const story = new Story()
      .tell(1, { content: note() })
      .tell(2, { after: [1], content: note({ one: "ONE" }) })
      .tell(3, { after: [1], content: note({ five: "FIVE" }) });
    story.contents.set(hashOf(note()), null);
    expect(merged(story)).toEqual({
      path: "note.md",
      content: note({ five: "FIVE" }),
      losers: [2],
    });
  });
});

describe("the common version", () => {
  test("is the closest ancestor, not the first version", () => {
    // Seen from the first version, the line removed since would look modified.
    const story = new Story()
      .tell(1, { content: note() })
      .tell(2, { after: [1], content: note({ one: "ONE" }) })
      .tell(3, { after: [2], content: note({ one: null }) })
      .tell(4, { after: [2], content: note({ one: "ONE", five: "FIVE" }) });
    expect(merged(story)).toEqual({
      path: "note.md",
      content: note({ one: null, five: "FIVE" }),
      losers: [],
    });
  });

  test("is found through twins", () => {
    const story = new Story()
      .tell(1, { content: note() })
      .tell(2, { after: [1], content: note({ one: "ONE" }) })
      .tell(3, { after: [1], content: note({ one: "ONE" }) })
      .tell(4, { after: [2], content: note({ one: null }) })
      .tell(5, { after: [3], content: note({ one: "ONE", five: "FIVE" }) });
    expect(merged(story)).toEqual({
      path: "note.md",
      content: note({ one: null, five: "FIVE" }),
      losers: [],
    });
  });

  test("of a crossed history has what both ancestors brought", () => {
    // Each device merged the two versions with a modification of its own.
    // The lines that the first one then removes must not come back.
    const story = new Story()
      .tell(1, { content: note() })
      .tell(2, { after: [1], content: note({ one: "ONE" }) })
      .tell(3, { after: [1], content: note({ five: "FIVE" }) })
      .tell(4, {
        after: [2, 3],
        content: note({ one: "ONE", five: "FIVE", two: "TWO" }),
      })
      .tell(5, {
        after: [2, 3],
        content: note({ one: "ONE", five: "FIVE", four: "FOUR" }),
      })
      .tell(6, { after: [4], content: note({ one: null, five: null }) });
    expect(
      story
        .graph()
        .commonAncestors(
          story.graph().ancestors(keyAt(5)),
          story.graph().ancestors(keyAt(6)),
        )
        .map(({ id }) => id),
    ).toEqual([keyAt(2), keyAt(3)]);
    expect(merged(story)).toEqual({
      path: "note.md",
      content: note({ one: null, five: null, four: "FOUR" }),
      losers: [],
    });
  });

  test("of a crossed history whose ancestors conflict keeps the last of them", () => {
    const story = new Story()
      .tell(1, { content: note() })
      .tell(2, { after: [1], content: note({ three: "left" }) })
      .tell(3, { after: [1], content: note({ three: "right" }) })
      .tell(4, { after: [2, 3], content: note({ three: "left", one: "ONE" }) })
      .tell(5, {
        after: [2, 3],
        content: note({ three: "right", five: "FIVE" }),
      });
    expect(merged(story)).toEqual({
      path: "note.md",
      content: note({ three: "left", one: "ONE", five: "FIVE" }),
      losers: [],
    });
  });

  test("counts the ancestors of every head that has the same state", () => {
    // Versions 4 and 5 say the same thing. Only 4 comes from 2, like 3.
    const story = new Story()
      .tell(1, { content: note() })
      .tell(2, { after: [1], content: note({ one: "ONE" }) })
      .tell(3, { after: [2], content: note({ one: "ONE", five: "FIVE" }) })
      .tell(4, { after: [2], content: note({ one: "one more" }) })
      .tell(5, { after: [1], content: note({ one: "one more" }) });
    expect(story.graph().groups()).toHaveLength(2);
    expect(merged(story)).toEqual({
      path: "note.md",
      content: note({ one: "one more", five: "FIVE" }),
      losers: [],
    });
  });
});

describe("the merge of the heads", () => {
  test("modifications of different lines are all kept", () => {
    const story = new Story()
      .tell(1, { content: note() })
      .tell(2, { after: [1], content: note({ one: "ONE" }) })
      .tell(3, { after: [1], content: note({ five: "FIVE" }) });
    expect(merged(story)).toEqual({
      path: "note.md",
      content: note({ one: "ONE", five: "FIVE" }),
      losers: [],
    });
  });

  test("the last version wins a conflict, and the other one is worth a copy", () => {
    const story = new Story()
      .tell(1, { content: note() })
      .tell(2, { after: [1], content: note({ one: "ONE", three: "left" }) })
      .tell(3, { after: [1], content: note({ three: "right" }) });
    expect(merged(story)).toEqual({
      path: "note.md",
      content: note({ one: "ONE", three: "right" }),
      losers: [2],
    });
  });

  test("three heads with different modifications give one file without a copy", () => {
    const story = new Story()
      .tell(1, { content: note() })
      .tell(2, { after: [1], content: note({ one: "ONE" }) })
      .tell(3, { after: [1], content: note({ three: "THREE" }) })
      .tell(4, { after: [1], content: note({ five: "FIVE" }) });
    expect(merged(story)).toEqual({
      path: "note.md",
      content: note({ one: "ONE", three: "THREE", five: "FIVE" }),
      losers: [],
    });
  });

  test("three heads that all conflict give a copy of each, except the last one", () => {
    const story = new Story()
      .tell(1, { content: note() })
      .tell(2, { after: [1], content: note({ three: "a" }) })
      .tell(3, { after: [1], content: note({ three: "b" }) })
      .tell(4, { after: [1], content: note({ three: "c" }) });
    expect(merged(story)).toEqual({
      path: "note.md",
      content: note({ three: "c" }),
      losers: [2, 3],
    });
  });

  test("three heads give a copy only of the one that lost something", () => {
    const story = new Story()
      .tell(1, { content: note() })
      .tell(2, { after: [1], content: note({ one: "ONE" }) })
      .tell(3, { after: [1], content: note({ three: "b" }) })
      .tell(4, { after: [1], content: note({ three: "c" }) });
    expect(merged(story)).toEqual({
      path: "note.md",
      content: note({ one: "ONE", three: "c" }),
      losers: [3],
    });
  });

  test("three images give two copies", () => {
    const path = "photo.png";
    const story = new Story()
      .tell(1, { path, content: "0" })
      .tell(2, { after: [1], path, content: "a" })
      .tell(3, { after: [1], path, content: "b" })
      .tell(4, { after: [1], path, content: "c" });
    expect(merged(story)).toEqual({ path, content: "c", losers: [2, 3] });
  });

  test("a deletion among three heads loses to the modifications, without a copy", () => {
    const story = new Story()
      .tell(1, { content: note() })
      .tell(2, { after: [1], content: null })
      .tell(3, { after: [1], content: note({ one: "ONE" }) })
      .tell(4, { after: [1], content: note({ five: "FIVE" }) });
    expect(merged(story)).toEqual({
      path: "note.md",
      content: note({ one: "ONE", five: "FIVE" }),
      losers: [],
    });
  });

  test("a deletion that comes after the modifications loses to both", () => {
    const story = new Story()
      .tell(1, { content: note() })
      .tell(2, { after: [1], content: note({ one: "ONE" }) })
      .tell(3, { after: [1], content: note({ five: "FIVE" }) })
      .tell(4, { after: [1], content: null });
    expect(merged(story)).toEqual({
      path: "note.md",
      content: note({ one: "ONE", five: "FIVE" }),
      losers: [],
    });
  });
});

describe("the dates of the frontmatter", () => {
  /**
   * Tell two modifications of the properties of a note.
   *
   * @param base The properties of the common version.
   * @param older The properties of the older version.
   * @param newer The properties of the newer version.
   * @returns The story.
   */
  const properties = (base: string, older: string, newer: string): Story => {
    const page = (lines: string): string => `---\n${lines}\n---\n\nbody\n`;
    return new Story()
      .tell(1, { content: page(base) })
      .tell(2, { after: [1], content: page(older) })
      .tell(3, { after: [1], content: page(newer) });
  };

  test.each([
    "modified",
    "updated",
    "date modified",
    "last modified",
    "mtime",
    "Modified",
  ])("two values of `%s` keep the last one, without a copy", (name) => {
    const story = properties(`${name}: 10`, `${name}: 20`, `${name}: 30`);
    expect(merged(story)).toEqual({
      path: "note.md",
      content: `---\n${name}: 30\n---\n\nbody\n`,
      losers: [],
    });
  });

  test("a date and a modification of the text are both kept", () => {
    const page = (date: number, one: string, five: string): string =>
      `---\ntitle: x\nmodified: ${date}\n---\n${note({ one, five })}`;
    const story = new Story()
      .tell(1, { content: page(10, "one", "five") })
      .tell(2, { after: [1], content: page(20, "ONE", "five") })
      .tell(3, { after: [1], content: page(30, "one", "FIVE") });
    expect(merged(story)).toEqual({
      path: "note.md",
      content: page(30, "ONE", "FIVE"),
      losers: [],
    });
  });

  test("two values of another property give a copy", () => {
    const story = properties("status: 10", "status: 20", "status: 30");
    expect(merged(story).losers).toEqual([2]);
  });

  test("a date inside another property gives a copy", () => {
    const story = properties(
      "book:\n  modified: 10",
      "book:\n  modified: 20",
      "book:\n  modified: 30",
    );
    expect(merged(story).losers).toEqual([2]);
  });

  test("a date lost together with another property gives a copy", () => {
    const story = properties(
      "modified: 10\nstatus: 10",
      "modified: 20\nstatus: 20",
      "modified: 30\nstatus: 30",
    );
    expect(merged(story).losers).toEqual([2]);
  });

  test("a line of the text that looks like a date gives a copy", () => {
    const page = (date: number): string =>
      `---\ntitle: x\n---\n\nmodified: ${date}\n`;
    const story = new Story()
      .tell(1, { content: page(10) })
      .tell(2, { after: [1], content: page(20) })
      .tell(3, { after: [1], content: page(30) });
    expect(merged(story).losers).toEqual([2]);
  });
});

describe("a canvas", () => {
  /**
   * The path of the canvas.
   */
  const path = "board.canvas";

  /**
   * Write a canvas the way Obsidian does, one node by line.
   *
   * @param nodes The text of each node.
   * @returns The JSON document.
   */
  const canvas = (nodes: Record<string, string>): string =>
    `{\n\t"nodes":[\n${Object.entries(nodes)
      .map(([id, value]) => `\t\t{"id":"${id}","text":"${value}"}`)
      .join(",\n")}\n\t],\n\t"edges":[]\n}`;

  /**
   * The nodes of the common version.
   */
  const nodes = { a: "a", b: "b", c: "c", d: "d", e: "e" };

  test("two nodes modified on two devices are both kept", () => {
    const story = new Story()
      .tell(1, { path, content: canvas(nodes) })
      .tell(2, { after: [1], path, content: canvas({ ...nodes, a: "left" }) })
      .tell(3, { after: [1], path, content: canvas({ ...nodes, e: "right" }) });
    expect(merged(story)).toEqual({
      path,
      content: canvas({ ...nodes, a: "left", e: "right" }),
      losers: [],
    });
  });

  test("a merge that is not valid JSON keeps the last version whole, and a copy", () => {
    // Both devices add a last node: two additions kept one after the other
    // would lack a comma.
    const left = canvas({ ...nodes, f: "left" });
    const right = canvas({ ...nodes, g: "right" });
    const story = new Story()
      .tell(1, { path, content: canvas(nodes) })
      .tell(2, { after: [1], path, content: left })
      .tell(3, { after: [1], path, content: right });
    const result = merged(story);
    expect(() => JSON.parse(result.content!) as unknown).not.toThrow();
    expect(result).toEqual({ path, content: right, losers: [2] });
  });
});
