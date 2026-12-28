/**
 * Fail when the documentation names a file, a task or a test that is not there.
 *
 * Usage: node tools/check-docs.mjs [folder of the project]
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * The folder of the project.
 */
const root = resolve(process.argv[2] ?? ".");

/**
 * Read a text of the project.
 *
 * @param {string} name The path from the folder of the project.
 * @returns {string} The whole text.
 */
function read(name) {
  return readFileSync(join(root, name), "utf8");
}

/**
 * The documents to check.
 */
const docs = [
  "README.md",
  "CHANGELOG.md",
  "CLAUDE.md",
  ...readdirSync(join(root, "docs"))
    .filter((name) => name.endsWith(".md"))
    .map((name) => `docs/${name}`),
];

/**
 * The names of the tasks that mise can run.
 */
const tasks = new Set(
  [...read("mise.toml").matchAll(/^\[tasks\.(?:"([^"]+)"|([\w-]+))\]/gm)].map(
    (match) => match[1] ?? match[2],
  ),
);

/**
 * The code of all the tests, on one line because a title can be cut.
 */
const tests = readdirSync(join(root, "tests"), {
  encoding: "utf8",
  recursive: true,
})
  .filter((name) => name.endsWith(".ts"))
  .map((name) => read(`tests/${name}`))
  .join("\n")
  .replace(/\s+/g, " ");

/**
 * Determine if git ignores a path, which can then be missing.
 *
 * @param {string} path The path from the folder of the project.
 * @returns {boolean} Whether a task creates it, and git leaves it out.
 */
function ignored(path) {
  try {
    execFileSync("git", ["check-ignore", "-q", path], { cwd: root });
    return true;
  } catch {
    return false;
  }
}

/**
 * What the documents get wrong, one sentence each.
 *
 * @type {string[]}
 */
const problems = [];
for (const doc of docs) {
  const text = read(doc);
  for (const [, task = ""] of text.matchAll(/mise run ([\w:-]+)/g)) {
    if (!tasks.has(task)) {
      problems.push(`${doc}: there is no task "${task}".`);
    }
  }
  for (const [, path = ""] of text.matchAll(
    /`((?:src|tests|tools|docs|lexicons|dist(?:-dev)?)\/[\w./-]*)`/g,
  )) {
    if (!existsSync(join(root, path)) && !ignored(path)) {
      problems.push(`${doc}: there is no file "${path}".`);
    }
  }
  // A document quotes a test as: test "title".
  for (const [, title = ""] of text.matchAll(/\btest "([^"]+)"/g)) {
    if (!tests.includes(title.replace(/\s+/g, " "))) {
      problems.push(`${doc}: there is no test "${title}".`);
    }
  }
}
for (const problem of problems) {
  console.error(problem);
}
if (problems.length > 0) {
  process.exit(1);
}
console.log(`${docs.length} documents name only what exists.`);
