import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { nodeModule } from "../helpers/node.js";

/**
 * What the test uses of the module `node:child_process`.
 */
interface NodeChildProcess {
  /**
   * Run a program to its end, and fail when it does.
   */
  execFileSync(
    file: string,
    parameters: string[],
    options: {
      cwd: string;
      encoding: "utf8";
      env: Record<string, string | undefined>;
      stdio: "pipe";
    },
  ): string;

  /**
   * Run a program while the test goes on, and answer to it.
   */
  execFile(
    file: string,
    parameters: string[],
    options: { cwd: string; env: Record<string, string | undefined> },
    done: (error: Error | null, stdout: string, stderr: string) => void,
  ): {
    stdin: { end(text: string): void };
    stdout: { on(event: "data", listener: (text: string) => void): void };
    kill(): void;
  };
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
   * Create a folder.
   */
  mkdirSync(path: string, options?: { recursive: true }): void;

  /**
   * Determine if a file or a folder is there.
   */
  existsSync(path: string): boolean;

  /**
   * List the names of what a folder holds.
   */
  readdirSync(path: string): string[];

  /**
   * Read a text.
   */
  readFileSync(path: string, encoding: "utf8"): string;

  /**
   * Write a text.
   */
  writeFileSync(path: string, text: string, options?: { mode: number }): void;

  /**
   * Delete a folder and what it contains.
   */
  rmSync(path: string, options: { recursive: true }): void;
}

/**
 * What the test uses of the module `node:http`.
 */
interface NodeHttp {
  /**
   * Create a server that answers each request with a function.
   */
  createServer(
    answer: (
      request: { url: string },
      response: { end(body: string): void },
    ) => void,
  ): {
    listen(port: number, host: string, done: () => void): void;
    address(): { port: number };
    close(): void;
  };
}

/**
 * What the test uses of the module `node:crypto`.
 */
interface NodeCrypto {
  /**
   * Start the hash of a content.
   */
  createHash(algorithm: "sha256"): {
    update(text: string): { digest(encoding: "hex"): string };
  };
}

/**
 * The files of this machine, which the tool works with.
 */
const fs = nodeModule<NodeFs>("node:fs");

/**
 * The programs of this machine.
 */
const programs = nodeModule<NodeChildProcess>("node:child_process");

/**
 * The process of the test.
 */
const { cwd, env } = nodeModule<{
  cwd: () => string;
  env: Record<string, string>;
}>("node:process");

/**
 * The files of a project that is ready to publish its version 0.2.0.
 */
const READY = {
  "README.md": "Version compared: 0.2.0\n",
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
 * A tool in the place of the one that writes the table of the README.
 */
const FAKE_COMPARE = `
import { readFileSync, writeFileSync } from "node:fs";
const { version } = JSON.parse(readFileSync("manifest.json", "utf8"));
writeFileSync("README.md", "Version compared: " + version);
`;

/**
 * A program in the place of the command line of Tangled. It keeps the files of
 * a tag in a folder next to the repository, and refuses a tag that the
 * repository does not have, as the real one does. The tool always calls it as
 * `tangled --repo <repository> artifact <action> --tag <tag>`.
 */
const FAKE_TANGLED = `#!/bin/sh
repository=$2 action=$4 tag=$6
shift 6
if ! git -C "$repository" rev-parse --quiet --verify "refs/tags/$tag" > /dev/null; then
  echo "Error: $tag is not a tag of the mirror" >&2
  exit 1
fi
files="$repository-files/$tag"
mkdir -p "$files"
case $action in
  list)
    separator=
    printf '['
    for name in $(ls "$files"); do
      printf '%s{"value":{"name":"%s"}}' "$separator" "$name"
      separator=,
    done
    echo ']'
    ;;
  upload)
    if [ -n "$TANGLED_IS_SIGNED_OUT" ]; then
      echo "Error: not logged in" >&2
      exit 1
    fi
    cp "$@" "$files"
    echo "Attached $# files to $tag"
    ;;
esac
`;

/**
 * Where everything of the test is.
 */
let folder: string;

/**
 * Where the project of the test is, in this folder.
 */
let project: string;

/**
 * What the programs know of the machine: a formatter that only ends the file,
 * a command line of Tangled that never reaches the real site, and no settings
 * of git.
 */
let machine: Record<string, string>;

beforeEach(() => {
  const system = nodeModule<{ tmpdir(): string }>("node:os");
  folder = fs.mkdtempSync(`${system.tmpdir()}/release-`);
  project = `${folder}/project`;
  fs.mkdirSync(project);
  fs.mkdirSync(`${folder}/bin`);
  fs.writeFileSync(`${folder}/bin/oxfmt`, '#!/bin/sh\necho >> "$1"\n', {
    mode: 0o755,
  });
  fs.writeFileSync(`${folder}/bin/tangled`, FAKE_TANGLED, { mode: 0o755 });
  machine = {
    ...env,
    PATH: `${folder}/bin:${env.PATH}`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.org",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.org",
  };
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
    fs.writeFileSync(`${project}/${name}`, text);
  }
}

/**
 * Run the tool on the project.
 *
 * @param mode What to ask for.
 * @param version The version to publish.
 * @param answer What to answer to its question, or what gives the answer once
 *   the question is there.
 * @param started What to do with the program that runs.
 * @returns Whether it went well, and what it printed.
 */
async function runTool(
  mode: "publish" | "check" | "notes" | "attach",
  version?: string,
  answer: string | (() => string) = "",
  started?: (running: { kill(): void }) => void,
) {
  return new Promise<{ isRight: boolean; printed: string; problems: string }>(
    (resolve) => {
      const running = programs.execFile(
        "node",
        [`${cwd()}/tools/release.mjs`, mode, ...(version ? [version] : [])],
        { cwd: project, env: machine },
        (error, printed, problems) => {
          resolve({ isRight: error === null, printed, problems });
        },
      );
      if (typeof answer === "string") {
        running.stdin.end(answer);
      } else {
        running.stdout.on("data", (text) => {
          if (text.includes("(y/N)")) {
            running.stdin.end(answer());
          }
        });
      }
      started?.(running);
    },
  );
}

test("a version that every file knows is ready", async () => {
  expect(await runTool("check", "0.2.0")).toEqual({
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
])(
  "a version is not ready when %s is wrong: %s",
  async (name, text, problem) => {
    change({ [name]: text });

    expect(await runTool("check", "0.2.0")).toEqual({
      isRight: false,
      printed: "",
      problems: `${problem}\n`,
    });
  },
);

test.each(["v0.2.0", "0.2", "0.2.0-beta.1", "0.02.0", "main"])(
  "a tag that Obsidian would not find is refused: %s",
  async (tag) => {
    const { isRight, problems } = await runTool("check", tag);

    expect(isRight).toBe(false);
    expect(problems).toContain(`"${tag}" is not a version.`);
  },
);

test("the notes hold one version, with each paragraph on one line", async () => {
  const { printed } = await runTool("notes", "0.2.0");

  expect(printed).toBe(`### Added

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

test("there are no notes for a version that the changelog does not know", async () => {
  expect(await runTool("notes", "0.3.0")).toEqual({
    isRight: false,
    printed: "",
    problems: "CHANGELOG.md says nothing of the version 0.3.0.\n",
  });
});

test("the files of a version are not attached without its number", async () => {
  expect(await runTool("attach")).toEqual({
    isRight: false,
    printed: "",
    problems: "Say which version, as in: mise run release:attach 1.2.3\n",
  });
});

describe("the publication", () => {
  /**
   * The repository that publishes, whose address ends like the real one.
   */
  const GITHUB = "mykiwi/obsidian-sync-atproto.git";

  /**
   * The copy, which `origin` reads, and pushes to first.
   */
  const TANGLED = "tangled";

  /**
   * What GitHub answers about the publication, or `null` while it runs.
   * Without a run, the publication never started.
   */
  let conclusion: "success" | "failure" | "absent" | null;

  /**
   * What happens on GitHub during the publication.
   */
  let meanwhile: () => void;

  /**
   * What GitHub was asked, with its main at that time.
   */
  let questions: { url: string; main: string }[];

  /**
   * The files of the release on GitHub, by name.
   */
  let published: Record<string, string>;

  /**
   * What a download gives in the place of a file of the release, by name.
   */
  let replaced: Record<string, string>;

  /**
   * What stops the server in the place of GitHub.
   */
  let stop: () => void;

  /**
   * Call git, in the project or in one of the repositories.
   *
   * @param place The name of the folder.
   * @param parameters What follows `git`.
   * @returns Its answer.
   */
  function git(place: string, ...parameters: string[]): string {
    return programs
      .execFileSync("git", parameters, {
        cwd: `${folder}/${place}`,
        encoding: "utf8",
        env: machine,
        stdio: "pipe",
      })
      .trim();
  }

  /**
   * Find the commit of a branch or of a tag.
   *
   * @param place The name of the folder.
   * @param name The full name, as in `refs/heads/main`.
   * @returns The commit, or nothing when the name does not exist.
   */
  function find(place: string, name: string): string {
    const commit = "%(if)%(*objectname)%(then)%(*objectname)%(else)";
    return git(
      place,
      "for-each-ref",
      `--format=${commit}%(objectname)%(end)`,
      name,
    );
  }

  /**
   * Read the files that the tag of a version has on the mirror.
   *
   * @param version The version that the tag names.
   * @returns Their texts, by name.
   */
  function attached(version: string): Record<string, string> {
    const files = `${folder}/${TANGLED}-files/${version}`;
    const names = fs.existsSync(files) ? fs.readdirSync(files) : [];
    return Object.fromEntries(
      names.map((name) => [name, fs.readFileSync(`${files}/${name}`, "utf8")]),
    );
  }

  /**
   * Describe the release as GitHub does.
   *
   * @returns Its files, with their hashes and where to download them.
   */
  function describeRelease() {
    const crypto = nodeModule<NodeCrypto>("node:crypto");
    const assets = Object.entries(published).map(([name, text]) => ({
      name,
      digest: `sha256:${crypto.createHash("sha256").update(text).digest("hex")}`,
      browser_download_url: `${machine.GITHUB_API_URL}/download/${name}`,
    }));
    return { assets };
  }

  /**
   * Put some files on the main of GitHub only, as the merge of a pull request
   * does.
   *
   * @param files Their texts, by name.
   * @returns The new commit.
   */
  function merge(files: Record<string, string>): string {
    const other = `${folder}/other`;
    fs.mkdirSync(other);
    git("other", "clone", "--quiet", `${folder}/${GITHUB}`, ".");
    for (const [name, text] of Object.entries(files)) {
      fs.writeFileSync(`${other}/${name}`, text);
    }
    git("other", "add", ".");
    git("other", "commit", "-m", "Merge a pull request");
    git("other", "push", "origin", "main");
    fs.rmSync(other, { recursive: true });
    return find(GITHUB, "refs/heads/main");
  }

  /**
   * Write the changelog with something to publish.
   *
   * @param changes What is under Unreleased.
   */
  function withChanges(changes: string): string {
    return READY["CHANGELOG.md"].replace(
      "## [Unreleased]\n",
      `## [Unreleased]\n\n${changes}\n`,
    );
  }

  /**
   * Describe the folder of the project, with what is not committed.
   */
  function describeFolder(): string[] {
    return [
      git("project", "branch", "--show-current"),
      git("project", "rev-parse", "HEAD"),
      git("project", "status", "--porcelain"),
      git("project", "diff"),
      git("project", "worktree", "list"),
    ];
  }

  beforeEach(async () => {
    conclusion = "success";
    questions = [];
    meanwhile = () => undefined;
    published = {
      "main.js": "the plugin",
      "manifest.json": '{ "version": "0.3.0" }',
      "styles.css": ".atproto {}",
    };
    replaced = {};
    for (const repository of [GITHUB, TANGLED]) {
      fs.mkdirSync(`${folder}/${repository}`, { recursive: true });
      git(repository, "init", "--bare", "--initial-branch=main");
    }
    git("project", "init", "--initial-branch=main");
    git("project", "remote", "add", "origin", `${folder}/${TANGLED}`);
    for (const repository of [TANGLED, GITHUB]) {
      git(
        "project",
        ...["remote", "set-url", "--add", "--push", "origin"],
        `${folder}/${repository}`,
      );
    }
    fs.mkdirSync(`${project}/tools`);
    change({ "tools/compare.mjs": FAKE_COMPARE });
    git("project", "add", ".");
    git("project", "commit", "-m", "Work");
    git("project", "tag", "-a", "0.2.0", "-m", "0.2.0");
    git("project", "push", "origin", "main", "0.2.0");

    const server = nodeModule<NodeHttp>("node:http").createServer(
      ({ url }, response) => {
        const [, file] = url.split("/download/");
        if (file !== undefined) {
          response.end(replaced[file] ?? published[file] ?? "");
          return;
        }
        if (url.includes("/releases/tags/")) {
          response.end(JSON.stringify(describeRelease()));
          return;
        }
        questions.push({ url, main: find(GITHUB, "refs/heads/main") });
        meanwhile();
        const run = {
          status: conclusion ? "completed" : "in_progress",
          conclusion,
          html_url: "https://github.example/run",
        };
        const runs = conclusion === "absent" ? [] : [run];
        response.end(JSON.stringify({ workflow_runs: runs }));
      },
    );
    await new Promise<void>((done) => {
      server.listen(0, "127.0.0.1", done);
    });
    stop = () => {
      server.close();
    };
    machine.RELEASE_PAUSE = "1";
    machine.GITHUB_API_URL = `http://127.0.0.1:${server.address().port}`;
  });

  afterEach(() => {
    stop();
  });

  test("publishes the main of GitHub, and pushes main last", async () => {
    const merged = merge({
      "CHANGELOG.md": withChanges("### Added\n\n- Share a\n  vault."),
    });
    const { isRight, printed } = await runTool("publish", undefined, "y\n");

    expect(isRight).toBe(true);
    expect(printed).toContain("- Share a vault.");
    expect(printed).toContain("Publish this as 0.3.0?");
    expect(printed).toContain("0.3.0 is published: https://github.com/");
    const commit = find(GITHUB, "refs/heads/main");
    expect(git(GITHUB, "log", "-1", "--format=%P %s", commit)).toBe(
      `${merged} 🔖 chore(release): 0.3.0`,
    );
    for (const place of [GITHUB, TANGLED]) {
      expect(find(place, "refs/heads/main")).toBe(commit);
      expect(find(place, "refs/tags/0.3.0")).toBe(commit);
    }
    expect(questions).toHaveLength(1);
    expect(questions[0]?.url).toContain(`head_sha=${commit}`);
    expect(questions[0]?.main).toBe(merged);
  });

  test("writes the version in every file", async () => {
    merge({
      "CHANGELOG.md": withChanges("### Added\n\n- Share a vault."),
    });
    await runTool("publish", undefined, "y\n");

    const read = (name: string) => git(GITHUB, "show", `main:${name}`);
    expect(JSON.parse(read("manifest.json"))).toEqual({
      version: "0.3.0",
      minAppVersion: "1.14.0",
    });
    expect(JSON.parse(read("package.json"))).toEqual({ version: "0.3.0" });
    expect(JSON.parse(read("versions.json"))).toEqual({
      "0.1.0": "1.13.0",
      "0.2.0": "1.14.0",
      "0.3.0": "1.14.0",
    });
    expect(read("README.md")).toBe("Version compared: 0.3.0");
    expect(read("CHANGELOG.md")).toMatch(
      /## \[Unreleased\]\n\n## \[0\.3\.0\] - \d{4}-\d{2}-\d{2}\n\n### Added\n\n- Share/,
    );
  });

  test("leaves the folder alone, even in the middle of some work", async () => {
    merge({
      "CHANGELOG.md": withChanges("### Added\n\n- Share a vault."),
    });
    git("project", "switch", "-c", "work");
    change({ "manifest.json": "{}", "new.js": "not committed" });
    const before = describeFolder();
    const { isRight } = await runTool("publish", undefined, "y\n");

    expect(isRight).toBe(true);
    expect(describeFolder()).toEqual(before);
    expect(git(GITHUB, "ls-tree", "--name-only", "main")).not.toContain(
      "new.js",
    );
  });

  test("takes a smaller step when there are only corrections", async () => {
    merge({
      "CHANGELOG.md": withChanges("### Fixed\n\n- Open an old vault."),
    });

    const { printed } = await runTool("publish", undefined, "n\n");
    expect(printed).toContain("Publish this as 0.2.1?");
  });

  test.each(["n\n", "\n", ""])(
    "changes nothing without a yes: %j",
    async (answer) => {
      const merged = merge({ "CHANGELOG.md": withChanges("- Share a vault.") });
      const { isRight, printed } = await runTool("publish", "1.0.0", answer);

      expect(isRight).toBe(true);
      expect(printed).toContain("Publish this as 1.0.0?");
      expect(printed).toContain("Nothing was changed.");
      expect(find(GITHUB, "refs/heads/main")).toBe(merged);
      expect(find(GITHUB, "refs/tags/1.0.0")).toBe("");
    },
  );

  test("leaves nothing of a version that GitHub refused", async () => {
    const merged = merge({ "CHANGELOG.md": withChanges("- Share a vault.") });
    conclusion = "failure";
    const first = await runTool("publish", undefined, "y\n");

    expect(first.isRight).toBe(false);
    expect(first.problems).toContain("https://github.example/run");
    expect(find(GITHUB, "refs/heads/main")).toBe(merged);
    for (const place of [GITHUB, TANGLED, "project"]) {
      expect(find(place, "refs/tags/0.3.0")).toBe("");
    }

    const corrected = merge({ "code.js": "corrected" });
    conclusion = "success";
    const second = await runTool("publish", undefined, "y\n");
    expect(second.isRight).toBe(true);
    expect(second.printed).toContain("Publish this as 0.3.0?");
    expect(git(GITHUB, "rev-parse", "0.3.0^{commit}^")).toBe(corrected);
  });

  test("goes on after an interruption, without a question", async () => {
    const merged = merge({ "CHANGELOG.md": withChanges("- Share a vault.") });
    conclusion = null;
    const first = await runTool("publish", undefined, "y\n", (running) => {
      meanwhile = () => {
        running.kill();
      };
    });
    expect(first.isRight).toBe(false);
    expect(find(GITHUB, "refs/heads/main")).toBe(merged);
    const commit = find(GITHUB, "refs/tags/0.3.0");

    meanwhile = () => undefined;
    conclusion = "success";
    expect((await runTool("publish", "0.4.0", "y\n")).problems).toBe(
      "Finish 0.3.0 first: mise run release\n",
    );
    const { isRight, printed } = await runTool("publish");
    expect(isRight).toBe(true);
    expect(printed).not.toContain("Publish this");
    for (const place of [GITHUB, TANGLED]) {
      expect(find(place, "refs/heads/main")).toBe(commit);
    }
  });

  test("keeps what is merged during the publication", async () => {
    merge({ "CHANGELOG.md": withChanges("- Share a vault.") });
    let merged = "";
    meanwhile = () => {
      merged = merge({ "code.js": "from a pull request" });
    };
    const { isRight } = await runTool("publish", undefined, "y\n");

    expect(isRight).toBe(true);
    const commit = find(GITHUB, "refs/heads/main");
    expect(git(GITHUB, "log", "-1", "--format=%P", commit)).toBe(
      `${merged} ${find(GITHUB, "refs/tags/0.3.0")}`,
    );
    expect(find(TANGLED, "refs/heads/main")).toBe(commit);
    expect(git(GITHUB, "show", "main:manifest.json")).toContain("0.3.0");
  });

  test("does not publish what is merged during the question", async () => {
    merge({ "CHANGELOG.md": withChanges("- Share a vault.") });
    const { isRight, problems } = await runTool("publish", undefined, () => {
      merge({ "code.js": "from a pull request" });
      return "y\n";
    });

    expect(isRight).toBe(false);
    expect(problems).toBe(
      "main changed on GitHub meanwhile. Run the command again.\n",
    );
    expect(find(GITHUB, "refs/tags/0.3.0")).toBe("");
  });

  test("tells which lines came after the last version", async () => {
    merge({
      "CHANGELOG.md": withChanges("- Share a vault.").replace(
        "- Read the log:",
        "- Come from an old\n  pull request.\n- Read the log:",
      ),
    });
    const { printed, problems } = await runTool("publish", undefined, "n\n");

    expect(problems).toBe(
      "Under 0.2.0, CHANGELOG.md has lines that came after it. If they are new, move them under Unreleased:\n- Come from an old pull request.\n\n",
    );
    expect(printed).toContain("Publish this as 0.3.0?");
  });

  test("corrects a version that was taken back", async () => {
    merge({ "CHANGELOG.md": withChanges("- Share a vault.") });
    await runTool("publish", undefined, "y\n");
    merge({
      ...READY,
      "CHANGELOG.md": withChanges("### Fixed\n\n- Open an old vault."),
    });
    const { isRight, printed } = await runTool("publish", undefined, "y\n");

    expect(printed).toContain("Publish this as 0.3.1?");
    expect(isRight).toBe(true);
    expect(find(GITHUB, "refs/heads/main")).toBe(
      find(GITHUB, "refs/tags/0.3.1"),
    );
  });

  test.each([
    ["absent", "GitHub did not start"],
    [null, "GitHub has not finished"],
  ] as const)(
    "says what to do when GitHub does not answer: %s",
    async (state, problem) => {
      merge({ "CHANGELOG.md": withChanges("- Share a vault.") });
      conclusion = state;
      const { isRight, problems } = await runTool("publish", undefined, "y\n");

      expect(isRight).toBe(false);
      expect(problems).toContain(problem);
      expect(find(GITHUB, "refs/tags/0.3.0")).not.toBe("");
    },
  );

  test("does not need the mirror", async () => {
    merge({ "CHANGELOG.md": withChanges("- Share a vault.") });
    fs.rmSync(`${folder}/${TANGLED}`, { recursive: true });
    const { isRight, printed, problems } = await runTool(
      "publish",
      undefined,
      "y\n",
    );

    expect(isRight).toBe(true);
    expect(printed).toContain("0.3.0 is published");
    expect(problems).toContain("The mirror did not get it. Later: git push");
    expect(problems).toContain(
      "Then, for its files: mise run release:attach 0.3.0",
    );
    expect(find(GITHUB, "refs/heads/main")).toBe(
      find(GITHUB, "refs/tags/0.3.0"),
    );
  });

  test("attaches the files of GitHub to the tag of the mirror", async () => {
    merge({ "CHANGELOG.md": withChanges("- Share a vault.") });
    const { isRight, printed, problems } = await runTool(
      "publish",
      undefined,
      "y\n",
    );

    expect(isRight).toBe(true);
    expect(problems).toBe("");
    expect(printed).toContain("Attached 3 files to 0.3.0");
    expect(attached("0.3.0")).toEqual(published);
    expect(attached("0.2.0")).toEqual({});
  });

  test("does not need the files on the mirror, and attaches them later", async () => {
    merge({ "CHANGELOG.md": withChanges("- Share a vault.") });
    machine.TANGLED_IS_SIGNED_OUT = "1";
    const first = await runTool("publish", undefined, "y\n");

    expect(first.isRight).toBe(true);
    expect(first.printed).toContain("0.3.0 is published");
    expect(first.problems).toBe(
      "Error: not logged in\ntangled artifact upload failed.\nThe mirror did not get the files. Later: mise run release:attach 0.3.0\n",
    );
    expect(attached("0.3.0")).toEqual({});

    delete machine.TANGLED_IS_SIGNED_OUT;
    expect(await runTool("attach", "0.3.0")).toEqual({
      isRight: true,
      printed:
        "Attached 3 files to 0.3.0\nThe mirror has the files of 0.3.0.\n",
      problems: "",
    });
    expect(attached("0.3.0")).toEqual(published);
  });

  test("attaches only the files that the tag does not have", async () => {
    merge({ "CHANGELOG.md": withChanges("- Share a vault.") });
    await runTool("publish", undefined, "y\n");
    fs.rmSync(`${folder}/${TANGLED}-files/0.3.0/styles.css`, {
      recursive: true,
    });
    replaced = { "main.js": "must not be downloaded again" };

    expect((await runTool("attach", "0.3.0")).printed).toBe(
      "Attached 1 files to 0.3.0\nThe mirror has the files of 0.3.0.\n",
    );
    expect(attached("0.3.0")).toEqual(published);
    expect((await runTool("attach", "0.3.0")).printed).toBe(
      "The mirror has the files of 0.3.0.\n",
    );
  });

  test("refuses a file that is not the one that GitHub published", async () => {
    merge({ "CHANGELOG.md": withChanges("- Share a vault.") });
    replaced = { "manifest.json": "something else" };
    const { isRight, problems } = await runTool("publish", undefined, "y\n");

    expect(isRight).toBe(true);
    expect(problems).toBe(
      "GitHub gave another manifest.json than the one it published.\nThe mirror did not get the files. Later: mise run release:attach 0.3.0\n",
    );
    expect(attached("0.3.0")).toEqual({});
  });

  test("attaches nothing to a version that GitHub did not publish", async () => {
    published = {};

    expect(await runTool("attach", "0.2.0")).toEqual({
      isRight: false,
      printed: "",
      problems:
        "GitHub has no file for 0.2.0.\nThe mirror did not get the files of 0.2.0.\n",
    });
  });

  test("attaches nothing to a tag that the mirror does not have", async () => {
    const { isRight, problems } = await runTool("attach", "0.3.0");

    expect(isRight).toBe(false);
    expect(problems).toBe(
      "Error: 0.3.0 is not a tag of the mirror\ntangled artifact list failed.\nThe mirror did not get the files of 0.3.0.\n",
    );
    expect(attached("0.3.0")).toEqual({});
  });

  test.each(["0.2.0", "0.1.9", "v0.3.0", "0.3"])(
    "refuses the version %s",
    async (version) => {
      merge({ "CHANGELOG.md": withChanges("- Share a vault.") });

      expect(await runTool("publish", version, "y\n")).toEqual({
        isRight: false,
        printed: "",
        problems: `"${version}" is not a version that comes after 0.2.0.\n`,
      });
    },
  );

  test("needs something to publish", async () => {
    expect(await runTool("publish", undefined, "y\n")).toEqual({
      isRight: false,
      printed: "",
      problems: "On GitHub, CHANGELOG.md has nothing under Unreleased.\n",
    });
  });
});
