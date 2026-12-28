// Vitest run src/merge3.test.ts
import { describe, expect, it } from "vitest";
import { corpus } from "./merge-corpus.js";
import {
  diffSeq,
  merge3,
  type MergeOptions,
} from "../../src/core/merge/merge3.js";

interface Version {
  /**
   * Stable id that every device knows for this version (commit id, record key).
   */
  id?: string;
  text: string;
}

interface SymmetricResult {
  text: string;
  clean: boolean;

  /**
   * Line ranges [start, end) in `base`, `a`, `b` and the merged text.
   */
  conflicts: {
    base: [number, number];
    a: [number, number];
    b: [number, number];
    out: [number, number];
  }[];

  /**
   * The side whose lines stay in a conflict region, and come second where both insert.
   */
  winner: "a" | "b";
}

/**
 * Symmetric merge: `merge(base, a, b)` and `merge(base, b, a)` give the same
 * text. The side with the smaller id is `first`; with equal or missing ids,
 * the smaller text is. Strings are compared by UTF-16 code units, which every
 * engine does the same way (never `localeCompare`).
 */
function merge(
  base: string,
  a: Version,
  b: Version,
  options: MergeOptions = {},
): SymmetricResult {
  const ia = a.id ?? "";
  const ib = b.id ?? "";
  const swap = ia !== ib ? ia > ib : a.text > b.text;
  const r = swap
    ? merge3(base, b.text, a.text, options)
    : merge3(base, a.text, b.text, options);
  return {
    text: r.text,
    clean: r.clean,
    conflicts: r.conflicts.map((c) => ({
      base: c.base,
      a: swap ? c.second : c.first,
      b: swap ? c.first : c.second,
      out: c.out,
    })),
    winner: swap ? "a" : "b",
  };
}

// The random and 1 MB tests take seconds on a busy machine: vitest stops a test at 5 s by default.
const LONG = 120_000;
const MARKER = /^(<<<<<<<|>>>>>>>|\|\|\|\|\|\|\|)/m;
const loneSurrogate = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
};

describe("corpus", () => {
  for (const c of corpus) {
    it(`${c.id}: ${c.what.slice(0, 90)}`, () => {
      const r = merge(c.base, { id: "1", text: c.a }, { id: "2", text: c.b });
      expect(r.clean).toBe(c.clean);
      expect(r.text).toBe(c.text);
      expect(r.conflicts.length > 0).toBe(!c.clean);
      // The other device, which sees the two versions the other way round.
      const s = merge(c.base, { id: "2", text: c.b }, { id: "1", text: c.a });
      expect(s.text).toBe(r.text);
      expect(s.clean).toBe(r.clean);
      expect(s.conflicts.map((k) => [k.base, k.a, k.b, k.out])).toEqual(
        r.conflicts.map((k) => [k.base, k.b, k.a, k.out]),
      );
      // With no ids the order comes from the texts: still the same on both devices.
      const n1 = merge(c.base, { text: c.a }, { text: c.b });
      const n2 = merge(c.base, { text: c.b }, { text: c.a });
      expect(n2.text).toBe(n1.text);
      expect(n2.clean).toBe(n1.clean);
      expect(MARKER.test(r.text)).toBe(false);
      expect(loneSurrogate(r.text)).toBe(false);
      if (c.json) expect(() => JSON.parse(r.text) as unknown).not.toThrow();
      // Conflict ranges are inside the texts they point to.
      const count = (t: string): number =>
        t === "" ? 0 : t.split("\n").length - (t.endsWith("\n") ? 1 : 0);
      for (const k of r.conflicts) {
        expect(k.a[0] <= k.a[1] && k.a[1] <= count(c.a)).toBe(true);
        expect(k.b[0] <= k.b[1] && k.b[1] <= count(c.b)).toBe(true);
        expect(k.out[0] <= k.out[1] && k.out[1] <= count(r.text)).toBe(true);
      }
    });
  }
});

describe("identities", () => {
  for (const c of corpus) {
    it(c.id, () => {
      expect(merge3(c.base, c.a, c.base)).toEqual({
        text: c.a,
        clean: true,
        conflicts: [],
      });
      expect(merge3(c.base, c.base, c.b)).toEqual({
        text: c.b,
        clean: true,
        conflicts: [],
      });
      expect(merge3(c.base, c.a, c.a)).toEqual({
        text: c.a,
        clean: true,
        conflicts: [],
      });
      // A side that already holds the merged text: merging again changes nothing.
      const m = merge3(c.base, c.a, c.b);
      if (m.clean) {
        expect(merge3(c.a, m.text, c.a).text).toBe(m.text);
        expect(merge3(c.b, c.b, m.text).text).toBe(m.text);
      }
    });
  }
});

describe("lines that both sides reworded next to each other", () => {
  const base = "- [ ] a cup\n- [ ] b cup\n- [ ] c cup\n";
  const first = "- [x] a cup\n- [ ] b one\n- [ ] c cup\n";
  const second = "- [ ] a cup\n- [ ] b two\n- [x] c cup\n";

  it("only the line that both changed is a conflict", () => {
    const result = merge3(base, first, second);
    expect(result.text).toBe("- [x] a cup\n- [ ] b two\n- [x] c cup\n");
    expect(result.conflicts).toEqual([
      { base: [1, 2], first: [1, 2], second: [1, 2], out: [1, 2] },
    ]);
  });

  it("the first side can win it, and nothing else changes", () => {
    const result = merge3(base, first, second, { takeFirst: () => true });
    expect(result.text).toBe("- [x] a cup\n- [ ] b one\n- [x] c cup\n");
  });

  it("other lines at the same places stay together", () => {
    const text = (...lines: string[]): string => lines.join("\n") + "\n";
    const result = merge3(
      text("milk", "plain chocolate"),
      text("milk", "dark chocolate"),
      text("white chocolate", "tea"),
    );
    expect(result.text).toBe(text("white chocolate", "tea"));
    expect(result.conflicts).toEqual([
      { base: [0, 2], first: [0, 2], second: [0, 2], out: [0, 2] },
    ]);
  });
});

describe("the side that wins the conflicts", () => {
  for (const c of corpus) {
    it(`${c.id}: changes nothing else`, () => {
      const options = c.json
        ? {
            validate: (text: string): boolean => {
              try {
                JSON.parse(text);
                return true;
              } catch {
                return false;
              }
            },
          }
        : {};
      const usual = merge3(c.base, c.a, c.b, options);
      const other = merge3(c.base, c.a, c.b, {
        ...options,
        takeFirst: () => true,
      });
      expect(other.clean).toBe(usual.clean);
      const rest = (result: typeof usual): string[] => {
        const lines = result.text.split(/\r?\n/);
        for (const { out } of [...result.conflicts].reverse()) {
          lines.splice(out[0], out[1] - out[0]);
        }
        return lines;
      };
      expect(rest(other)).toEqual(rest(usual));
    });
  }
});

// --- Random edits
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const VOCAB = [
  "alpha",
  "beta",
  "gamma",
  "délta",
  "👍",
  "日本",
  "x",
  "[ ]",
  "[x]",
  "-",
  "#",
  "e\u0301",
  "👨‍👩‍👧",
  "a,b",
  "(c)",
];

function randomDoc(r: () => number, unique: boolean): string[] {
  const n = Math.floor(r() * 30);
  const lines: string[] = [];
  for (let i = 0; i < n; i++) {
    if (!unique && r() < 0.2) {
      lines.push("");
      continue;
    }
    const k = 1 + Math.floor(r() * 6);
    const w: string[] = [];
    for (let j = 0; j < k; j++) w.push(VOCAB[Math.floor(r() * VOCAB.length)]!);
    lines.push((unique ? `L${i} ` : "") + w.join(" "));
  }
  return lines;
}
function randomEdits(r: () => number, lines: string[], tag: string): string[] {
  const out = lines.slice();
  const n = 1 + Math.floor(r() * 4);
  for (let e = 0; e < n; e++) {
    const k = r();
    const i = Math.floor(r() * (out.length + 1));
    if (k < 0.3) out.splice(i, 0, `${tag} new ${e}`);
    else if (k < 0.5 && out.length > 0)
      out.splice(Math.min(i, out.length - 1), 1 + Math.floor(r() * 2));
    else if (k < 0.8 && out.length > 0) {
      const j = Math.min(i, out.length - 1);
      const w = out[j]!.split(" ");
      w[Math.floor(r() * w.length)] = tag;
      out[j] = w.join(" ");
    } else if (k < 0.9 && out.length > 2) {
      const j = Math.min(i, out.length - 2);
      const [moved] = out.splice(j, 1);
      out.splice(Math.floor(r() * out.length), 0, moved!);
    } else out.push(`${tag} tail ${e}`);
  }
  return out;
}
const join = (r: () => number, lines: string[]): string => {
  if (lines.length === 0) return "";
  const eol = r() < 0.15 ? "\r\n" : "\n";
  return lines.join(eol) + (r() < 0.8 ? eol : "");
};

describe("random edits", () => {
  it(
    "20 000 triples: same bytes on both devices, no marker, no broken character, no throw",
    () => {
      const r = rng(20261227);
      let conflicts = 0;
      for (let n = 0; n < 20000; n++) {
        const o = randomDoc(r, false);
        const base = r() < 0.05 ? "" : join(r, o);
        const a = join(r, randomEdits(r, o, "AAA"));
        const b = join(r, randomEdits(r, o, "BBB"));
        const x = merge(base, { id: "d1", text: a }, { id: "d2", text: b });
        const y = merge(base, { id: "d2", text: b }, { id: "d1", text: a });
        if (x.text !== y.text || x.clean !== y.clean)
          throw new Error(
            `not symmetric at ${n}: ${JSON.stringify({ base, a, b })}`,
          );
        const p = merge(base, { text: a }, { text: b });
        const q = merge(base, { text: b }, { text: a });
        if (p.text !== q.text || p.clean !== q.clean)
          throw new Error(
            `not symmetric without ids at ${n}: ${JSON.stringify({ base, a, b })}`,
          );
        if (MARKER.test(x.text) || loneSurrogate(x.text))
          throw new Error(
            `bad text at ${n}: ${JSON.stringify({ base, a, b, text: x.text })}`,
          );
        if (x.clean !== (x.conflicts.length === 0))
          throw new Error(`flag at ${n}`);
        if (!x.clean) conflicts++;
      }
      expect(conflicts).toBeGreaterThan(100);
      expect(conflicts).toBeLessThan(19000);
    },
    LONG,
  );

  it(
    "5 000 triples with edits on different lines of a note without repeated lines: clean, and equal to both edits applied",
    () => {
      const r = rng(42);
      for (let n = 0; n < 5000; n++) {
        const o = randomDoc(r, true);
        if (o.length < 6) continue;
        // Side a edits lines of the first half, side b lines of the second half, never the two around the middle.
        const mid = Math.floor(o.length / 2);
        const A = o.slice();
        const B = o.slice();
        const E = o.slice();
        for (let i = 0; i < mid - 1; i++) {
          if (r() < 0.4) {
            A[i] = A[i] + " AAA";
            E[i] = A[i]!;
          }
        }
        for (let i = mid + 1; i < o.length; i++) {
          if (r() < 0.4) {
            B[i] = "BBB " + B[i];
            E[i] = B[i]!;
          }
        }
        const text = (l: string[]): string => l.join("\n") + "\n";
        const m = merge(
          text(o),
          { id: "1", text: text(A) },
          { id: "2", text: text(B) },
        );
        if (!m.clean || m.text !== text(E))
          throw new Error(
            `wrong merge at ${n}: ${JSON.stringify({ o, A, B, got: m.text })}`,
          );
      }
    },
    LONG,
  );

  it(
    "diffSeq gives a valid edit script, with and without budget",
    () => {
      const r = rng(3);
      for (let n = 0; n < 5000; n++) {
        const la = Math.floor(r() * 60);
        const lb = Math.floor(r() * 60);
        const a = Int32Array.from({ length: la }, () => Math.floor(r() * 6));
        const b = Int32Array.from({ length: lb }, () => Math.floor(r() * 6));
        for (const budget of [20_000_000, 40, 0]) {
          const out: number[] = [];
          let at = 0;
          for (const h of diffSeq(a, b, budget)) {
            for (let i = at; i < h.os; i++) out.push(a[i]!);
            for (let j = h.ns; j < h.ne; j++) out.push(b[j]!);
            at = h.oe;
          }
          for (let i = at; i < a.length; i++) out.push(a[i]!);
          expect(out).toEqual(Array.from(b));
        }
      }
    },
    LONG,
  );

  it(
    "diffSeq is minimal against a plain LCS table",
    () => {
      const r = rng(5);
      for (let n = 0; n < 2000; n++) {
        const a = Int32Array.from({ length: Math.floor(r() * 25) }, () =>
          Math.floor(r() * 4),
        );
        const b = Int32Array.from({ length: Math.floor(r() * 25) }, () =>
          Math.floor(r() * 4),
        );
        const dp = Array.from({ length: a.length + 1 }, () =>
          new Array<number>(b.length + 1).fill(0),
        );
        for (let i = a.length - 1; i >= 0; i--)
          for (let j = b.length - 1; j >= 0; j--)
            dp[i]![j] =
              a[i] === b[j]
                ? dp[i + 1]![j + 1]! + 1
                : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
        let edits = 0;
        for (const h of diffSeq(a, b)) edits += h.oe - h.os + (h.ne - h.ns);
        expect(edits).toBe(a.length + b.length - 2 * dp[0]![0]!);
      }
    },
    LONG,
  );
});
