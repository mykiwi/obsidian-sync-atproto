// @vitest-environment happy-dom
import { Component } from "obsidian";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { MAX_TEXT } from "../../src/core/merge/text.js";
import { renderContent, renderDiff } from "../../src/obsidian/ui/diff.js";
import { button, buttons, bytes, texts } from "./history-kit.js";

/**
 * Number some lines.
 */
function lines(count: number, prefix = "line"): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`);
}

describe("differences", () => {
  let el: HTMLElement;
  let owner: Component;

  beforeEach(() => {
    el = document.body.createDiv();
    owner = new Component();
    owner.load();
  });

  afterEach(() => {
    owner.unload();
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  /**
   * Compare two contents of the same path.
   */
  function compare(
    before: string | Uint8Array,
    after: string | Uint8Array,
    path = "Note.md",
  ): void {
    const side = (label: string, content: string | Uint8Array) => ({
      label,
      path,
      bytes: typeof content === "string" ? bytes(content) : content,
    });
    renderDiff(el, side("Old", before), side("New", after), owner);
  }

  /**
   * List the rows, with their sign.
   */
  function rows(): string[] {
    return texts(el, ".atproto-diff-line");
  }

  test("a changed line is shown removed then added, with its context", () => {
    compare("a\nthe red cat\nb\n", "a\nthe blue cat\nb\n");
    expect(rows()).toEqual(["a", "\u2212the red cat", "+the blue cat", "b"]);
    expect(texts(el, "del")).toEqual(["the red cat"]);
    expect(texts(el, "ins")).toEqual(["the blue cat"]);
    expect(texts(el, ".atproto-diff-legend > *")).toEqual([
      "\u2212 Old (1 line)",
      "+ New (1 line)",
    ]);
  });

  test("only the words that changed are highlighted", () => {
    compare("the red cat sleeps", "the blue cat sleeps");
    expect(texts(el, ".atproto-diff-word")).toEqual(["red", "blue"]);
  });

  test("a line that has nothing in common is not highlighted", () => {
    compare("alpha beta gamma", "one two three");
    expect(rows()).toEqual(["\u2212alpha beta gamma", "+one two three"]);
    expect(texts(el, ".atproto-diff-word")).toEqual([]);
  });

  test("words are highlighted on the right line of a changed block", () => {
    compare("one two\nthree four five\n", "one two six\nthree five\n");
    expect(rows()).toEqual([
      "\u2212one two",
      "\u2212three four five",
      "+one two six",
      "+three five",
    ]);
  });

  test("a long unchanged run is folded, and a click shows it", () => {
    const text = lines(50);
    compare(
      ["first", ...text, "last"].join("\n"),
      ["FIRST", ...text, "LAST"].join("\n"),
    );
    expect(rows()).toEqual([
      "\u2212first",
      "+FIRST",
      "line 1",
      "line 2",
      "line 3",
      "line 48",
      "line 49",
      "line 50",
      "\u2212last",
      "+LAST",
    ]);
    button(el, "Show 44 unchanged lines").click();
    expect(buttons(el)).toEqual([]);
    expect(rows().slice(2, -2)).toEqual(text);
  });

  test("the text before the first difference and after the last is folded", () => {
    const text = [...lines(20), "x", ...lines(20, "end")];
    compare(text.join("\n"), text.join("\n").replace("x", "y"));
    expect(buttons(el)).toEqual([
      "Show 17 unchanged lines",
      "Show 17 unchanged lines",
    ]);
    expect(rows()).toEqual([
      "line 18",
      "line 19",
      "line 20",
      "\u2212x",
      "+y",
      "end 1",
      "end 2",
      "end 3",
    ]);
  });

  test("a fold is not worth two lines", () => {
    const text = lines(8);
    compare(["a", ...text, "b"].join("\n"), ["c", ...text, "d"].join("\n"));
    expect(buttons(el)).toEqual([]);
    expect(rows()).toHaveLength(12);
  });

  test("a line inserted at the top keeps the context below", () => {
    const text = lines(20);
    compare(text.join("\n"), ["new", ...text].join("\n"));
    expect(rows()).toEqual(["+new", "line 1", "line 2", "line 3"]);
    expect(buttons(el)).toEqual(["Show 17 unchanged lines"]);
  });

  test("a huge difference is shown page by page, without losing a line", () => {
    compare("", lines(1200).join("\n"));
    expect(rows()).toHaveLength(500);
    button(el, "Show more").click();
    expect(rows()).toHaveLength(1000);
    button(el, "Show more").click();
    expect(rows()).toEqual(lines(1200).map((line) => `+${line}`));
    expect(buttons(el)).toEqual([]);
  });

  test("a very long line is shown by its two ends", () => {
    compare("", `start${"x".repeat(5000)}end`);
    const [row] = rows();
    expect(row).toMatch(/^\+startx+ \u2026 4,008 characters \u2026 x+end$/);
    expect(row!.length).toBeLessThan(1100);
  });

  test("HTML in a note stays a text", () => {
    compare("", "<img src=x onerror=alert(1)>");
    expect(rows()).toEqual(["+<img src=x onerror=alert(1)>"]);
    expect(el.querySelector("img")).toBeNull();
  });

  test("identical contents say so", () => {
    compare("same", "same");
    expect(el.textContent).toBe("The contents are identical.");
  });

  test("a change of line endings alone is named", () => {
    compare("a\nb\n", "a\r\nb\r\n");
    expect(el.textContent).toBe("Only the line endings differ.");
  });

  test("a binary file shows only the sizes", () => {
    compare(new Uint8Array(10), new Uint8Array(2048), "Song.mp3");
    expect(el.textContent).toContain("they are not text");
    expect(texts(el, ".atproto-diff-side-title")).toEqual([
      "Old, 10 B",
      "New, 2 KB",
    ]);
  });

  test("a text over the limit is not compared", () => {
    compare("small", new Uint8Array(MAX_TEXT + 1).fill(97));
    expect(el.textContent).toContain("too large to compare line by line");
    expect(rows()).toEqual([]);
  });

  test("images are shown side by side, and freed with their owner", () => {
    const create = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValueOnce("blob:1")
      .mockReturnValueOnce("blob:2");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockReturnValue();
    compare(new Uint8Array(1), new Uint8Array(2), "Folder/Photo.PNG");
    const images = Array.from(el.querySelectorAll("img"));
    expect(images.map((image) => image.getAttribute("src"))).toEqual([
      "blob:1",
      "blob:2",
    ]);
    expect(images.map((image) => image.alt)).toEqual([
      "Old: Photo.PNG",
      "New: Photo.PNG",
    ]);
    expect((create.mock.calls[0]![0] as Blob).type).toBe("image/png");
    expect(revoke).not.toHaveBeenCalled();
    owner.unload();
    expect(revoke.mock.calls.flat().sort()).toEqual(["blob:1", "blob:2"]);
  });

  test("an image that the device cannot decode is replaced by a text", () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:1");
    renderContent(
      el,
      { label: "This version", path: "a.png", bytes: new Uint8Array(1) },
      owner,
    );
    el.querySelector("img")!.dispatchEvent(new Event("error"));
    expect(el.querySelector("img")).toBeNull();
    expect(el.textContent).toBe("This image cannot be displayed.");
  });
});

describe("content", () => {
  /**
   * Show a content in a new element.
   */
  function show(path: string, content: Uint8Array): HTMLElement {
    const el = document.body.createDiv();
    renderContent(
      el,
      { label: "This version", path, bytes: content },
      new Component(),
    );
    return el;
  }

  afterEach(() => document.body.replaceChildren());

  test("a note is shown as its source", () => {
    const el = show("Note.md", bytes("# Title\n<b>bold</b>\n"));
    expect(el.querySelector("pre")!.textContent).toBe("# Title\n<b>bold</b>\n");
    expect(el.querySelector("b")).toBeNull();
  });

  test("a long note is shown page by page, without losing a character", () => {
    const text = lines(30_000).join("\n");
    const el = show("Note.md", bytes(text));
    const pre = el.querySelector("pre")!;
    expect(pre.textContent.length).toBeLessThan(100_100);
    while (el.querySelector("button")) {
      button(el, "Show more").click();
    }
    expect(pre.textContent).toBe(text);
  });

  test("a page never cuts an emoji in two", () => {
    const text = `a${"\u{1F600}".repeat(60_000)}`;
    const el = show("Note.md", bytes(text));
    const [first] = texts(el, "pre > span");
    expect(first).toHaveLength(99_999);
    button(el, "Show more").click();
    expect(el.querySelector("pre")!.textContent).toBe(text);
  });

  test("an empty file, a binary file and a large text say what they are", () => {
    expect(show("Note.md", new Uint8Array()).textContent).toBe(
      "This file is empty.",
    );
    expect(show("Song.mp3", new Uint8Array(3)).textContent).toBe(
      "This file is not text and cannot be shown (3 B).",
    );
    expect(
      show("Note.md", new Uint8Array(3 * 1024 * 1024).fill(97)).textContent,
    ).toBe("This file is too large to be shown (3 MB).");
  });
});
