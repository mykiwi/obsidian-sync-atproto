/**
 * Get a version ready to be published.
 *
 * Usage: node tools/release.mjs check|notes [version] [folder of the project]
 *
 * - `check` says which files do not know the version yet. It writes nothing.
 * - `notes` prints what the changelog says of the version, for the page of the
 *   release.
 *
 * Without a version, it is the one of manifest.json.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The only form of a version that Obsidian accepts, also as the name of a tag.
 */
const VERSION = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/;

/**
 * A line of Markdown that never goes on with the next one: an empty one, a
 * title, a row of a table, or the edge of a block of code.
 */
const ALONE = /^\s*(?:$|#{1,6}\s|\||```)/;

/**
 * A line of Markdown that starts something: an item of a list, or a quote.
 */
const START = /^\s*(?:[-*+>]|\d+[.)])\s/;

/**
 * A version in the changelog.
 *
 * @typedef {object} Section
 * @property {string} title The line that starts it.
 * @property {string} text What follows, up to the next version.
 */

/**
 * Find a version in the changelog.
 *
 * @param {string} changelog The whole text.
 * @param {string} name The version, or `Unreleased`.
 * @returns {Section | null} What it says, or `null` when it is not there.
 */
function findSection(changelog, name) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`## [${name}]`));
  if (start === -1) {
    return null;
  }
  const next = lines.findIndex(
    (line, index) => index > start && line.startsWith("## "),
  );
  return {
    title: lines[start] ?? "",
    text: lines
      .slice(start + 1, next === -1 ? undefined : next)
      .join("\n")
      .trim(),
  };
}

/**
 * Put each paragraph on one line. The page of a release shows every end of line
 * of its notes, even in the middle of a sentence.
 *
 * @param {string} text The Markdown, as the formatter cut it.
 * @returns {string} The same Markdown, without these cuts.
 */
function unwrap(text) {
  /**
   * The lines to keep.
   *
   * @type {string[]}
   */
  const lines = [];
  let isCode = false;
  for (const line of text.split("\n")) {
    const previous = lines.at(-1) ?? "";
    if (
      isCode ||
      START.test(line) ||
      ALONE.test(line) ||
      ALONE.test(previous)
    ) {
      lines.push(line);
    } else {
      lines[lines.length - 1] = `${previous} ${line.trim()}`;
    }
    if (/^\s*```/.test(line)) {
      isCode = !isCode;
    }
  }
  return lines.join("\n");
}

/**
 * Look for what would make the release wrong.
 *
 * @param {string} version The version to publish.
 * @param {(name: string) => string} read How to read a text of the project.
 * @returns {string[]} The problems, one sentence each.
 */
function findProblems(version, read) {
  if (!VERSION.test(version)) {
    return [`"${version}" is not a version. Obsidian only accepts 1.2.3.`];
  }
  /**
   * What is wrong.
   *
   * @type {string[]}
   */
  const problems = [];
  for (const name of ["manifest.json", "package.json"]) {
    const { version: given } = JSON.parse(read(name));
    if (given !== version) {
      problems.push(`${name}: the version is ${given}, and not ${version}.`);
    }
  }
  const { minAppVersion } = JSON.parse(read("manifest.json"));
  if (JSON.parse(read("versions.json"))[version] !== minAppVersion) {
    problems.push(
      `versions.json: it must say "${version}": "${minAppVersion}".`,
    );
  }
  const changelog = read("CHANGELOG.md");
  const section = findSection(changelog, version);
  if (!/^## \[[^\]]+\] - \d{4}-\d{2}-\d{2}$/.test(section?.title ?? "")) {
    problems.push(
      `CHANGELOG.md: there is no title "## [${version}] - ", with a date.`,
    );
  }
  if (section?.text === "") {
    problems.push(`CHANGELOG.md: nothing is written under ${version}.`);
  }
  if (findSection(changelog, "Unreleased")?.text) {
    problems.push(
      `CHANGELOG.md: some changes are under Unreleased, and not ${version}.`,
    );
  }
  return problems;
}

/**
 * What to do, for which version, and where the project is.
 */
const [mode, given, root = "."] = process.argv.slice(2);

/**
 * Read a text of the project.
 *
 * @param {string} name The path from the folder of the project.
 * @returns {string} The whole text.
 */
const read = (name) => readFileSync(join(root, name), "utf8");

/**
 * The version to publish.
 *
 * @type {string}
 */
const version = given ?? JSON.parse(read("manifest.json")).version;
if (mode === "check") {
  const problems = findProblems(version, read);
  for (const problem of problems) {
    console.error(problem);
  }
  if (problems.length > 0) {
    process.exit(1);
  }
  console.log(`Every file is ready for the version ${version}.`);
} else if (mode === "notes") {
  const section = findSection(read("CHANGELOG.md"), version);
  if (!section?.text) {
    console.error(`CHANGELOG.md says nothing of the version ${version}.`);
    process.exit(1);
  }
  console.log(unwrap(section.text));
} else {
  console.error("Say what you want: check or notes.");
  process.exit(1);
}
