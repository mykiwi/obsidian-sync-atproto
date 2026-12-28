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
      env: Record<string, string>;
      encoding: "utf8";
      stdio: "pipe";
    },
  ): string;
}

/**
 * What the test uses of the module `node:fs`.
 */
interface NodeFs {
  /**
   * Determine if there is something at a path.
   */
  existsSync(path: string): boolean;

  /**
   * Create a folder, with its parents.
   */
  mkdirSync(path: string, options: { recursive: true }): void;

  /**
   * Create a new folder whose name starts with a prefix.
   */
  mkdtempSync(prefix: string): string;

  /**
   * Read a text.
   */
  readFileSync(path: string, encoding: "utf8"): string;

  /**
   * Delete a folder and what it contains.
   */
  rmSync(path: string, options: { recursive: true }): void;

  /**
   * Write a text.
   */
  writeFileSync(path: string, text: string, options?: { mode: number }): void;
}

/**
 * The files of this machine, which the tool works with.
 */
const fs = nodeModule<NodeFs>("node:fs");

/**
 * The variables of the tests, which hold the path of Node.
 */
const { env } = nodeModule<{ env: Record<string, string> }>("node:process");

/**
 * A program that takes the place of Docker. It writes down what it is asked,
 * and holds one container once it ran one.
 */
const FAKE_DOCKER = `#!/bin/sh
echo "$@" >> calls
case $1 in
  run) echo "$PASSWORD" > given-password; touch container;;
  ps) test -e container && echo 1234;;
  rm) rm container;;
esac
exit 0
`;

/**
 * The project of the test, with a build of the plugin.
 */
let project: string;

/**
 * Run the tool in the project of the test.
 *
 * @param parameters What the developer gives to it.
 * @returns What it says.
 */
function runTool(...parameters: string[]): string {
  const tool = `${nodeModule<{ cwd(): string }>("node:process").cwd()}/tools/obsidian.mjs`;
  return nodeModule<NodeChildProcess>("node:child_process").execFileSync(
    "node",
    [tool, ...parameters],
    {
      cwd: project,
      env: { ...env, PATH: `${project}/bin:${env.PATH}` },
      encoding: "utf8",
      stdio: "pipe",
    },
  );
}

/**
 * Read a file of the project of the test.
 */
function read(path: string): string {
  return fs.readFileSync(`${project}/${path}`, "utf8");
}

/**
 * Write a file in the project of the test.
 */
function write(path: string, text: string, mode = 0o644): void {
  const whole = `${project}/${path}`;
  fs.mkdirSync(whole.slice(0, whole.lastIndexOf("/")), { recursive: true });
  fs.writeFileSync(whole, text, { mode });
}

beforeEach(() => {
  const system = nodeModule<{ tmpdir(): string }>("node:os");
  project = fs.mkdtempSync(`${system.tmpdir()}/obsidian-container-`);
  write("bin/docker", FAKE_DOCKER, 0o755);
  for (const file of ["main.js", "manifest.json", "styles.css"]) {
    write(`dist/${file}`, `new ${file}`);
  }
});

afterEach(() => {
  fs.rmSync(project, { recursive: true });
});

describe("the start of a device", () => {
  test("gives it a vault with the plugin", () => {
    runTool("start");
    const vault = "devices/1/vault/.obsidian";
    expect(read(`${vault}/plugins/atproto/main.js`)).toBe("new main.js");
    expect(JSON.parse(read(`${vault}/community-plugins.json`))).toEqual([
      "atproto",
    ]);
  });

  test("can only be reached from this machine, with a password", () => {
    const said = runTool("start", "2");
    const password = read("devices/password");
    expect(read("calls")).toContain("--publish 127.0.0.1:43132:3000 ");
    expect(password.length).toBeGreaterThanOrEqual(16);
    expect(read("given-password").trim()).toBe(password);
    expect(said).toContain(password);
    expect(read("calls")).not.toContain(password);
  });

  test("updates the plugin, and keeps everything else", () => {
    runTool("start");
    const password = read("devices/password");
    const plugin = "devices/1/vault/.obsidian/plugins/atproto";
    write("devices/1/vault/Welcome.md", "mine");
    write(`${plugin}/data.json`, "settings");
    write("dist/main.js", "newer main.js");

    runTool("start");
    expect(read(`${plugin}/main.js`)).toBe("newer main.js");
    expect(read(`${plugin}/data.json`)).toBe("settings");
    expect(read("devices/1/vault/Welcome.md")).toBe("mine");
    expect(read("devices/password")).toBe(password);
  });

  test("stops the previous container first, and unlocks its browser", () => {
    runTool("start");
    write("devices/1/.config/chromium/SingletonLock", "another machine");
    runTool("start");
    const actions = read("calls")
      .trim()
      .split("\n")
      .map((call) => call.split(" ")[0]);
    expect(actions).toEqual(["ps", "run", "ps", "stop", "rm", "run"]);
    expect(
      fs.existsSync(`${project}/devices/1/.config/chromium/SingletonLock`),
    ).toBe(false);
  });
});

test("the stop of a device keeps its vault", () => {
  runTool("start");
  expect(runTool("stop")).toContain("is stopped");
  expect(runTool("stop")).toContain("was not there");
  expect(read("devices/1/vault/Welcome.md")).toContain("test vault");
});

test.each([["start", "0"], ["start", "../2"], ["destroy"], []])(
  "refuses %s %s",
  (...parameters) => {
    expect(() => runTool(...parameters)).toThrow("Usage");
    expect(fs.existsSync(`${project}/devices`)).toBe(false);
  },
);
