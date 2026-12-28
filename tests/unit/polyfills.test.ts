import { build } from "esbuild";
import { beforeAll, describe, expect, test } from "vitest";
import { nodeModule } from "../helpers/node.js";

/**
 * What the test uses of the module `node:vm`, which gives a second set of the
 * built-in objects.
 */
interface NodeVm {
  /**
   * Turn an object into the global one of a new set.
   */
  createContext(globals: object): object;

  /**
   * Run a script, and give the value of its last expression.
   */
  runInContext(code: string, context: object): unknown;
}

/**
 * The module that runs scripts apart.
 */
const vm = nodeModule<NodeVm>("node:vm");

/**
 * Makes the platform look like the WebKit of iOS 15.0.
 */
const OLD_WEBKIT = `
  delete Array.prototype.at;
  delete String.prototype.at;
  delete Object.hasOwn;
  var window = globalThis;
  class DOMException extends Error {
    constructor(message, name) { super(message); this.name = name; }
  }
  class AbortSignal {
    constructor(aborted, reason) { this.aborted = aborted; this.reason = reason; }
  }
  Object.assign(globalThis, { DOMException, AbortSignal });
`;

/**
 * Bundle a script as the plugin is bundled.
 *
 * @param contents The script, which imports from the root of the project.
 * @returns One script, without any import left.
 */
async function bundle(contents: string): Promise<string> {
  const { outputFiles } = await build({
    stdin: { contents, resolveDir: "." },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2021",
    logLevel: "silent",
  });
  return outputFiles[0]?.text ?? "";
}

/**
 * Prepare a platform without the recent functions.
 *
 * @returns The function that runs a script there.
 */
function oldPlatform(): (code: string) => unknown {
  const { TextEncoder, TextDecoder, URL, crypto } = globalThis;
  const { Request, Response, Headers, ReadableStream } = globalThis;
  const { TransformStream, AbortController } = globalThis;
  const context = vm.createContext({
    TextEncoder,
    TextDecoder,
    URL,
    crypto,
    Request,
    Response,
    Headers,
    ReadableStream,
    TransformStream,
    AbortController,
    console,
  });
  const run = (code: string) => vm.runInContext(code, context);
  run(OLD_WEBKIT);
  return run;
}

describe("on a platform without the recent functions", () => {
  const library = `import { OAuthClient } from "@atproto/oauth-client-browser";
    globalThis.kind = typeof OAuthClient;`;
  let polyfills = "";

  beforeAll(async () => {
    polyfills = await bundle(`import "./src/obsidian/polyfills";`);
  });

  test("the sign-in library only loads after the polyfills", async () => {
    const alone = await bundle(library);
    expect(() => oldPlatform()(alone)).toThrow(/BroadcastChannel/);
    const run = oldPlatform();
    run(await bundle(`import "./src/obsidian/polyfills"; ${library}`));
    expect(run("kind")).toBe("function");
  });

  test("the functions give what the recent ones give", () => {
    const run = oldPlatform();
    expect(run("[].at")).toBeUndefined();
    run(polyfills);
    expect(run("[1, 2, 3].at(-1)")).toBe(3);
    expect(run("'abc'.at(0)")).toBe("a");
    expect(run("[1].at(5)")).toBeUndefined();
    expect(run("[1, 2].at(NaN)")).toBe(1);
    expect(run("Object.hasOwn({ a: 1 }, 'a')")).toBe(true);
    expect(run("Object.hasOwn({}, 'toString')")).toBe(false);
    run("new AbortSignal(false).throwIfAborted()");
    expect(() =>
      run("new AbortSignal(true, new RangeError('stop')).throwIfAborted()"),
    ).toThrow("stop");
    expect(() => run("new AbortSignal(true).throwIfAborted()")).toThrow(
      expect.objectContaining({ name: "AbortError" }),
    );
  });

  test("a loop over a list still only sees its items", () => {
    const run = oldPlatform();
    run(polyfills);
    expect(
      run("var seen = ''; for (var i in ['a', 'b']) seen += i; seen"),
    ).toBe("01");
  });

  test("the functions that exist stay as they are", () => {
    const run = oldPlatform();
    run("var own = function () {}; Array.prototype.at = own;");
    run(polyfills);
    expect(run("Array.prototype.at === own")).toBe(true);
  });
});
