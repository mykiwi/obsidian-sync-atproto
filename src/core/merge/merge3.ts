// Deterministic, symmetric three-way merge of text notes, plus the diffs for a
// history screen. No dependency. ES2021 only: no lookbehind, no \p{...}, no
// Intl, no clock, no randomness, so two devices compute the same bytes.

/**
 * Base range [os, oe) is replaced by the side's range [ns, ne).
 */
export interface Hunk {
  os: number;
  oe: number;
  ns: number;
  ne: number;
}

/**
 * Work units (diagonals visited + items compared) one diff may spend.
 */
export const DEFAULT_BUDGET = 20_000_000;

/**
 * Shortest edit script between two sequences of non-negative integers.
 * Myers O(ND) in linear space (the divide and conquer of GNU diffseq), after
 * cutting the common prefix and suffix and dropping the values that only one
 * side has. Past `budget` work units the rest is reported as one coarse
 * replacement: the result is then not minimal, but still valid and still the
 * same on every device, because the budget counts work and not time.
 */
export function diffSeq(
  a: Int32Array,
  b: Int32Array,
  budget = DEFAULT_BUDGET,
): Hunk[] {
  const n = a.length;
  const m = b.length;
  const lim = Math.min(n, m);
  let pre = 0;
  while (pre < lim && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < lim - pre && a[n - 1 - suf] === b[m - 1 - suf]) suf++;
  const aEnd = n - suf;
  const bEnd = m - suf;
  const ca = new Uint8Array(n); // 1 = this item is deleted
  const cb = new Uint8Array(m); // 1 = this item is inserted
  if (pre === aEnd || pre === bEnd) {
    ca.fill(1, pre, aEnd);
    cb.fill(1, pre, bEnd);
  } else {
    let max = 0;
    for (let i = pre; i < aEnd; i++) if (a[i]! > max) max = a[i]!;
    for (let j = pre; j < bEnd; j++) if (b[j]! > max) max = b[j]!;
    const inA = new Uint8Array(max + 1);
    const inB = new Uint8Array(max + 1);
    for (let i = pre; i < aEnd; i++) inA[a[i]!] = 1;
    for (let j = pre; j < bEnd; j++) inB[b[j]!] = 1;
    // Skeletons: only the items whose value exists on the other side.
    const xs = new Int32Array(aEnd - pre);
    const xi = new Int32Array(aEnd - pre);
    let xn = 0;
    for (let i = pre; i < aEnd; i++) {
      if (inB[a[i]!]) {
        xs[xn] = a[i]!;
        xi[xn++] = i;
      } else ca[i] = 1;
    }
    const ys = new Int32Array(bEnd - pre);
    const yi = new Int32Array(bEnd - pre);
    let yn = 0;
    for (let j = pre; j < bEnd; j++) {
      if (inA[b[j]!]) {
        ys[yn] = b[j]!;
        yi[yn++] = j;
      } else cb[j] = 1;
    }
    const cx = new Uint8Array(xn);
    const cy = new Uint8Array(yn);
    compareSeq(xs.subarray(0, xn), ys.subarray(0, yn), cx, cy, budget);
    for (let i = 0; i < xn; i++) if (cx[i]) ca[xi[i]!] = 1;
    for (let j = 0; j < yn; j++) if (cy[j]) cb[yi[j]!] = 1;
  }
  const hunks: Hunk[] = [];
  let i = pre;
  let j = pre;
  while (i < aEnd || j < bEnd) {
    if (i < aEnd && j < bEnd && !ca[i] && !cb[j]) {
      i++;
      j++;
      continue;
    }
    const os = i;
    const ns = j;
    while (i < aEnd && ca[i]) i++;
    while (j < bEnd && cb[j]) j++;
    hunks.push({ os, oe: i, ns, ne: j });
  }
  return hunks;
}

function compareSeq(
  x: Int32Array,
  y: Int32Array,
  cx: Uint8Array,
  cy: Uint8Array,
  budget: number,
): void {
  const off = y.length + 1;
  const fd = new Int32Array(x.length + y.length + 3);
  const bd = new Int32Array(x.length + y.length + 3);
  let cost = 0;
  const stack: number[] = [0, x.length, 0, y.length];
  while (stack.length > 0) {
    let ylim = stack.pop()!;
    let yoff = stack.pop()!;
    let xlim = stack.pop()!;
    let xoff = stack.pop()!;
    while (xoff < xlim && yoff < ylim && x[xoff] === y[yoff]) {
      xoff++;
      yoff++;
    }
    while (xoff < xlim && yoff < ylim && x[xlim - 1] === y[ylim - 1]) {
      xlim--;
      ylim--;
    }
    if (xoff === xlim) {
      cy.fill(1, yoff, ylim);
      continue;
    }
    if (yoff === ylim) {
      cx.fill(1, xoff, xlim);
      continue;
    }
    // Find the middle snake: forward and backward searches meet.
    const dmin = xoff - ylim;
    const dmax = xlim - yoff;
    const fmid = xoff - yoff;
    const bmid = xlim - ylim;
    let fmin = fmid;
    let fmax = fmid;
    let bmin = bmid;
    let bmax = bmid;
    const odd = ((fmid - bmid) & 1) !== 0;
    fd[off + fmid] = xoff;
    bd[off + bmid] = xlim;
    let xmid = -1;
    let ymid = -1;
    search: while (cost <= budget) {
      if (fmin > dmin) fd[off + --fmin - 1] = -1;
      else ++fmin;
      if (fmax < dmax) fd[off + ++fmax + 1] = -1;
      else --fmax;
      for (let d = fmax; d >= fmin; d -= 2) {
        const tlo = fd[off + d - 1]!;
        const thi = fd[off + d + 1]!;
        const x0 = tlo < thi ? thi : tlo + 1;
        let u = x0;
        let v = x0 - d;
        while (u < xlim && v < ylim && x[u] === y[v]) {
          u++;
          v++;
        }
        cost += u - x0 + 1;
        fd[off + d] = u;
        if (odd && bmin <= d && d <= bmax && bd[off + d]! <= u) {
          xmid = u;
          ymid = v;
          break search;
        }
      }
      if (bmin > dmin) bd[off + --bmin - 1] = 0x7fffffff;
      else ++bmin;
      if (bmax < dmax) bd[off + ++bmax + 1] = 0x7fffffff;
      else --bmax;
      for (let d = bmax; d >= bmin; d -= 2) {
        const tlo = bd[off + d - 1]!;
        const thi = bd[off + d + 1]!;
        const x0 = tlo < thi ? tlo : thi - 1;
        let u = x0;
        let v = x0 - d;
        while (xoff < u && yoff < v && x[u - 1] === y[v - 1]) {
          u--;
          v--;
        }
        cost += x0 - u + 1;
        bd[off + d] = u;
        if (!odd && fmin <= d && d <= fmax && u <= fd[off + d]!) {
          xmid = u;
          ymid = v;
          break search;
        }
      }
    }
    if (xmid < 0) {
      // Budget spent: everything left in this box is one replacement.
      cx.fill(1, xoff, xlim);
      cy.fill(1, yoff, ylim);
      continue;
    }
    stack.push(xmid, xlim, ymid, ylim, xoff, xmid, yoff, ymid);
  }
}

/**
 * Gives every distinct string a small integer, shared by the texts to compare.
 */
export class Interner {
  private readonly ids = new Map<string, number>();
  of(items: readonly string[]): Int32Array {
    const out = new Int32Array(items.length);
    for (let i = 0; i < items.length; i++) {
      const s = items[i]!;
      let id = this.ids.get(s);
      if (id === undefined) {
        id = this.ids.size;
        this.ids.set(s, id);
      }
      out[i] = id;
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Lines and tokens

interface Doc {
  lines: string[];

  /**
   * More CRLF than LF terminators. Undefined for a text without terminator.
   */
  crlf: boolean | undefined;

  /**
   * The last line has a terminator. Undefined for the empty text.
   */
  fin: boolean | undefined;
}

/**
 * Splits on LF, and takes the CR of a CRLF off the line. A lone CR stays in its line.
 */
export function splitLines(text: string): Doc {
  if (text === "") return { lines: [], crlf: undefined, fin: undefined };
  const lines = text.split("\n");
  const fin = lines[lines.length - 1] === "";
  if (fin) lines.pop();
  const terminated = fin ? lines.length : lines.length - 1;
  let cr = 0;
  for (let i = 0; i < terminated; i++) {
    const l = lines[i]!;
    if (l.charCodeAt(l.length - 1) === 13) {
      lines[i] = l.slice(0, -1);
      cr++;
    }
  }
  return { lines, crlf: terminated > 0 ? cr * 2 > terminated : undefined, fin };
}

/**
 * What a three-way merge keeps of one value: the side that moved away from the base.
 */
function pick<T>(o: T, x: T, y: T, both: T): T {
  return x === y ? x : x === o ? y : y === o ? x : both;
}

// A token is: one CJK character (ideograph, kana, CJK or full-width
// punctuation); or a run of ASCII letters, digits, "_" and of every other
// code unit from U+0080 up (so a surrogate pair, a combining mark, a ZWJ or a
// variation selector never leaves its word); or a run of spaces and tabs; or
// one other character (ASCII punctuation, line feed). The ranges are written
// out, so the result does not depend on the Unicode tables of the engine.
const TOKEN =
  /[\u3000-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uFF00-\uFFEF]|[A-Za-z0-9_\u0080-\u2FFF\u3100-\u33FF\u4DC0-\u4DFF\uA000-\uFEFF\uFFF0-\uFFFF]+|[ \t]+|[^]/g;

export function tokenize(text: string): string[] {
  return text.match(TOKEN) ?? [];
}

const isBlank = (line: string): boolean => /^[ \t]*$/.test(line);

// ---------------------------------------------------------------------------
// Three-way merge

export interface Conflict {
  /**
   * Line ranges [start, end) in the base, in each side, and in the merged text.
   */
  base: [number, number];
  first: [number, number];
  second: [number, number];
  out: [number, number];
}

export interface MergeResult {
  /**
   * Never holds conflict markers. In a conflict region it holds the lines of
   * `second`, or those of `first` where `takeFirst` says so.
   */
  text: string;
  clean: boolean;
  conflicts: Conflict[];
}

export type DiffFn = (a: Int32Array, b: Int32Array) => Hunk[];

export interface MergeOptions {
  /**
   * If the two sides pass this check and the merged text does not, the whole file is a conflict.
   */
  validate?: (text: string) => boolean;

  /**
   * Tells the conflicts where the lines of `first` stay. Its `out` is not known yet.
   */
  takeFirst?: (conflict: Omit<Conflict, "out">) => boolean;
  budget?: number;

  /**
   * Experiments only: another diff of two integer sequences, in place of `diffSeq`.
   */
  diff?: DiffFn;
}

export interface Cluster {
  os: number;
  oe: number;
  xs: number;
  xe: number;
  ys: number;
  ye: number;

  /**
   * 1 = only the first side changed this range, 2 = only the second, 3 = both.
   */
  who: 1 | 2 | 3;
}

/**
 * Groups the hunks of the two sides. Two hunks of different sides are in the
 * same cluster when their base ranges intersect, when one is an insertion
 * strictly inside the range of the other, or when both are insertions at the
 * same point. Hunks that only touch stay apart.
 */
export function clusters(hx: Hunk[], hy: Hunk[]): Cluster[] {
  const out: Cluster[] = [];
  let i = 0;
  let j = 0;
  let dx = 0; // Side index minus base index, after the last hunk taken
  let dy = 0;
  const before = (p: Hunk, q: Hunk): boolean =>
    p.os < q.os || (p.os === q.os && p.oe === p.os && q.oe !== q.os);
  while (i < hx.length || j < hy.length) {
    const fromX = j >= hy.length || (i < hx.length && !before(hy[j]!, hx[i]!));
    const h = fromX ? hx[i]! : hy[j]!;
    const c: Cluster = {
      os: h.os,
      oe: h.oe,
      xs: h.os + dx,
      xe: 0,
      ys: h.os + dy,
      ye: 0,
      who: fromX ? 1 : 2,
    };
    for (;;) {
      const joins = (g: Hunk | undefined): g is Hunk =>
        g !== undefined &&
        (g.os < c.oe || (g.os === c.oe && c.os === c.oe && g.oe === g.os));
      const gx = hx[i];
      const gy = hy[j];
      if (joins(gx)) {
        if (gx.oe > c.oe) c.oe = gx.oe;
        dx = gx.ne - gx.oe;
        c.who |= 1;
        i++;
      } else if (joins(gy)) {
        if (gy.oe > c.oe) c.oe = gy.oe;
        dy = gy.ne - gy.oe;
        c.who |= 2;
        j++;
      } else break;
    }
    c.xe = c.oe + dx;
    c.ye = c.oe + dy;
    out.push(c);
  }
  return out;
}

function same(
  a: Int32Array,
  as: number,
  ae: number,
  b: Int32Array,
  bs: number,
  be: number,
): boolean {
  if (ae - as !== be - bs) return false;
  for (let k = 0; k < ae - as; k++) if (a[as + k] !== b[bs + k]) return false;
  return true;
}

/**
 * Word-level merge of one region that both sides changed. Null if they collide.
 */
function mergeTokens(
  o: string[],
  x: string[],
  y: string[],
  diff: DiffFn,
): string[] | null {
  const text = (lines: string[]): string =>
    lines.length > 0 ? lines.join("\n") + "\n" : "";
  const ot = tokenize(text(o));
  const xt = tokenize(text(x));
  const yt = tokenize(text(y));
  const ids = new Interner();
  const oi = ids.of(ot);
  const xi = ids.of(xt);
  const yi = ids.of(yt);
  const parts: string[] = [];
  let at = 0;
  for (const c of clusters(diff(oi, xi), diff(oi, yi))) {
    for (let k = at; k < c.os; k++) parts.push(ot[k]!);
    at = c.oe;
    if (c.who === 3 && !same(xi, c.xs, c.xe, yi, c.ys, c.ye)) return null;
    if (c.who === 2) for (let k = c.ys; k < c.ye; k++) parts.push(yt[k]!);
    else for (let k = c.xs; k < c.xe; k++) parts.push(xt[k]!);
  }
  for (let k = at; k < ot.length; k++) parts.push(ot[k]!);
  const merged = parts.join("");
  if (merged === "") return [];
  if (!merged.endsWith("\n")) return null;
  return merged.slice(0, -1).split("\n");
}

/**
 * The words of a line, without the marks of a list, of a box or of a title.
 */
const wordsOf = (line: string): string[] =>
  tokenize(line).filter((token) => /[A-Za-z0-9_\u0080-\uFFFF]/.test(token));

/**
 * If a line is another wording of the one it replaces, and not another line.
 */
function rewords(before: string, after: string, diff: DiffFn): boolean {
  if (before === after) return true;
  const old = wordsOf(before);
  const now = wordsOf(after);
  const ids = new Interner();
  let kept = old.length;
  for (const h of diff(ids.of(old), ids.of(now))) kept -= h.oe - h.os;
  return kept > 0 && kept * 2 >= Math.min(old.length, now.length);
}

/**
 * If both sides only reworded the lines of a region, each at its place: the
 * lines can then be merged one by one, so that a conflict on one of them does
 * not take its neighbors, for instance the other boxes of a list.
 */
function isLineByLine(
  o: string[],
  x: string[],
  y: string[],
  diff: DiffFn,
): boolean {
  return (
    o.length > 1 &&
    x.length === o.length &&
    y.length === o.length &&
    o.every((l, i) => rewords(l, x[i]!, diff) && rewords(l, y[i]!, diff))
  );
}

/**
 * Top-level keys of a YAML frontmatter block: where it ends, and if a key is there twice.
 */
function frontmatter(lines: string[]): { end: number; dup: boolean } | null {
  if (lines[0] !== "---") return null;
  const seen = new Set<string>();
  let dup = false;
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (l === "---") return { end: i + 1, dup };
    const m = /^([^\s#-][^:]*):(?:\s|$)/.exec(l);
    if (m) {
      const key = m[1]!.trim();
      if (seen.has(key)) dup = true;
      seen.add(key);
    }
  }
  return null;
}

/**
 * Merges `first` and `second`, which both come from `base`. Pure and
 * deterministic, but not symmetric: where both sides insert at the same place
 * the lines of `first` come first, and in a conflict the lines of `second`
 * stay, unless `takeFirst` says otherwise. Use `merge` to get the same result on every device.
 */
export function merge3(
  base: string,
  first: string,
  second: string,
  options: MergeOptions = {},
): MergeResult {
  if (first === second || second === base)
    return { text: first, clean: true, conflicts: [] };
  if (first === base) return { text: second, clean: true, conflicts: [] };
  const budget = options.budget ?? DEFAULT_BUDGET;
  const diff: DiffFn = options.diff ?? ((p, q) => diffSeq(p, q, budget));
  const O = splitLines(base);
  const X = splitLines(first);
  const Y = splitLines(second);
  const xc = X.crlf ?? O.crlf;
  const yc = Y.crlf ?? O.crlf;
  const eol = (pick(O.crlf, xc, yc, yc) ?? false) ? "\r\n" : "\n";
  const fin = pick(O.fin, X.fin ?? O.fin, Y.fin ?? O.fin, true) ?? true;

  const ids = new Interner();
  const xi = ids.of(X.lines);
  const yi = ids.of(Y.lines);
  let ol = O.lines;
  let virtual = false;
  if (ol.length === 0) {
    // No ancestor text (a note made on two devices from one template):
    // the lines the two sides share, in order, stand for the base.
    const shared: string[] = [];
    let k = 0;
    for (const h of diff(xi, yi)) {
      while (k < h.os) shared.push(X.lines[k++]!);
      k = h.oe;
    }
    while (k < X.lines.length) shared.push(X.lines[k++]!);
    if (shared.some((l) => !isBlank(l))) {
      ol = shared;
      virtual = true;
    }
  }
  const oi = ids.of(ol);

  const out: string[] = [];
  const conflicts: Conflict[] = [];
  const baseRange = (s: number, e: number): [number, number] =>
    virtual ? [0, 0] : [s, e];
  const takesFirst = (c: Omit<Conflict, "out">): boolean =>
    options.takeFirst?.(c) ?? false;
  const settle = (c: Omit<Cluster, "who">): void => {
    const [o, x, y] = [
      ol.slice(c.os, c.oe),
      X.lines.slice(c.xs, c.xe),
      Y.lines.slice(c.ys, c.ye),
    ];
    const merged = mergeTokens(o, x, y, diff);
    if (merged) {
      for (const l of merged) out.push(l);
    } else if (isLineByLine(o, x, y, diff)) {
      for (let k = 0; k < o.length; k++) {
        const [os, xs, ys] = [c.os + k, c.xs + k, c.ys + k];
        settle({ os, oe: os + 1, xs, xe: xs + 1, ys, ye: ys + 1 });
      }
    } else {
      const start = out.length;
      const conflict: Omit<Conflict, "out"> = {
        base: baseRange(c.os, c.oe),
        first: [c.xs, c.xe],
        second: [c.ys, c.ye],
      };
      for (const l of takesFirst(conflict) ? x : y) out.push(l);
      conflicts.push({ ...conflict, out: [start, out.length] });
    }
  };
  let at = 0;
  for (const c of clusters(diff(oi, xi), diff(oi, yi))) {
    for (let k = at; k < c.os; k++) out.push(ol[k]!);
    at = c.oe;
    const xl = X.lines.slice(c.xs, c.xe);
    const yl = Y.lines.slice(c.ys, c.ye);
    if (c.who === 1 || same(xi, c.xs, c.xe, yi, c.ys, c.ye)) {
      for (const l of xl) out.push(l);
    } else if (c.who === 2) {
      for (const l of yl) out.push(l);
    } else if (c.os === c.oe) {
      // Both insert here: the lines of `first`, then those of `second`. Lines
      // that both wrote at the start or at the end are kept once, except
      // blank lines at the edge, which stay with their paragraph.
      const max = Math.min(xl.length, yl.length);
      let p = 0;
      while (p < max && xl[p] === yl[p]) p++;
      while (p > 0 && isBlank(xl[p - 1]!)) p--;
      let s = 0;
      while (s < max - p && xl[xl.length - 1 - s] === yl[yl.length - 1 - s])
        s++;
      while (s > 0 && isBlank(xl[xl.length - s]!)) s--;
      for (let k = 0; k < xl.length - s; k++) out.push(xl[k]!);
      for (let k = p; k < yl.length; k++) out.push(yl[k]!);
    } else {
      settle(c);
    }
  }
  for (let k = at; k < ol.length; k++) out.push(ol[k]!);

  // Two sides that add the same frontmatter key give a block Obsidian cannot read.
  const fm = frontmatter(out);
  if (fm?.dup) {
    const fx = frontmatter(X.lines);
    const fy = frontmatter(Y.lines);
    if (fx && fy && !fx.dup && !fy.dup) {
      const fo = frontmatter(ol);
      const conflict: Omit<Conflict, "out"> = {
        base: baseRange(0, fo ? fo.end : 0),
        first: [0, fx.end],
        second: [0, fy.end],
      };
      const [lines, end] = takesFirst(conflict)
        ? [X.lines, fx.end]
        : [Y.lines, fy.end];
      out.splice(0, fm.end, ...lines.slice(0, end));
      const shift = end - fm.end;
      const kept = conflicts.filter((c) => c.out[0] >= fm.end);
      for (const c of kept) c.out = [c.out[0] + shift, c.out[1] + shift];
      conflicts.length = 0;
      conflicts.push({ ...conflict, out: [0, end] }, ...kept);
    }
  }

  const text = out.length > 0 ? out.join(eol) + (fin ? eol : "") : "";
  if (
    options.validate &&
    !options.validate(text) &&
    options.validate(first) &&
    options.validate(second)
  ) {
    const whole: Omit<Conflict, "out"> = {
      base: [0, O.lines.length],
      first: [0, X.lines.length],
      second: [0, Y.lines.length],
    };
    const isFirst = takesFirst(whole);
    return {
      text: isFirst ? first : second,
      clean: false,
      conflicts: [{ ...whole, out: isFirst ? whole.first : whole.second }],
    };
  }
  return { text, clean: conflicts.length === 0, conflicts };
}

// ---------------------------------------------------------------------------
// History screen

export interface LineDiff {
  oldLines: string[];
  newLines: string[];
  hunks: Hunk[];

  /**
   * The "+N -M lines" of the summary.
   */
  added: number;
  removed: number;
}

/**
 * Line diff that does not see a change of line endings alone.
 */
export function diffLines(
  oldText: string,
  newText: string,
  budget = DEFAULT_BUDGET,
): LineDiff {
  const o = splitLines(oldText);
  const n = splitLines(newText);
  const ids = new Interner();
  const hunks = diffSeq(ids.of(o.lines), ids.of(n.lines), budget);
  let added = 0;
  let removed = 0;
  for (const h of hunks) {
    added += h.ne - h.ns;
    removed += h.oe - h.os;
  }
  return { oldLines: o.lines, newLines: n.lines, hunks, added, removed };
}

/**
 * -1 = only in the old text, 1 = only in the new one, 0 = in both.
 */
export type Segment = [op: -1 | 0 | 1, text: string];

/**
 * Word diff for the highlights inside a changed line or block.
 */
export function diffWords(
  oldText: string,
  newText: string,
  budget = DEFAULT_BUDGET,
): Segment[] {
  const ot = tokenize(oldText);
  const nt = tokenize(newText);
  const ids = new Interner();
  const hunks = diffSeq(ids.of(ot), ids.of(nt), budget);
  // A run of spaces alone between two changes reads better as part of the change.
  const joined: Hunk[] = [];
  for (const h of hunks) {
    const last = joined[joined.length - 1];
    if (last && h.os - last.oe === 1 && /^[ \t]+$/.test(ot[last.oe]!)) {
      last.oe = h.oe;
      last.ne = h.ne;
    } else joined.push({ ...h });
  }
  const out: Segment[] = [];
  let at = 0;
  for (const h of joined) {
    if (h.os > at) out.push([0, ot.slice(at, h.os).join("")]);
    if (h.oe > h.os) out.push([-1, ot.slice(h.os, h.oe).join("")]);
    if (h.ne > h.ns) out.push([1, nt.slice(h.ns, h.ne).join("")]);
    at = h.oe;
  }
  if (at < ot.length) out.push([0, ot.slice(at).join("")]);
  return out;
}
