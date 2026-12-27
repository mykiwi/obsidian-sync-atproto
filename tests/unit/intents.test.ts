import { describe, expect, test } from "vitest";
import { Intents, frozenFiles } from "../../src/core/sync/intents.js";
import { hex } from "../../src/core/crypto/bytes.js";
import { sha256 } from "../../src/core/crypto/envelope.js";

describe("Intents", () => {
  test("an intent settles only on a matching hash", async () => {
    const intents = new Intents();
    const bytes = new TextEncoder().encode("hello");
    intents.mark("a.md", hex(await sha256(bytes)), "base");
    expect(intents.open("a.md")).toBe(true);
    expect(await intents.check("a.md", bytes)).toBe(true);
    expect(intents.open("a.md")).toBe(false);
  });

  test("a changed file stays open", async () => {
    const intents = new Intents();
    intents.mark("a.md", "expected", "base");
    expect(await intents.check("a.md", new TextEncoder().encode("other"))).toBe(
      false,
    );
    expect(intents.open("a.md")).toBe(true);
  });
});

describe("frozenFiles", () => {
  test("flags a version whose parent is missing", () => {
    expect(
      frozenFiles([{ file: "f1", parents: ["a", "missing"] }], new Set(["a"])),
    ).toEqual([{ file: "f1", reason: "missing-parent" }]);
  });
});
