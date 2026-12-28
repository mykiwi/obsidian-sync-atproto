import type { Component } from "obsidian";
import {
  diffLines,
  diffWords,
  type Hunk,
  type LineDiff,
} from "../../core/merge/merge3.js";
import { asText, MAX_TEXT } from "../../core/merge/text.js";
import { addButton, formatSize, plural } from "./common.js";
import { fileName } from "./history-parts.js";

/**
 * The largest content that is worth reading for a preview, in bytes.
 *
 * Above it, a phone could run out of memory.
 */
export const PREVIEW_LIMIT = 20 * 1024 * 1024;

/**
 * The unchanged lines shown around each difference.
 */
const CONTEXT = 3;

/**
 * The lines added to the screen at once, so that a phone stays responsive.
 */
const PAGE_LINES = 500;

/**
 * The characters of a content added to the screen at once.
 */
const PAGE_CHARACTERS = 100_000;

/**
 * The length from which a piece of line is shown by its two ends.
 */
const LONG_PIECE = 2000;

/**
 * The characters kept at each end of a long piece of line.
 */
const PIECE_END = 500;

/**
 * The largest changed block compared word by word, in characters.
 */
const WORD_LIMIT = 50_000;

/**
 * The work that the comparison of the lines can cost.
 *
 * This is a display: a coarse result now is better than a perfect one after
 * the screen froze.
 */
const LINE_BUDGET = 5_000_000;

/**
 * The work that the comparison of the words of a block can cost.
 */
const WORD_BUDGET = 500_000;

/**
 * The media types of the images that a web view can show.
 */
const IMAGES: Partial<Record<string, string>> = {
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  webp: "image/webp",
};

/**
 * One of the two contents of a comparison.
 */
export interface DiffSide {
  /**
   * What the user calls it.
   */
  label: string;

  /**
   * The path, whose extension gives the type.
   */
  path: string;

  /**
   * The content.
   */
  bytes: Uint8Array;
}

/**
 * A piece of a line.
 */
interface Piece {
  /**
   * The characters.
   */
  text: string;

  /**
   * Whether only this side has them.
   */
  changed: boolean;
}

/**
 * A line of the comparison, or a run of unchanged lines that is folded.
 */
type Row =
  | { op: -1 | 0 | 1; pieces: Piece[] }
  | { op: "fold"; lines: string[] };

/**
 * Turn lines into rows without any highlight.
 *
 * @param op The side of the lines.
 * @param lines The lines to show.
 *
 * @yields One row by line.
 */
function* plainRows(op: -1 | 0 | 1, lines: string[]): Generator<Row> {
  for (const text of lines) {
    yield { op, pieces: [{ text, changed: false }] };
  }
}

/**
 * Highlight the words that changed inside a block of lines.
 *
 * @param before The removed lines.
 * @param after The added lines.
 * @returns The pieces of each line of both sides, or `null` when the
 *   highlights would cost too much or cover nearly everything.
 */
function highlight(
  before: string[],
  after: string[],
): { before: Piece[][]; after: Piece[][] } | null {
  const oldText = before.join("\n");
  const newText = after.join("\n");
  if (
    before.length === 0 ||
    after.length === 0 ||
    oldText.length + newText.length > WORD_LIMIT
  ) {
    return null;
  }
  const segments = diffWords(oldText, newText, WORD_BUDGET);
  let common = 0;
  for (const [op, text] of segments) {
    common += op === 0 ? text.trim().length : 0;
  }
  if (common * 4 < Math.min(oldText.length, newText.length)) {
    return null;
  }
  const side = (own: -1 | 1): Piece[][] => {
    const lines: Piece[][] = [[]];
    for (const [op, text] of segments) {
      if (op !== 0 && op !== own) {
        continue;
      }
      text.split("\n").forEach((part, index) => {
        if (index > 0) {
          lines.push([]);
        }
        if (part !== "") {
          lines[lines.length - 1]!.push({ text: part, changed: op !== 0 });
        }
      });
    }
    return lines;
  };
  return { before: side(-1), after: side(1) };
}

/**
 * List the rows of a comparison, from the first line to the last one.
 *
 * The words are compared only when their rows are asked for.
 *
 * @param diff The differences between the lines.
 *
 * @yields The rows, with the long unchanged runs folded.
 */
function* rowsOf(diff: LineDiff): Generator<Row> {
  const { oldLines, newLines } = diff;
  const end: Hunk = {
    os: oldLines.length,
    oe: oldLines.length,
    ns: newLines.length,
    ne: newLines.length,
  };
  let at = 0;
  for (const hunk of [...diff.hunks, end]) {
    const from = hunk === diff.hunks[0] ? 0 : at + CONTEXT;
    const to = hunk === end ? hunk.os : hunk.os - CONTEXT;
    // A fold that hides a line or two takes more room than it saves.
    if (to - from > 2) {
      yield* plainRows(0, oldLines.slice(at, from));
      yield { op: "fold", lines: oldLines.slice(from, to) };
      yield* plainRows(0, oldLines.slice(to, hunk.os));
    } else {
      yield* plainRows(0, oldLines.slice(at, hunk.os));
    }
    const before = oldLines.slice(hunk.os, hunk.oe);
    const after = newLines.slice(hunk.ns, hunk.ne);
    const words = highlight(before, after);
    if (words) {
      for (const pieces of words.before) {
        yield { op: -1, pieces };
      }
      for (const pieces of words.after) {
        yield { op: 1, pieces };
      }
    } else {
      yield* plainRows(-1, before);
      yield* plainRows(1, after);
    }
    at = hunk.oe;
  }
}

/**
 * Show a piece of line, by its two ends when it is very long.
 *
 * @param parentEl The element of the line.
 * @param piece The piece to show.
 */
function paintPiece(parentEl: HTMLElement, piece: Piece): void {
  const el = parentEl.createSpan({
    cls: piece.changed ? "atproto-diff-word" : "",
  });
  const { text } = piece;
  if (text.length <= LONG_PIECE) {
    el.setText(text);
    return;
  }
  const hidden = text.length - 2 * PIECE_END;
  el.createSpan({ text: text.slice(0, PIECE_END) });
  el.createSpan({
    cls: "atproto-diff-cut",
    text: ` \u2026 ${plural(hidden, "character")} \u2026 `,
  });
  el.createSpan({ text: text.slice(-PIECE_END) });
}

/**
 * Show a row.
 *
 * @param listEl The element of the comparison.
 * @param row The row to show.
 */
function paintRow(listEl: HTMLElement, row: Row): void {
  if (row.op === "fold") {
    const { lines } = row;
    const foldEl = listEl.createDiv({ cls: "atproto-diff-fold" });
    addButton(foldEl, {
      text: `Show ${plural(lines.length, "unchanged line")}`,
      onClick: () => {
        foldEl.empty();
        paintRows(foldEl, plainRows(0, lines));
        // The button is gone: the keyboard goes on from the lines it showed.
        foldEl.tabIndex = -1;
        foldEl.focus({ preventScroll: true });
      },
    });
    return;
  }
  const { op, pieces } = row;
  const lineEl = listEl.createDiv({ cls: "atproto-diff-line" });
  lineEl.toggleClass("is-removed", op === -1);
  lineEl.toggleClass("is-added", op === 1);
  // The sign is a text, so the differences do not depend on colors.
  lineEl.createSpan({
    cls: "atproto-diff-sign",
    text: op === 0 ? "" : op === 1 ? "+" : "\u2212",
  });
  const textEl = lineEl.createEl(op === 0 ? "span" : op === 1 ? "ins" : "del", {
    cls: "atproto-diff-text",
  });
  for (const piece of pieces) {
    paintPiece(textEl, piece);
  }
}

/**
 * Show rows page by page.
 *
 * @param listEl The element of the comparison.
 * @param rows The rows that are not shown yet.
 * @param first The row that a previous page already took.
 */
function paintRows(
  listEl: HTMLElement,
  rows: Iterator<Row>,
  first = rows.next(),
): void {
  let next = first;
  for (let count = 0; !next.done && count < PAGE_LINES; count++) {
    paintRow(listEl, next.value);
    next = rows.next();
  }
  if (!next.done) {
    paintMore(listEl, () => paintRows(listEl, rows, next));
  }
}

/**
 * Add a button that shows the next page in its place.
 *
 * @param parentEl The element that the page goes on.
 * @param paint The function that appends the page.
 */
function paintMore(parentEl: HTMLElement, paint: () => void): void {
  const button = addButton(parentEl, {
    text: "Show more",
    onClick: () => {
      button.remove();
      paint();
      // The keyboard goes on from the page that just came.
      parentEl.tabIndex = -1;
      parentEl.focus({ preventScroll: true });
    },
  });
}

/**
 * Get the media type of a file that can be shown as an image.
 *
 * @param path The path of the file.
 * @param size The size of the content.
 * @returns The type, or `undefined` for anything else.
 */
function imageType(path: string, size: number): string | undefined {
  const name = fileName(path);
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return size > PREVIEW_LIMIT ? undefined : IMAGES[extension];
}

/**
 * Show an image.
 *
 * @param parentEl The element to fill.
 * @param side The image and its name.
 * @param type The media type.
 * @param owner The owner, which frees the image when it is unloaded.
 */
function paintImage(
  parentEl: HTMLElement,
  side: DiffSide,
  type: string,
  owner: Component,
): void {
  const url = URL.createObjectURL(
    new Blob([side.bytes as Uint8Array<ArrayBuffer>], { type }),
  );
  owner.register(() => URL.revokeObjectURL(url));
  const imageEl = parentEl.createEl("img", {
    cls: "atproto-diff-image",
    attr: { src: url, alt: `${side.label}: ${fileName(side.path)}` },
  });
  imageEl.addEventListener("error", () => {
    imageEl.replaceWith(
      parentEl.createEl("p", { text: "This image cannot be displayed." }),
    );
  });
}

/**
 * Compare two contents of which one is not text.
 *
 * @param containerEl The element to fill.
 * @param sides The older content, then the newer one.
 * @param owner The owner of the images.
 */
function paintBinary(
  containerEl: HTMLElement,
  sides: DiffSide[],
  owner: Component,
): void {
  const types = sides.map((side) => imageType(side.path, side.bytes.length));
  if (types.every((type) => type === undefined)) {
    containerEl.createEl("p", {
      text: sides.some((side) => side.bytes.length > MAX_TEXT)
        ? "The contents differ, but they are too large to compare line by line."
        : "The contents differ, but they are not text.",
    });
  }
  const sidesEl = containerEl.createDiv({ cls: "atproto-diff-sides" });
  sides.forEach((side, index) => {
    const sideEl = sidesEl.createDiv({ cls: "atproto-diff-side" });
    sideEl.createDiv({
      cls: "atproto-diff-side-title",
      text: `${side.label}, ${formatSize(side.bytes.length)}`,
    });
    const type = types[index];
    if (type !== undefined) {
      paintImage(sideEl, side, type, owner);
    }
  });
}

/**
 * Determine if two contents are the same.
 *
 * @param a The first content.
 * @param b The second content.
 * @returns Whether all their bytes are equal.
 */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

/**
 * Show the differences between two contents, line by line then word by word.
 *
 * @param containerEl The element to fill.
 * @param before The older content.
 * @param after The newer content.
 * @param owner The owner of the images, to unload when the screen changes.
 */
export function renderDiff(
  containerEl: HTMLElement,
  before: DiffSide,
  after: DiffSide,
  owner: Component,
): void {
  if (sameBytes(before.bytes, after.bytes)) {
    containerEl.createEl("p", { text: "The contents are identical." });
    return;
  }
  const oldText = asText(before.path, before.bytes);
  const newText = asText(after.path, after.bytes);
  if (oldText === null || newText === null) {
    paintBinary(containerEl, [before, after], owner);
    return;
  }
  const diff = diffLines(oldText, newText, LINE_BUDGET);
  if (diff.hunks.length === 0) {
    containerEl.createEl("p", { text: "Only the line endings differ." });
    return;
  }
  const legendEl = containerEl.createDiv({ cls: "atproto-diff-legend" });
  legendEl.createSpan({
    cls: "is-removed",
    text: `\u2212 ${before.label} (${plural(diff.removed, "line")})`,
  });
  legendEl.createSpan({
    cls: "is-added",
    text: `+ ${after.label} (${plural(diff.added, "line")})`,
  });
  paintRows(containerEl.createDiv({ cls: "atproto-diff" }), rowsOf(diff));
}

/**
 * Find where a page of text ends.
 *
 * @param text The whole text.
 * @param from The start of the page.
 * @returns The end of the page, after a line feed when there is one.
 */
function pageEnd(text: string, from: number): number {
  const end = from + PAGE_CHARACTERS;
  if (end >= text.length) {
    return text.length;
  }
  const line = text.lastIndexOf("\n", end - 1) + 1;
  if (line > from) {
    return line;
  }
  // Never between the two halves of a character.
  return /[\uD800-\uDBFF]/.test(text.charAt(end - 1)) ? end - 1 : end;
}

/**
 * Show a text page by page.
 *
 * @param textEl The element to fill.
 * @param text The whole text.
 * @param from The start of the next page.
 */
function paintText(textEl: HTMLElement, text: string, from: number): void {
  const end = pageEnd(text, from);
  textEl.createSpan({ text: text.slice(from, end) });
  if (end < text.length) {
    paintMore(textEl, () => paintText(textEl, text, end));
  }
}

/**
 * Show a content: an image as such, and a text as its source.
 *
 * The source, not the rendered note: an old version must not load remote
 * images nor run the code blocks of other plugins.
 *
 * @param containerEl The element to fill.
 * @param side The content to show.
 * @param owner The owner of the image, to unload when the screen changes.
 */
export function renderContent(
  containerEl: HTMLElement,
  side: DiffSide,
  owner: Component,
): void {
  const size = side.bytes.length;
  if (size === 0) {
    containerEl.createEl("p", { text: "This file is empty." });
    return;
  }
  const type = imageType(side.path, size);
  if (type !== undefined) {
    paintImage(containerEl, side, type, owner);
    return;
  }
  const text = asText(side.path, side.bytes);
  if (text === null) {
    containerEl.createEl("p", {
      text:
        size > MAX_TEXT
          ? `This file is too large to be shown (${formatSize(size)}).`
          : `This file is not text and cannot be shown (${formatSize(size)}).`,
    });
    return;
  }
  paintText(
    containerEl.createEl("pre", {
      cls: "atproto-version-text",
      // The text can be longer than the screen, and has no other focus.
      attr: { tabindex: 0 },
    }),
    text,
    0,
  );
}
