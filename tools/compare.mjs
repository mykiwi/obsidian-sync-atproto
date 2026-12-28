/**
 * Compare this plugin with the others that sync through the AT Protocol.
 *
 * Usage: node tools/compare.mjs check|write, or update <id of a plugin>
 *
 * - `check` says what changed in the other plugins since they were compared,
 *   and which rows to read again. It writes nothing.
 * - `update` does the same, then notes in docs/comparison.json the last version
 *   of a plugin, and where the lines that prove its cells are now.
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
 * @property {string[]} proofs The lines of its code that prove it, as in `src/main.ts#L10-L20`.
 */

/**
 * A row of the table.
 *
 * @typedef {object} Row
 * @property {string} feature What is compared.
 * @property {string} own What this plugin does.
 * @property {string} [search] The words, as a regular expression, that the code would hold if a plugin got the feature.
 * @property {Record<string, Cell>} others What each other plugin does, by identifier.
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
 * @property {Row[]} rows The features.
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
 * Get the address of some lines, at a version that never changes.
 *
 * @param {Plugin} plugin The plugin, at this version.
 * @param {string} proof The path and the lines.
 * @returns {string} The link to GitHub.
 */
function linkTo({ repo, commit }, proof) {
  return `https://github.com/${repo}/blob/${commit}/${proof}`;
}

/**
 * Write the links to the code that proves each cell.
 *
 * @param {Comparison} comparison What the table shows.
 * @returns {string} A comment, which the README does not show.
 */
function describeProofs({ plugins, rows }) {
  const parts = rows.map(({ feature, search, others }) => {
    const cells = plugins.map((plugin) => {
      const { text = "?", proofs = [] } = others[plugin.id] ?? {};
      const links = proofs.map((proof) => `  ${linkTo(plugin, proof)}`);
      return [`- ${plugin.name}: ${text}`, ...links].join("\n");
    });
    const words = search ? ` (to find it in a new version: ${search})` : "";
    return [`${feature}${words}`, ...cells].join("\n");
  });
  return `<!--
The code that proves each cell. Generated from docs/comparison.json.

${parts.join("\n\n")}
-->`;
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

${describeProofs(comparison)}

</details>`;
}

/**
 * Find some lines of a file in another version of it.
 *
 * @param {string} proof The path and the lines, in the old version.
 * @param {string[]} diff What `git diff --unified=0` says of this file.
 * @returns {{ isSame: boolean; proof: string }} Whether these lines did not change, and where they are now.
 */
export function followLines(proof, diff) {
  const [path = "", lines = ""] = proof.split("#");
  const [first = 1, last = first] = (lines.match(/\d+/g) ?? []).map(Number);
  let isSame = true;
  let moved = 0;
  for (const line of diff) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (!hunk) {
      continue;
    }
    const [start = 0, removed = 1, added = 1] = hunk
      .slice(1)
      .map((text) => (text === undefined ? undefined : Number(text)));
    // Without any removed line, the new ones come after the line `start`.
    const end = removed === 0 ? start : start + removed - 1;
    if (end < first) {
      moved += added - removed;
    } else if (removed === 0 ? start < last : start <= last) {
      isSame = false;
    }
  }
  const [from, to] = [first + moved, last + moved];
  return {
    isSame,
    proof: `${path}#L${from}${to > from ? `-L${to}` : ""}`,
  };
}

/**
 * Say what changed in a plugin since it was compared.
 *
 * @param {Plugin} plugin The plugin, at the version of the table. It gets the last one.
 * @param {Row[]} rows The features of the table. Their proofs move to this version.
 * @param {string} folder Where to copy its repository.
 */
function checkPlugin(plugin, rows, folder) {
  const { id, name, repo, version, commit } = plugin;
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
  const inCopy = git.bind(null, "-C", copy);
  const [head = "", date = ""] = inCopy(
    ...["log", "-1", "--format=%H%n%cs", latest],
  );
  const compare = ["diff", "--unified=0", "--no-renames", commit, head, "--"];
  Object.assign(plugin, {
    version: latest.replace("v", ""),
    date,
    commit: head,
  });
  console.log(`✗ ${name}: ${version} → ${latest}, ${date}
  ${url}/compare/${commit}...${latest}
  Read again, because these lines changed:`);
  const same = new Set();
  for (const row of rows) {
    const cell = row.others[id];
    const found = (cell?.proofs ?? []).map((proof) =>
      followLines(proof, inCopy(...compare, proof.split("#")[0] ?? "")),
    );
    if (cell) {
      cell.proofs = found.map(({ proof }) => proof);
    }
    const changed = found.filter(({ isSame }) => !isSame);
    if (changed.length === 0) {
      same.add(row);
      continue;
    }
    console.log(`  - ${row.feature}: ${cell?.text}`);
    for (const { proof } of changed) {
      console.log(`    ${linkTo(plugin, proof)}`);
    }
  }
  console.log("  Maybe added since, because new lines hold the words:");
  const code = inCopy(...compare, "*.ts", "*.json", ":!*test*", ":!*lock*");
  const added = code.filter((line) => /^\+(?!\+\+)/.test(line));
  for (const { feature, search, others } of rows) {
    if (!search || others[id]?.text.startsWith("✅")) {
      continue;
    }
    const words = new RegExp(search, "i");
    const lines = added.filter((line) => words.test(line));
    if (lines.length > 0) {
      console.log(`  - ${feature}: ${others[id]?.text}`);
      for (const line of lines.slice(0, 3)) {
        console.log(`    ${line.slice(0, 100)}`);
      }
    }
  }
  console.log(`  Nothing to read for the ${same.size} other rows.
  Commits:`);
  const range = `${commit}..${head}`;
  for (const line of inCopy("log", "--format=%h %cs %s", range)) {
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
  const [action, chosen] = process.argv.slice(2);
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
  } else if (action === "check" || (action === "update" && chosen)) {
    /**
     * What was compared last time.
     *
     * @type {Comparison}
     */
    const comparison = JSON.parse(readFromDisk("docs/comparison.json"));
    const folder = mkdtempSync(join(tmpdir(), "compare-"));
    try {
      for (const plugin of comparison.plugins) {
        if (action === "check" || plugin.id === chosen) {
          checkPlugin(plugin, comparison.rows, folder);
        }
      }
      if (action === "check") {
        await checkDirectory(comparison);
      } else {
        const text = JSON.stringify(comparison, null, 2);
        writeFileSync("docs/comparison.json", `${text}\n`);
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  } else {
    console.error(
      "Usage: node tools/compare.mjs check|write, or update <plugin>",
    );
    process.exit(1);
  }
}
