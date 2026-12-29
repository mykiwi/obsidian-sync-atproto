import { afterEach, beforeEach, expect, test } from "vitest";
import { nodeModule } from "../helpers/node.js";

/**
 * What the test uses of the module `node:child_process`.
 */
interface NodeChildProcess {
  /**
   * Run a program to its end, and tell what it printed.
   */
  spawnSync(
    file: string,
    parameters: string[],
    options: { encoding: "utf8" },
  ): { status: number | null; stdout: string; stderr: string };
}

/**
 * What the test uses of the module `node:fs`.
 */
interface NodeFs {
  /**
   * Create a new folder whose name starts with a prefix.
   */
  mkdtempSync(prefix: string): string;

  /**
   * Write a text.
   */
  writeFileSync(path: string, text: string): void;

  /**
   * Delete a folder and what it contains.
   */
  rmSync(path: string, options: { recursive: true }): void;
}

/**
 * The files of this machine, which the tool works with.
 */
const fs = nodeModule<NodeFs>("node:fs");

/**
 * The files of a project that is ready to publish its version 0.2.0.
 */
const READY = {
  "manifest.json": '{ "version": "0.2.0", "minAppVersion": "1.14.0" }',
  "package.json": '{ "version": "0.2.0" }',
  "versions.json": '{ "0.1.0": "1.13.0", "0.2.0": "1.14.0" }',
  "CHANGELOG.md": `# Changelog

## [Unreleased]

## [0.2.0] - 2027-01-15

### Added

- Choose the folders to sync, on each device, before the
  first sync.
- Read the log:

  \`\`\`sh
  obsidian atproto:log
  obsidian atproto:log limit=5
  \`\`\`

### Fixed

A note that two devices rename at once keeps
**both** names.

## [0.1.0] - 2026-12-29

- Sync a vault.
`,
};

/**
 * Where the project of the test is.
 */
let folder: string;

beforeEach(() => {
  const system = nodeModule<{ tmpdir(): string }>("node:os");
  folder = fs.mkdtempSync(`${system.tmpdir()}/release-`);
  change(READY);
});

afterEach(() => {
  fs.rmSync(folder, { recursive: true });
});

/**
 * Write some files of the project.
 *
 * @param files Their texts, by name.
 */
function change(files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(`${folder}/${name}`, text);
  }
}

/**
 * Run the tool on the project.
 *
 * @param mode What to ask for.
 * @param version The version to publish.
 * @returns Whether it went well, and what it printed.
 */
function runTool(mode: "check" | "notes", version: string) {
  const { status, stdout, stderr } = nodeModule<NodeChildProcess>(
    "node:child_process",
  ).spawnSync("node", ["tools/release.mjs", mode, version, folder], {
    encoding: "utf8",
  });
  return { isRight: status === 0, printed: stdout, problems: stderr };
}

test("a version that every file knows is ready", () => {
  expect(runTool("check", "0.2.0")).toEqual({
    isRight: true,
    printed: "Every file is ready for the version 0.2.0.\n",
    problems: "",
  });
});

test.each([
  [
    "manifest.json",
    '{ "version": "0.1.0", "minAppVersion": "1.14.0" }',
    "manifest.json: the version is 0.1.0, and not 0.2.0.",
  ],
  [
    "package.json",
    '{ "version": "0.1.0" }',
    "package.json: the version is 0.1.0, and not 0.2.0.",
  ],
  [
    "versions.json",
    '{ "0.1.0": "1.13.0" }',
    'versions.json: it must say "0.2.0": "1.14.0".',
  ],
  [
    "versions.json",
    '{ "0.2.0": "1.13.0" }',
    'versions.json: it must say "0.2.0": "1.14.0".',
  ],
  [
    "CHANGELOG.md",
    READY["CHANGELOG.md"].replace("## [0.2.0] - 2027-01-15", "## [0.2.0]"),
    'CHANGELOG.md: there is no title "## [0.2.0] - ", with a date.',
  ],
  [
    "CHANGELOG.md",
    "## [Unreleased]\n\n## [0.2.0] - 2027-01-15\n\n## [0.1.0] - 2026-12-29\n",
    "CHANGELOG.md: nothing is written under 0.2.0.",
  ],
  [
    "CHANGELOG.md",
    READY["CHANGELOG.md"].replace("[Unreleased]\n", "[Unreleased]\n\n- More."),
    "CHANGELOG.md: some changes are under Unreleased, and not 0.2.0.",
  ],
])("a version is not ready when %s is wrong: %s", (name, text, problem) => {
  change({ [name]: text });

  expect(runTool("check", "0.2.0")).toEqual({
    isRight: false,
    printed: "",
    problems: `${problem}\n`,
  });
});

test.each(["v0.2.0", "0.2", "0.2.0-beta.1", "0.02.0", "main"])(
  "a tag that Obsidian would not find is refused: %s",
  (tag) => {
    const { isRight, problems } = runTool("check", tag);

    expect(isRight).toBe(false);
    expect(problems).toContain(`"${tag}" is not a version.`);
  },
);

test("the notes hold one version, with each paragraph on one line", () => {
  expect(runTool("notes", "0.2.0").printed).toBe(`### Added

- Choose the folders to sync, on each device, before the first sync.
- Read the log:

  \`\`\`sh
  obsidian atproto:log
  obsidian atproto:log limit=5
  \`\`\`

### Fixed

A note that two devices rename at once keeps **both** names.
`);
});

test("there are no notes for a version that the changelog does not know", () => {
  expect(runTool("notes", "0.3.0")).toEqual({
    isRight: false,
    printed: "",
    problems: "CHANGELOG.md says nothing of the version 0.3.0.\n",
  });
});
