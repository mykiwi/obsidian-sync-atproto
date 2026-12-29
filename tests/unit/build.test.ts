import { expect, test } from "vitest";
import { nodeModule } from "../helpers/node.js";

/**
 * What the test uses of the module `node:fs`.
 */
interface NodeFs {
  /**
   * Read a text.
   */
  readFileSync(path: string, encoding: "utf8"): string;
}

/**
 * Read a file of the project.
 *
 * @param path Its path, from the root of the project.
 * @returns Its text.
 */
function read(path: string): string {
  return nodeModule<NodeFs>("node:fs").readFileSync(path, "utf8");
}

/**
 * Find the command of a task of mise.
 *
 * @param name The name of the task.
 * @returns The command, or `undefined` when the task has not exactly one.
 */
function commandOf(name: string): string | undefined {
  const task = read("mise.toml").split(`\n[tasks.${name}]\n`)[1];
  return /^run = "([^"]+)"$/m.exec(task?.split("\n[")[0] ?? "")?.[1];
}

test("Obsidian builds the plugin with the commands of the release", () => {
  const { scripts } = JSON.parse(read("package.json")) as {
    scripts: Record<string, string>;
  };
  expect(scripts.build).toBe(
    `${commandOf("lexicons")} && ${commandOf("build")}`,
  );
});
