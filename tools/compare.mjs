/**
 * Compare this plugin with the others that sync through the AT Protocol.
 *
 * Usage: node tools/compare.mjs check|write
 *
 * - `check` says what changed in the other plugins since they were compared,
 *   and which rows to read again. It writes nothing.
 * - `write` puts the table of docs/comparison.json in the README.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * What another plugin does for a feature.
 *
 * @typedef {object} Cell
 * @property {string} text What the table shows.
 * @property {string[]} [files] The files of its code that prove it.
 */

/**
 * A plugin, at the version that was read.
 *
 * @typedef {object} Plugin
 * @property {string} id Its identifier in the directory of Obsidian.
 * @property {string} name Its name.
 * @property {string} repo Its repository on GitHub.
 * @property {string} version The version that was read.
 * @property {string} date The day of this version.
 * @property {string} commit The commit of this version.
 */

/**
 * The whole comparison.
 *
 * @typedef {object} Comparison
 * @property {string} date The day when the plugins were compared.
 * @property {Plugin[]} plugins The other plugins, in the order of the table.
 * @property {string[]} ignored The plugins of the directory that do not sync a vault.
 * @property {{ feature: string; own: string; others: Record<string, Cell> }[]} rows The features.
 */

/**
 * The marks around the table in the README.
 */
const MARKS = ["<!-- comparison -->", "<!-- /comparison -->"];

/**
 * The list of the plugins that Obsidian offers.
 */
const DIRECTORY =
  "https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-plugins.json";

/**
 * What the description of a plugin for the AT Protocol holds.
 */
const SUBJECT = /at ?proto|bluesky|\bpds\b|atmosphere account/i;

/**
 * Call git.
 *
 * @param {...string} parameters What follows `git`.
 * @returns {string[]} The lines of its answer.
 */
function git(...parameters) {
  const answer = execFileSync("git", parameters, { encoding: "utf8" });
  return answer.split("\n").filter(Boolean);
}

/**
 * Read a text of the project.
 *
 * @param {string} path The path from the folder of the project.
 * @returns {string} The whole text.
 */
function readFromDisk(path) {
  return readFileSync(path, "utf8");
}

/**
 * Write the table as Markdown.
 *
 * @param {(path: string) => string} read How to read a text of the project.
 * @returns {string} The text to put between the marks, before the formatter.
 */
export function describeComparison(read) {
  /**
   * What to show.
   *
   * @type {Comparison}
   */
  const comparison = JSON.parse(read("docs/comparison.json"));
  const { date, plugins, rows } = comparison;
  const { version } = JSON.parse(read("manifest.json"));
  const lines = [
    [
      "",
      "This plugin",
      ...plugins.map(
        ({ name, repo }) => `[${name}](https://github.com/${repo})`,
      ),
    ],
    ["---", "---", ...plugins.map(() => "---")],
    [
      "Version compared",
      `${version}, not published yet`,
      ...plugins.map((one) => `${one.version}, ${one.date}`),
    ],
    ...rows.map(({ feature, own, others }) => [
      feature,
      own,
      ...plugins.map(({ id }) => others[id]?.text ?? "?"),
    ]),
  ];
  return `<details>
<summary>Compare with the other plugins that sync through the AT Protocol</summary>

Compared on ${date}, by reading the code of each version. Nothing was run. A
newer version may do more: tell us when a line is wrong.

✅ yes · ⚠️ in part · ❌ no

<!-- oxfmt-ignore -->

${lines.map((cells) => `| ${cells.join(" | ")} |`).join("\n")}

</details>`;
}

/**
 * Say what changed in a plugin since it was compared.
 *
 * @param {Plugin} plugin The plugin, at the version of the table.
 * @param {Comparison["rows"]} rows The features of the table.
 * @param {string} folder Where to copy its repository.
 */
function checkPlugin({ id, name, repo, version, commit }, rows, folder) {
  const url = `https://github.com/${repo}`;
  const tags = git("ls-remote", "--tags", "--refs", "--sort=-v:refname", url);
  const latest = tags
    .map((line) => line.split("refs/tags/")[1] ?? "")
    .find((tag) => /^v?\d+\.\d+\.\d+$/.test(tag));
  if (!latest || latest.replace("v", "") === version) {
    console.log(`✓ ${name}: ${version} is still the last version`);
    return;
  }
  const copy = join(folder, id);
  git("clone", "--quiet", "--filter=blob:none", "--no-checkout", url, copy);
  const range = `${commit}..${latest}`;
  const changed = git("-C", copy, "diff", "--name-only", commit, latest);
  const [head] = git("-C", copy, "log", "-1", "--format=%H, %cs", latest);
  console.log(`✗ ${name}: ${version} → ${latest} (${head})
  ${url}/compare/${commit}...${latest}`);
  const touched = rows.filter((row) =>
    row.others[id]?.files?.some((file) => changed.includes(file)),
  );
  const missing = rows.filter(
    (row) => !touched.includes(row) && !row.others[id]?.text.startsWith("✅"),
  );
  console.log("  Read again, because the code that proves them changed:");
  for (const { feature, others } of touched) {
    console.log(`  - ${feature}: ${others[id]?.text}`);
  }
  console.log("  Maybe added since, look at the commits below:");
  for (const { feature } of missing) {
    console.log(`  - ${feature}`);
  }
  console.log("  Commits:");
  for (const line of git("-C", copy, "log", "--format=%h %cs %s", range)) {
    console.log(`    ${line}`);
  }
}

/**
 * Say which plugins of the directory are not in the comparison.
 *
 * @param {Comparison} comparison The plugins that are known.
 */
async function checkDirectory({ plugins, ignored }) {
  const response = await fetch(DIRECTORY);
  if (!response.ok) {
    console.log(`✗ The directory of Obsidian answered ${response.status}`);
    return;
  }
  /**
   * The plugins of the directory.
   *
   * @type {{ id: string; name: string; repo: string; description: string }[]}
   */
  const all = await response.json();
  const known = new Set([...plugins.map(({ id }) => id), ...ignored]);
  const others = all.filter(
    ({ id, name, description }) =>
      !known.has(id) && SUBJECT.test(`${id} ${name} ${description}`),
  );
  for (const { id, repo, description } of others) {
    console.log(`? ${id}: https://github.com/${repo}\n  ${description}`);
  }
  if (others.length === 0) {
    console.log("✓ No other plugin in the directory of Obsidian");
  }
}

if (import.meta.main) {
  const [action] = process.argv.slice(2);
  if (action === "write") {
    const readme = readFileSync("README.md", "utf8");
    const [before, rest] = readme.split(MARKS[0] ?? "");
    const after = rest?.split(MARKS[1] ?? "")[1];
    if (after === undefined) {
      throw new Error(`README.md needs ${MARKS.join(" and ")}.`);
    }
    const table = [MARKS[0], describeComparison(readFromDisk), MARKS[1]].join(
      "\n\n",
    );
    writeFileSync("README.md", `${before}${table}${after}`);
  } else if (action === "check") {
    /**
     * What was compared last time.
     *
     * @type {Comparison}
     */
    const comparison = JSON.parse(readFromDisk("docs/comparison.json"));
    const folder = mkdtempSync(join(tmpdir(), "compare-"));
    try {
      for (const plugin of comparison.plugins) {
        checkPlugin(plugin, comparison.rows, folder);
      }
      await checkDirectory(comparison);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  } else {
    console.error("Usage: node tools/compare.mjs check|write");
    process.exit(1);
  }
}
