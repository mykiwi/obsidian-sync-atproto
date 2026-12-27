import { afterEach, describe, expect, test, vi } from "vitest";
import { utf8 } from "../../src/core/crypto/bytes.js";
import {
  conflictPath,
  extensionOf,
  isCompressible,
  isExcluded,
  isHidden,
  nameProblem,
  pathProblem,
  restoredPath,
} from "../../src/core/format/paths.js";
import { Random } from "../helpers/random.js";

/**
 * The date of the copies of these tests, 2026-12-27 14:32:59 UTC.
 */
const AT = Date.UTC(2026, 11, 27, 14, 32, 59);

/**
 * The file identifier of a conflict copy.
 */
const COPY = "9f3a0123456789abcdef0123456789ab";

/**
 * Get the size of a text in UTF-8.
 *
 * @param text The text to measure.
 * @returns The number of bytes.
 */
function size(text: string): number {
  return utf8(text).length;
}

/**
 * Get the last segment of a path.
 *
 * @param path The path to split.
 * @returns The file name.
 */
function nameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("paths of the format", () => {
  test("ordinary paths have no problem", () => {
    for (const path of [
      "note.md",
      "Notes/Idées.md",
      "Notes/2026/12 - Décembre.md",
      "README",
      "a.b/c..d/e...",
      "日本語/メモ.md",
      "🐱.png",
      'What? A <b> "quote": 50% | *.md',
      ".trash/old.md",
      ".../a.md",
      "ideographic\u3000space.md",
    ]) {
      expect(pathProblem(path), path).toBeNull();
    }
  });

  test.each([
    ["empty", ""],
    ["absolute", "/note.md"],
    ["a root", "/"],
    ["the current folder", "."],
    ["the current folder inside", "a/./b.md"],
    ["the parent folder", ".."],
    ["the parent folder first", "../b.md"],
    ["the parent folder inside", "a/../b.md"],
    ["the parent folder last", "a/.."],
    ["a backslash", "a\\b.md"],
    ["a drive", "C:\\b.md"],
    ["a null", "a\0b.md"],
    ["a line feed", "a\nb.md"],
    ["a tab in a folder", "a\t/b.md"],
    ["the last control character", "a\u001fb.md"],
    ["a delete character", "a\u007fb.md"],
    ["a decomposed accent", "Ide\u0301e.md"],
    ["a decomposed folder", "Ide\u0301es/a.md"],
    ["a compatibility letter", "\u212b.md"],
    ["a double slash", "a//b.md"],
    ["a trailing slash", "a/b/"],
    ["a non-breaking space", "a\u00a0b.md"],
    ["a narrow non-breaking space", "a\u202fb.md"],
    ["half of an emoji", "a\ud83d.md"],
  ])("a path that is or has %s is refused", (_, path) => {
    expect(pathProblem(path)).toEqual(expect.any(String));
  });

  test("the limit is 1024 bytes, not characters", () => {
    const folder = `${"d".repeat(200)}/`.repeat(5);
    expect(pathProblem(folder + "é".repeat(9) + "x")).toBeNull();
    expect(pathProblem(folder + "é".repeat(10))).not.toBeNull();
    expect(pathProblem("é".repeat(512))).toBeNull();
    expect(pathProblem("é".repeat(512) + "x")).not.toBeNull();
  });
});

describe("hidden paths", () => {
  test("any segment that starts with a dot hides the file", () => {
    for (const path of [".env", ".trash/a.md", "a/.git/b", "a/b/.c.md"]) {
      expect(isHidden(path, ".obsidian"), path).toBe(true);
    }
    for (const path of ["a.md", "a/b.c/d.md", "a./b.md"]) {
      expect(isHidden(path, ".obsidian"), path).toBe(false);
    }
  });

  test("the configuration folder is hidden whatever its name and case", () => {
    for (const path of [
      "config",
      "config/app.json",
      "Config/app.json",
      "CONFIG/a/b",
    ]) {
      expect(isHidden(path, "config"), path).toBe(true);
      expect(isHidden(path, "/config/"), path).toBe(true);
    }
    for (const path of ["configuration/a.md", "a/config/b.md", "config.md"]) {
      expect(isHidden(path, "config"), path).toBe(false);
    }
    expect(isHidden(".Obsidian/app.json", ".obsidian")).toBe(true);
  });

  test("the other spellings that a disk accepts for this folder are hidden", () => {
    for (const path of [
      "OBSIDI~1/plugins/a/main.js",
      "obsidi~2",
      "OB3F0A~1/app.json",
      "\u200c.obsidian/app.json",
      ".obs\u200didian/app.json",
      "\ufeff.obsidian",
      "a/\u200b.git/config",
    ]) {
      expect(isHidden(path, ".obsidian"), path).toBe(true);
    }
    expect(isHidden("conf\u200cig/app.json", "config")).toBe(true);
    for (const path of [
      "obsidian.md",
      "note~1.md",
      "obsidi~a.md",
      "object~1.md",
      "a/obsidi~1.md",
      "\u{1f469}\u200d\u{1f4bb}.md",
    ]) {
      expect(isHidden(path, ".obsidian"), path).toBe(false);
    }
  });
});

describe("names of each system", () => {
  test.each([
    "a*b.md",
    "What?.md",
    "a<b.md",
    "a>b.md",
    'say "hi".md',
    "folder?/a.md",
  ])("%s is impossible on windows and android", (path) => {
    expect(nameProblem(path, "windows")).toEqual(expect.any(String));
    expect(nameProblem(path, "android")).toEqual(expect.any(String));
    expect(nameProblem(path, "linux")).toBeNull();
  });

  test("a colon is impossible everywhere, since obsidian refuses it", () => {
    for (const system of ["windows", "apple", "android", "linux"] as const) {
      expect(nameProblem("10:30.md", system), system).not.toBeNull();
      expect(nameProblem("a:b/c.md", system), system).not.toBeNull();
    }
    expect(nameProblem("What? *yes*.md", "apple")).toBeNull();
  });

  test.each([
    "con",
    "CON.md",
    "nul.txt",
    "Aux/note.md",
    "a/prn.tar.gz",
    "com1.md",
    "LPT9",
    "com\u00b9.md",
    "a/lpt\u00b3",
    "note.",
    "note ",
    "folder./a.md",
    "folder /a.md",
    "a|b.md",
  ])("windows alone refuses %j", (path) => {
    expect(nameProblem(path, "windows")).toEqual(expect.any(String));
    expect(nameProblem(path, "linux")).toBeNull();
    expect(nameProblem(path, "apple")).toBeNull();
  });

  test("a name above the limit of the file system is impossible", () => {
    // 200 letters of 2 bytes: too long where the system counts bytes.
    const accents = `Notes/${"é".repeat(200)}/a.md`;
    expect(nameProblem(accents, "linux")).not.toBeNull();
    expect(nameProblem(accents, "android")).not.toBeNull();
    expect(nameProblem(accents, "windows")).toBeNull();
    expect(nameProblem(accents, "apple")).toBeNull();
    for (const system of ["windows", "apple", "android", "linux"] as const) {
      const longest = `${"n".repeat(252)}.md`;
      expect(nameProblem(`${longest}/${longest}`, system), system).toBeNull();
      expect(nameProblem(`a/n${longest}`, system), system).not.toBeNull();
    }
  });

  test("ordinary names are possible everywhere", () => {
    for (const system of ["windows", "apple", "android", "linux"] as const) {
      for (const path of [
        "Notes/Idées 🐱.md",
        "CONTACT.md",
        "console/null.md",
        "com.md",
        "my con.md",
        "a.con",
      ]) {
        expect(nameProblem(path, system), `${system} ${path}`).toBeNull();
      }
    }
  });
});

describe("extensions", () => {
  test("the extension is the lower-case end of the file name", () => {
    expect(extensionOf("a/b/Photo.JPG")).toBe("jpg");
    expect(extensionOf("archive.tar.gz")).toBe("gz");
    expect(extensionOf("folder.d/README")).toBe("");
    expect(extensionOf("a/.hidden")).toBe("");
  });

  test("text files are compressible and the others are not", () => {
    for (const ext of [
      "md",
      "markdown",
      "txt",
      "canvas",
      "base",
      "json",
      "csv",
      "tsv",
      "yaml",
      "yml",
      "css",
      "tex",
      "org",
      "MD",
    ]) {
      expect(isCompressible(`folder/file.${ext}`), ext).toBe(true);
    }
    for (const path of [
      "a.png",
      "a.pdf",
      "a.zip",
      "md",
      "a.md.jpg",
      "a.md/b",
    ]) {
      expect(isCompressible(path), path).toBe(false);
    }
  });
});

describe("exclusions", () => {
  test.each<[string, string[], string[]]>([
    [
      "Attachments",
      ["Attachments", "Attachments/a.png", "Attachments/b/c.png"],
      ["Attachments2/a.png", "Notes/Attachments/a.png", "My Attachments"],
    ],
    ["Notes/Private", ["Notes/Private/a.md"], ["Notes/a.md", "Private/a.md"]],
    ["Notes/a.md", ["Notes/a.md"], ["Notes/a.md.bak", "Notes/aXmd"]],
    ["*.pdf", ["a.pdf", ".pdf"], ["docs/a.pdf", "a.pdfx", "a.md"]],
    ["docs/*.pdf", ["docs/a.pdf"], ["docs/b/a.pdf", "a.pdf"]],
    ["**.pdf", ["a.pdf", "docs/b/a.pdf"], ["a.md"]],
    ["*/draft", ["a/draft", "b/draft/c.md"], ["draft", "a/b/draft"]],
    ["**/tmp", ["tmp/a.md", "a/b/tmp"], ["atmp", "a/tmpb", "a/btmp"]],
    ["a/**/z.md", ["a/z.md", "a/b/c/z.md"], ["a/bz.md", "b/a/z.md"]],
    ["/Folder/", ["Folder/a.md"], ["Folders/a.md", "a/Folder/b.md"]],
    ["*-*.md", ["a-b.md", "a-b-c.md"], ["a/b-c.md", "ab.md"]],
    ["Ide\u0301es", ["Id\u00e9es/a.md"], ["Idees/a.md"]],
    ["🐱*", ["🐱.md", "🐱/a.md"], ["🐶.md"]],
    ["Old (1) [x]+", ["Old (1) [x]+/a.md"], ["Old 1 x/a.md", "Old (1) x"]],
    ["", [], ["a.md", "b/c.md"]],
  ])("the pattern %j excludes only what it names", (pattern, yes, no) => {
    for (const path of yes) {
      expect(isExcluded(path, [pattern]), path).toBe(true);
    }
    for (const path of no) {
      expect(isExcluded(path, [pattern]), path).toBe(false);
    }
  });

  test.each([
    ["**.mp4", "Camera/IMG_0001.MP4"],
    ["**.MOV", "clip.mov"],
    ["Archive", "archive/a.md"],
    ["\u00c9t\u00e9", "\u00e9t\u00c9/a.md"],
    ["e\u0301t\u00e9", "\u00c9T\u00c9"],
    // The last sigma of a word has its own small letter.
    ["\u039f\u03a3*", "\u039f\u03a3\u0391.md"],
    ["\u03bf\u03c3", "\u039f\u03a3"],
  ])("the pattern %j excludes %j, whatever the case", (pattern, path) => {
    expect(isExcluded(path, [pattern])).toBe(true);
  });

  test("a pattern with many stars answers at once", () => {
    const start = performance.now();
    expect(isExcluded("a".repeat(1000), ["*a*a*a*a*a**a*a*b"])).toBe(false);
    expect(isExcluded("a".repeat(1000), ["*a*a*a*a*a**a*a*a"])).toBe(true);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  test("one matching pattern is enough", () => {
    expect(isExcluded("b/x.md", ["a", "b"])).toBe(true);
    expect(isExcluded("c/x.md", ["a", "b"])).toBe(false);
    expect(isExcluded("c/x.md", [])).toBe(false);
  });
});

describe("the name of a conflict copy", () => {
  test("the name holds the date, the device and the start of the identifier", () => {
    expect(conflictPath("Notes.md", AT, "Laptop", COPY)).toBe(
      "Notes (conflict 2026-12-27 1432 Laptop 9f3a).md",
    );
    expect(conflictPath("a/b.c/Notes.md", AT, "Laptop", COPY)).toBe(
      "a/b.c/Notes (conflict 2026-12-27 1432 Laptop 9f3a).md",
    );
  });

  test("only the last extension moves to the end", () => {
    expect(conflictPath("a.d/README", AT, "Laptop", COPY)).toBe(
      "a.d/README (conflict 2026-12-27 1432 Laptop 9f3a)",
    );
    expect(conflictPath("archive.tar.gz", AT, "Laptop", COPY)).toBe(
      "archive.tar (conflict 2026-12-27 1432 Laptop 9f3a).gz",
    );
    // Two devices must get the same name, so the case is kept as it is.
    expect(conflictPath("Photo.JPG", AT, "Laptop", COPY)).toBe(
      "Photo (conflict 2026-12-27 1432 Laptop 9f3a).JPG",
    );
  });

  test("the date is in utc on every device", () => {
    for (const zone of ["Pacific/Auckland", "America/Los_Angeles", "UTC"]) {
      vi.stubEnv("TZ", zone);
      expect(
        conflictPath("a.md", Date.UTC(2027, 0, 2, 3, 4), "Phone", COPY),
        zone,
      ).toBe("a (conflict 2027-01-02 0304 Phone 9f3a).md");
    }
  });

  test("a suffix already there is replaced", () => {
    expect(
      conflictPath(
        "a/Notes (conflict 2025-01-02 0304 Phone 1b2c).md",
        AT,
        "Laptop",
        COPY,
      ),
    ).toBe("a/Notes (conflict 2026-12-27 1432 Laptop 9f3a).md");
  });

  test("a suffix is replaced whatever the device was called", () => {
    for (const device of [
      "Laptop",
      "Phone (work)",
      "((",
      "))",
      "a (conflict b",
      "Mac de Zoé",
      "x".repeat(300),
      "",
    ]) {
      const once = conflictPath("Notes.md", AT, device, COPY);
      expect(conflictPath(once, AT + 60_000, "Phone", COPY), device).toBe(
        "Notes (conflict 2026-12-27 1433 Phone 9f3a).md",
      );
    }
  });

  test("what the user wrote after a suffix is kept", () => {
    const suffix = " (conflict 2025-01-02 0304 Phone 1b2c)";
    const added = " (conflict 2026-12-27 1432 Laptop 9f3a)";
    for (const title of [
      `Notes${suffix} (old)`,
      `Notes${suffix} and more (2)`,
      `Notes${suffix} bis`,
      `Notes${suffix} bis (3) to sort`,
      "Notes (conflict 2025-01-02 0304 to discuss)",
    ]) {
      expect(conflictPath(`${title}.md`, AT, "Laptop", COPY)).toBe(
        `${title}${added}.md`,
      );
    }
    // Only the last suffix goes away when a text is between two of them.
    expect(
      conflictPath(`Notes${suffix} bis${suffix}.md`, AT, "Laptop", COPY),
    ).toBe(`Notes${suffix} bis${added}.md`);
    expect(conflictPath(`Notes${suffix}${suffix}`, AT, "Laptop", COPY)).toBe(
      `Notes${added}`,
    );
  });

  test("the copy of a visible file is visible", () => {
    for (const path of [
      " (conflict 2025-01-02 0304 Phone 1b2c).md",
      "a/ (conflict 2025-01-02 0304 Phone 1b2c).md",
      " (restored 2025-01-02 0304).md",
    ]) {
      expect(isHidden(path, ".obsidian"), path).toBe(false);
      for (const made of [
        conflictPath(path, AT, "Laptop", COPY),
        restoredPath(path, AT),
      ]) {
        expect(isHidden(made, ".obsidian"), made).toBe(false);
        expect(extensionOf(made), made).toBe("md");
      }
    }
  });

  test("other parentheses of the title are kept", () => {
    expect(conflictPath("Trip (Rome) (2025).md", AT, "Laptop", COPY)).toBe(
      "Trip (Rome) (2025) (conflict 2026-12-27 1432 Laptop 9f3a).md",
    );
  });

  test("a long title is cut so that the name takes at most 200 bytes", () => {
    const suffix = " (conflict 2026-12-27 1432 Laptop 9f3a).md";
    for (const letter of ["a", "é", "語", "🐱"]) {
      const title = letter.repeat(Math.floor(250 / size(letter)));
      const name = conflictPath(`folder/${title}.md`, AT, "Laptop", COPY).slice(
        7,
      );
      expect(name.endsWith(suffix), name).toBe(true);
      expect(size(name)).toBeLessThanOrEqual(200);
      // Only what one more character needs may stay unused.
      expect(size(name)).toBeGreaterThan(200 - size(letter));
      const kept = name.slice(0, -suffix.length);
      expect(kept).toBe(letter.repeat(kept.length / letter.length));
    }
  });

  test("a name of exactly 200 bytes is not cut", () => {
    const suffix = " (conflict 2026-12-27 1432 Laptop 9f3a).md";
    const title = "t".repeat(200 - suffix.length);
    expect(conflictPath(`${title}.md`, AT, "Laptop", COPY)).toBe(
      title + suffix,
    );
  });

  test("what the device name holds never breaks the path", () => {
    for (const device of [
      "Mac/Book",
      "a\\b",
      "../../etc",
      '10:30 *?<>"|',
      "line\nfeed\0\u007f",
      "Zoe\u0301",
      "non\u00a0breaking\u202fspace",
      "\ud83d",
      "",
      "   ",
      "🐱".repeat(100),
      "x".repeat(1000),
    ]) {
      const path = conflictPath("folder/Notes.md", AT, device, COPY);
      expect(path.startsWith("folder/Notes"), path).toBe(true);
      expect(path.endsWith(" 9f3a).md"), path).toBe(true);
      expect(path.split("/"), path).toHaveLength(2);
      expect(pathProblem(path), path).toBeNull();
      expect(nameProblem(path, "windows"), path).toBeNull();
      expect(nameProblem(path, "android"), path).toBeNull();
      expect(size(nameOf(path)), path).toBeLessThanOrEqual(200);
    }
  });

  test("a device name is cut to 48 bytes, without a space at its end", () => {
    const start = "x".repeat(47);
    for (const [device, shown] of [
      [`${start}yz`, `${start}y`],
      [`${start} z`, start],
      [`${start}é`, start],
    ] as const) {
      expect(conflictPath("a.md", AT, device, COPY)).toBe(
        `a (conflict 2026-12-27 1432 ${shown} 9f3a).md`,
      );
    }
  });

  test("a date that a name cannot show takes the closest one", () => {
    for (const [at, shown] of [
      [-1, "1970-01-01 0000"],
      [8.64e15, "9999-12-31 2359"],
      [1e300, "9999-12-31 2359"],
      [Number.NaN, "1970-01-01 0000"],
    ] as const) {
      expect(restoredPath("a.md", at)).toBe(`a (restored ${shown}).md`);
    }
  });

  test("an extension above 64 bytes is a part of the title", () => {
    const suffix = " (conflict 2026-12-27 1432 Laptop 9f3a)";
    const [longest, longer] = [`.${"e".repeat(63)}`, `.${"e".repeat(64)}`];
    expect(conflictPath(`a${longest}`, AT, "Laptop", COPY)).toBe(
      `a${suffix}${longest}`,
    );
    expect(conflictPath(`a${longer}`, AT, "Laptop", COPY)).toBe(
      `a${longer}${suffix}`,
    );
  });

  test("a very long extension does not pass the limit", () => {
    const path = conflictPath(`a.${"e".repeat(240)}`, AT, "Laptop", COPY);
    expect(size(path)).toBeLessThanOrEqual(200);
    expect(path).toContain("(conflict 2026-12-27 1432 Laptop 9f3a)");
  });

  test("the copy of a very deep file still has a valid path", () => {
    const folder = `${"d".repeat(179)}/`.repeat(5);
    // This copy fits: it stays next to its original.
    expect(conflictPath(`${folder}a.md`, AT, "Laptop", COPY)).toBe(
      `${folder}a (conflict 2026-12-27 1432 Laptop 9f3a).md`,
    );
    const deeper = `${folder}${"e".repeat(110)}/Notes.md`;
    expect(pathProblem(deeper)).toBeNull();
    for (const made of [
      conflictPath(deeper, AT, "Laptop", COPY),
      restoredPath(deeper, AT),
    ]) {
      expect(pathProblem(made), made).toBeNull();
    }
  });

  test("the copy of any valid path is a valid path", () => {
    const random = new Random(99);
    const letters = [
      ..."ab .()-éß語",
      "🐱",
      "👩‍👩‍👧",
      "e\u0323\u0301",
      "\u0301",
      "\u1100",
      "\u1161",
    ];
    const word = (max: number): string => {
      let out = "";
      for (let n = random.int(max) + 1; n > 0; n--) {
        out += random.pick(letters);
      }
      return out;
    };
    let tried = 0;
    for (let i = 0; i < 3000; i++) {
      const path = [word(5), `${word(150)}.md`].join("/").normalize("NFC");
      if (pathProblem(path) !== null) {
        continue;
      }
      tried++;
      const device = word(30);
      for (const made of [
        conflictPath(path, AT, device, COPY),
        restoredPath(path, AT),
      ]) {
        expect(pathProblem(made), JSON.stringify([path, device])).toBeNull();
        expect(size(nameOf(made))).toBeLessThanOrEqual(200);
      }
    }
    expect(tried).toBeGreaterThan(1000);
  });
});

describe("the name of a restored file", () => {
  test("the name holds the utc date before the extension", () => {
    vi.stubEnv("TZ", "Pacific/Auckland");
    expect(restoredPath("a/Notes.md", AT)).toBe(
      "a/Notes (restored 2026-12-27 1432).md",
    );
    expect(restoredPath("README", AT)).toBe(
      "README (restored 2026-12-27 1432)",
    );
  });

  test("a suffix already there is replaced", () => {
    expect(restoredPath("Notes (restored 2025-01-02 0304).md", AT)).toBe(
      "Notes (restored 2026-12-27 1432).md",
    );
  });

  test("a long title is cut between two characters", () => {
    const suffix = " (restored 2026-12-27 1432).md";
    const name = restoredPath(`${"🐱".repeat(60)}.md`, AT);
    expect(name).toBe(
      "🐱".repeat(Math.floor((200 - suffix.length) / 4)) + suffix,
    );
  });
});
