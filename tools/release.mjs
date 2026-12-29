/**
 * Publish a version.
 *
 * Usage: node tools/release.mjs publish|check|notes|attach [version]
 *
 * - `publish` asks once, then publishes the main of GitHub: it writes the
 *   version in the files, pushes its tag, waits for GitHub to publish it, and
 *   pushes main. Then the mirror on Tangled gets main, the tag and the files.
 *   It works in a folder of its own, and changes nothing in this one. Without a
 *   version, it takes the next one.
 * - `check` says which files do not know the version yet. It writes nothing.
 * - `notes` prints what the changelog says of the version, for the page of the
 *   release.
 * - `attach` gives the files of a version to its tag on Tangled, when `publish`
 *   could not. It needs the version.
 *
 * Without a version, `check` and `notes` take the one of manifest.json.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout } from "node:timers/promises";

/**
 * The repository that publishes, and that Obsidian downloads from.
 */
const REPOSITORY = "mykiwi/obsidian-sync-atproto";

/**
 * Where to ask GitHub how the publication goes, and the time between two
 * questions, in milliseconds. Without an account, it answers 60 times an hour.
 * The tests have their own values.
 */
const { GITHUB_API_URL = "https://api.github.com", RELEASE_PAUSE = "30000" } =
  process.env;

/**
 * How many times to ask GitHub before giving up.
 */
const QUESTIONS = 60;

/**
 * How many times GitHub can say that nothing has started. It takes seconds,
 * unless something is wrong.
 */
const QUESTIONS_TO_START = 10;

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
 * Read a text of the project.
 *
 * @param {string} name The path from the folder of the project.
 * @returns {string} The whole text.
 */
function read(name) {
  return readFileSync(name, "utf8");
}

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
 * @returns {string[]} The problems, one sentence each.
 */
function findProblems(version) {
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
 * Ask git something.
 *
 * @param {...string} parameters What follows `git`.
 * @returns {string} Its answer.
 */
function git(...parameters) {
  return execFileSync("git", parameters, { encoding: "utf8" }).trimEnd();
}

/**
 * Determine if a commit is already a part of another one.
 *
 * @param {string} commit The one that may be older.
 * @param {string} later The one that may hold it.
 * @returns {boolean} Whether it does. A commit that is not on this machine is
 *   not a part of one that is.
 */
function isPartOf(commit, later) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", commit, later], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the main of a repository as it is now.
 *
 * @param {string} address The address of the repository.
 * @returns {string} The last commit of main.
 */
function fetchMain(address) {
  git("fetch", "--quiet", "--no-tags", address, "main");
  return git("rev-parse", "FETCH_HEAD");
}

/**
 * List the versions that have a tag, with their commits.
 *
 * @param {string} address The address of the repository.
 * @returns {Map<string, string>} The commit of each version.
 */
function listVersions(address) {
  /**
   * The commit of each version.
   *
   * @type {Map<string, string>}
   */
  const versions = new Map();
  for (const line of git("ls-remote", "--tags", address).split("\n")) {
    // The commit of an annotated tag comes after the tag, with this end.
    const [commit = "", name = ""] = line.replace("^{}", "").split("\t");
    const version = name.replace("refs/tags/", "");
    if (VERSION.test(version)) {
      versions.set(version, commit);
    }
  }
  return versions;
}

/**
 * Run a program, and show what it says.
 *
 * @param {string} program What to run.
 * @param {...string} parameters What follows its name.
 */
function run(program, ...parameters) {
  execFileSync(program, parameters, { stdio: "inherit" });
}

/**
 * Determine if a version is newer than another one.
 *
 * @param {string} version The one that should be newer.
 * @param {string} last The other one.
 * @returns {boolean} Whether it comes after.
 */
function comesAfter(version, last) {
  return version.localeCompare(last, "en", { numeric: true }) > 0;
}

/**
 * Choose the version that follows another one, from what the changelog says of
 * the changes. A new major version is a choice that only a person makes.
 *
 * @param {string} version What was published last.
 * @param {string} changes What is written under Unreleased.
 * @returns {string} A patch when there are only corrections, or a minor one.
 */
function nextVersion(version, changes) {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  const titles = changes.match(/^### .+$/gm) ?? [];
  return titles.length > 0 && titles.every((title) => title === "### Fixed")
    ? `${major}.${minor}.${patch + 1}`
    : `${major}.${minor + 1}.0`;
}

/**
 * Write the version in every file of the current folder that holds it.
 *
 * @param {string} version The version to publish.
 */
function writeVersion(version) {
  const manifest = JSON.parse(read("manifest.json"));
  const texts = {
    "manifest.json": { ...manifest, version },
    "package.json": { ...JSON.parse(read("package.json")), version },
    "versions.json": {
      ...JSON.parse(read("versions.json")),
      [version]: manifest.minAppVersion,
    },
  };
  for (const [name, content] of Object.entries(texts)) {
    writeFileSync(name, `${JSON.stringify(content, null, 2)}\n`);
  }
  // This country writes its dates as the changelog does.
  const today = new Date().toLocaleDateString("sv-SE");
  writeFileSync(
    "CHANGELOG.md",
    read("CHANGELOG.md").replace(
      /^## \[Unreleased\]$/m,
      `## [Unreleased]\n\n## [${version}] - ${today}`,
    ),
  );
  // The table of the README shows the version.
  run("node", "tools/compare.mjs", "write");
  run("oxfmt", "README.md");
}

/**
 * Make a commit in a temporary folder.
 *
 * @param {string} start The commit to start from.
 * @param {() => void} act What makes the commit, in this folder.
 * @returns {string} The new commit.
 */
function commitElsewhere(start, act) {
  const home = process.cwd();
  const folder = mkdtempSync(join(tmpdir(), "obsidian-sync-atproto-release-"));
  git("worktree", "add", "--quiet", "--detach", folder, start);
  try {
    process.chdir(folder);
    act();
    return git("rev-parse", "HEAD");
  } finally {
    process.chdir(home);
    git("worktree", "remove", "--force", folder);
  }
}

/**
 * Follow a commit with the one of a release.
 *
 * @param {string} version The version to publish.
 * @param {string} main The commit to publish.
 * @returns {string} The commit that follows it, where the files know the
 *   version.
 */
function commitVersion(version, main) {
  return commitElsewhere(main, () => {
    writeVersion(version);
    const problems = findProblems(version);
    if (problems.length > 0) {
      throw new Error(problems.join("\n"));
    }
    git("commit", "--quiet", "-a", "-m", `🔖 chore(release): ${version}`);
  });
}

/**
 * Wait until GitHub has published a commit, or refused to.
 *
 * @param {string} commit The commit of the tag.
 * @returns {Promise<{ conclusion: string; html_url: string } | "late" | "absent">}
 *   How it ended and the page that tells more, or why nobody knows.
 */
async function waitForGitHub(commit) {
  const address = `${GITHUB_API_URL}/repos/${REPOSITORY}/actions/workflows/release.yml/runs?head_sha=${commit}&per_page=1`;
  let absences = 0;
  for (let question = 0; question < QUESTIONS; question++) {
    if (question > 0) {
      await setTimeout(Number(RELEASE_PAUSE));
    }
    try {
      const response = await fetch(address);
      const { workflow_runs: runs } =
        /**
         * What GitHub answers.
         *
         * @type {{ workflow_runs?: { status: string; conclusion: string; html_url: string }[] }}
         */
        (await response.json());
      if (runs?.[0]?.status === "completed") {
        return runs[0];
      }
      if (runs?.length === 0 && ++absences === QUESTIONS_TO_START) {
        return "absent";
      }
    } catch {
      // The network was cut. The next question may go through.
    }
  }
  return "late";
}

/**
 * Ask a question whose answer is yes or no.
 *
 * @param {string} question What to ask, with a space at its end.
 * @returns {Promise<boolean>} Whether the answer is yes.
 */
async function confirm(question) {
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    // Without a terminal, nobody answers, and that is not a yes.
    const answer = await Promise.race([
      terminal.question(question),
      once(terminal, "close").then(() => ""),
    ]);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    terminal.close();
  }
}

/**
 * Find what was written under a version after it was published. This happens
 * when a pull request is older than the version, and merged after it: git puts
 * its line where the list was.
 *
 * @param {string} changelog The changelog now.
 * @param {string} version The version that is published.
 * @param {string} commit The commit that was published.
 * @returns {string[]} The lines that the published changelog did not have.
 */
function findLateLines(changelog, version, commit) {
  const published = findSection(git("show", `${commit}:CHANGELOG.md`), version);
  const before = unwrap(published?.text ?? "").split("\n");
  const now = unwrap(findSection(changelog, version)?.text ?? "").split("\n");
  return now.filter((line) => !before.includes(line));
}

/**
 * Give its tag to the next version, which starts the publication on GitHub.
 *
 * @param {string} github The address of the repository.
 * @param {string} main The commit to publish.
 * @param {Map<string, string>} versions The commits of the versions that have a
 *   tag.
 * @param {string} [wanted] The version to publish. Without it, the next one.
 * @returns {Promise<string | null>} The version, or `null` when the answer is no.
 *
 * @throws {Error} When there is nothing to publish, or not as this version.
 */
async function startVersion(github, main, versions, wanted) {
  // A version that was taken back from main keeps its number.
  const last = [
    String(JSON.parse(git("show", `${main}:manifest.json`)).version),
    ...versions.keys(),
  ].reduce((one, other) => (comesAfter(other, one) ? other : one));
  const changelog = git("show", `${main}:CHANGELOG.md`);
  const late = findLateLines(changelog, last, versions.get(last) ?? main);
  if (late.length > 0) {
    console.error(
      `Under ${last}, CHANGELOG.md has lines that came after it. If they are new, move them under Unreleased:\n${late.join("\n")}\n`,
    );
  }
  const changes = findSection(changelog, "Unreleased")?.text;
  if (!changes) {
    throw new Error("On GitHub, CHANGELOG.md has nothing under Unreleased.");
  }
  const version = wanted ?? nextVersion(last, changes);
  if (!VERSION.test(version) || !comesAfter(version, last)) {
    throw new Error(`"${version}" is not a version that comes after ${last}.`);
  }
  console.log(`${unwrap(changes)}\n`);
  if (!(await confirm(`Publish this as ${version}? (y/N) `))) {
    console.log("Nothing was changed.");
    return null;
  }
  if (fetchMain(github) !== main) {
    throw new Error("main changed on GitHub meanwhile. Run the command again.");
  }
  const commit = commitVersion(version, main);
  git("tag", "--force", "-a", version, "-m", version, commit);
  run("git", "push", "--quiet", github, `refs/tags/${version}`);
  return version;
}

/**
 * A file of a release, as GitHub describes it.
 *
 * @typedef {object} PublishedFile
 * @property {string} name Its name.
 * @property {string} browser_download_url Where to download it.
 * @property {string | null} [digest] The hash of its content, after `sha256:`.
 */

/**
 * Ask the command line of Tangled something about a repository.
 *
 * @param {string} mirror The address of the repository on Tangled.
 * @param {...string} parameters What follows `tangled`.
 * @returns {string} Its answer.
 *
 * @throws {Error} When it is not installed, or when it fails. It tells why
 *   itself, in the terminal.
 */
function tangled(mirror, ...parameters) {
  try {
    return execFileSync("tangled", ["--repo", mirror, ...parameters], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
  } catch (error) {
    const isAbsent =
      error instanceof Error && "code" in error && error.code === "ENOENT";
    throw new Error(
      isAbsent
        ? "The command line of Tangled is not installed: mise install"
        : `tangled ${parameters.slice(0, 2).join(" ")} failed.`,
      { cause: error },
    );
  }
}

/**
 * Download a file of a release, and check that it is the one that GitHub
 * published.
 *
 * @param {PublishedFile} file The file, as GitHub describes it.
 * @returns {Promise<Buffer>} Its content.
 *
 * @throws {Error} When GitHub does not give it, or gives something else.
 */
async function download({ name, digest, browser_download_url: address }) {
  const response = await fetch(address);
  if (!response.ok) {
    throw new Error(`GitHub did not give ${name}.`);
  }
  const content = Buffer.from(await response.arrayBuffer());
  const hash = createHash("sha256").update(content).digest("hex");
  if (digest !== `sha256:${hash}`) {
    throw new Error(`GitHub gave another ${name} than the one it published.`);
  }
  return content;
}

/**
 * Attach the files of a version to its tag on Tangled, as GitHub published
 * them: nothing is built again. A file that the tag already has is left alone,
 * so that the same command can go on after a failure.
 *
 * @param {string} version The version, whose tag is on Tangled.
 * @param {string} mirror The address of the repository on Tangled.
 *
 * @throws {Error} When GitHub does not give the files, or when Tangled does not
 *   take them.
 */
async function attachFiles(version, mirror) {
  /**
   * What the tag already has.
   *
   * @type {{ value: { name: string } }[]}
   */
  const attached = JSON.parse(
    tangled(mirror, "artifact", "list", "--tag", version, "--template", "json"),
  );
  const names = new Set(attached.map(({ value }) => value.name));
  const response = await fetch(
    `${GITHUB_API_URL}/repos/${REPOSITORY}/releases/tags/${version}`,
  );
  const { assets = [] } =
    /**
     * What GitHub answers.
     *
     * @type {{ assets?: PublishedFile[] }}
     */
    (await response.json());
  if (assets.length === 0) {
    throw new Error(`GitHub has no file for ${version}.`);
  }
  const missing = assets.filter(({ name }) => !names.has(name));
  if (missing.length === 0) {
    return;
  }
  const folder = mkdtempSync(join(tmpdir(), "obsidian-sync-atproto-files-"));
  try {
    /**
     * Where the files to attach are.
     *
     * @type {string[]}
     */
    const paths = [];
    for (const file of missing) {
      // A name cannot lead out of the folder.
      const path = join(folder, basename(file.name));
      writeFileSync(path, await download(file));
      paths.push(path);
    }
    process.stdout.write(
      tangled(mirror, "artifact", "upload", "--tag", version, ...paths),
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * Wait for the release of a version, then push main. In the other order,
 * Obsidian would look for a version that is not there yet.
 *
 * @param {string} version The version, whose tag is on GitHub.
 * @param {string} github The address of the repository.
 * @param {string[]} mirrors The addresses of its copies.
 *
 * @throws {Error} When GitHub did not publish it.
 */
async function finishVersion(version, github, mirrors) {
  const tag = `refs/tags/${version}`;
  git("fetch", "--quiet", "--no-tags", github, `+${tag}:${tag}`);
  const commit = git("rev-parse", `${tag}^{commit}`);
  console.log(
    `GitHub checks and publishes ${version}. It takes a few minutes.`,
  );
  const end = await waitForGitHub(commit);
  if (end === "late") {
    throw new Error(
      `GitHub has not finished: https://github.com/${REPOSITORY}/actions\nRun the same command later to go on.`,
    );
  }
  if (end === "absent") {
    throw new Error(
      `GitHub did not start: https://github.com/${REPOSITORY}/actions\nTo start again, remove the tag, then run the same command:\ngit push ${github} :${tag}`,
    );
  }
  if (end.conclusion !== "success") {
    run("git", "push", "--quiet", github, `:${tag}`);
    git("tag", "-d", version);
    throw new Error(
      `GitHub did not publish ${version}: ${end.html_url}\nNothing is left of it. Correct what this page says, then run the same command.`,
    );
  }
  let main = fetchMain(github);
  try {
    // A pull request may have been merged during the publication.
    main = isPartOf(main, commit)
      ? commit
      : commitElsewhere(main, () => {
          run("git", "merge", "--quiet", "-m", `🔀 Merge ${version}`, tag);
        });
    run("git", "push", "--quiet", github, `${main}:refs/heads/main`);
  } catch {
    throw new Error(
      `${version} is published, but Obsidian does not see it before main has it.\nRun the same command again. If the merge has conflicts, merge the tag ${version} into main by hand.`,
    );
  }
  for (const mirror of mirrors) {
    try {
      run("git", "push", "--quiet", mirror, `${main}:refs/heads/main`, tag);
    } catch {
      console.error(
        `The mirror did not get it. Later: git push ${mirror} ${main}:refs/heads/main ${tag}\nThen, for its files: mise run release:attach ${version}`,
      );
      continue;
    }
    try {
      await attachFiles(version, mirror);
    } catch (error) {
      console.error(
        `${error instanceof Error ? error.message : error}\nThe mirror did not get the files. Later: mise run release:attach ${version}`,
      );
    }
  }
  console.log(
    `${version} is published: https://github.com/${REPOSITORY}/releases/tag/${version}`,
  );
}

/**
 * Find where `origin` pushes to.
 *
 * @returns {{ github: string; mirrors: string[] }} The address of the
 *   repository on GitHub, and those of its copies.
 *
 * @throws {Error} When GitHub is not one of them.
 */
function findAddresses() {
  const addresses = git("remote", "get-url", "--push", "--all", "origin");
  const mirrors = addresses.split("\n");
  const github = mirrors.find((one) => one.endsWith(`${REPOSITORY}.git`));
  if (!github) {
    throw new Error(`origin does not push to ${REPOSITORY}.git, on GitHub.`);
  }
  mirrors.splice(mirrors.indexOf(github), 1);
  return { github, mirrors };
}

/**
 * Publish the main of GitHub, or go on with a version that is not finished. Only
 * GitHub tells where things are: this folder can be old, or in the middle of
 * something else.
 *
 * @param {string} [wanted] The version to publish. Without it, the next one.
 *
 * @throws {Error} When something has to be done first.
 */
async function publish(wanted) {
  const { github, mirrors } = findAddresses();
  const main = fetchMain(github);
  const versions = listVersions(github);
  const started = [...versions.keys()].find(
    (version) => !isPartOf(versions.get(version) ?? "", main),
  );
  if (started && wanted && wanted !== started) {
    throw new Error(`Finish ${started} first: mise run release`);
  }
  const version =
    started ?? (await startVersion(github, main, versions, wanted));
  if (version) {
    await finishVersion(version, github, mirrors);
  }
}

/**
 * Attach the files of a published version to its tag on the mirror.
 *
 * @param {string} [version] The version, which this folder cannot guess: it can
 *   be old.
 *
 * @throws {Error} When no version is given, or when the mirror does not get the
 *   files.
 */
async function attach(version) {
  if (!version || !VERSION.test(version)) {
    throw new Error("Say which version, as in: mise run release:attach 1.2.3");
  }
  const { mirrors } = findAddresses();
  if (mirrors.length === 0) {
    throw new Error("origin pushes to GitHub only, and to no mirror.");
  }
  for (const mirror of mirrors) {
    try {
      await attachFiles(version, mirror);
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : error}\nThe mirror did not get the files of ${version}.`,
        { cause: error },
      );
    }
  }
  console.log(`The mirror has the files of ${version}.`);
}

/**
 * What to do, and for which version.
 */
const [mode, given] = process.argv.slice(2);

/**
 * What each mode does.
 *
 * @type {Record<string, () => void | Promise<void>>}
 */
const MODES = {
  publish: () => publish(given),
  attach: () => attach(given),
  check() {
    const version = given ?? JSON.parse(read("manifest.json")).version;
    const problems = findProblems(version);
    if (problems.length > 0) {
      throw new Error(problems.join("\n"));
    }
    console.log(`Every file is ready for the version ${version}.`);
  },
  notes() {
    const version = given ?? JSON.parse(read("manifest.json")).version;
    const text = findSection(read("CHANGELOG.md"), version)?.text;
    if (!text) {
      throw new Error(`CHANGELOG.md says nothing of the version ${version}.`);
    }
    console.log(unwrap(text));
  },
};

try {
  const act = MODES[mode ?? ""];
  if (!act) {
    throw new Error("Say what you want: publish, check, notes or attach.");
  }
  await act();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
