import { oauthClientMetadataSchema } from "@atproto/oauth-client-browser";
import { Browser } from "happy-dom";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import {
  clientMetadata,
  createAuthConfig,
} from "../../src/core/auth/config.js";
import { readReturn } from "../../src/core/auth/session.js";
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
    options: { env: Record<string, string | undefined>; stdio: "pipe" },
  ): void;

  /**
   * Run a program while the test goes on.
   */
  execFile(
    file: string,
    parameters: string[],
    done: (error: Error | null, output: string) => void,
  ): void;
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
      response: {
        writeHead(status: number, headers: Record<string, string>): void;
        end(body: string): void;
      },
    ) => void,
  ): {
    listen(port: number, host: string, done: () => void): void;
    address(): { port: number };
    close(): void;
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
   * Read a text.
   */
  readFileSync(path: string, encoding: "utf8"): string;

  /**
   * Delete a folder and what it contains.
   */
  rmSync(path: string, options: { recursive: true }): void;
}

/**
 * The address that will hold the files.
 */
const SITE = "https://vault.example.org/sign-in";

/**
 * The files that the tool wrote, by name.
 */
const files: Record<string, string> = {};

/**
 * Write the files as a developer does before a release.
 *
 * @param folder Where to put them.
 * @param siteUrl The address that will hold them, when it is known.
 */
function runTool(folder: string, siteUrl?: string): void {
  const programs = nodeModule<NodeChildProcess>("node:child_process");
  programs.execFileSync("node", ["tools/oauth-site.mjs", folder], {
    env: {
      ...nodeModule<{ env: Record<string, string> }>("node:process").env,
      OAUTH_SITE_URL: siteUrl,
    },
    stdio: "pipe",
  });
}

beforeAll(() => {
  const fs = nodeModule<NodeFs>("node:fs");
  const system = nodeModule<{ tmpdir(): string }>("node:os");
  const folder = fs.mkdtempSync(`${system.tmpdir()}/oauth-site-`);
  try {
    runTool(folder, SITE);
    for (const name of [
      "client-metadata.json",
      "callback/index.html",
      "index.html",
      "404.html",
      "_headers",
    ]) {
      files[name] = fs.readFileSync(`${folder}/${name}`, "utf8");
    }
  } finally {
    fs.rmSync(folder, { recursive: true });
  }
});

/**
 * Open the return page in a browser.
 *
 * @param end What follows the path of the page.
 * @returns The elements of the page, by identifier.
 */
function openPage(end: string) {
  const page = new Browser({
    settings: { enableJavaScriptEvaluation: true },
  }).newPage();
  page.url = `${SITE}/callback/${end}`;
  page.content = files["callback/index.html"] ?? "";
  return (id: string) =>
    page.mainFrame.document.getElementById(id) as unknown as HTMLElement;
}

describe("the hosted client", () => {
  test("is the one that the release announces", () => {
    const written: unknown = JSON.parse(files["client-metadata.json"] ?? "");
    const config = createAuthConfig({ release: true, siteUrl: SITE });
    expect(written).toEqual(clientMetadata(config));
    const metadata = oauthClientMetadataSchema.parse(written);
    expect(metadata.client_id).toBe(`${SITE}/client-metadata.json`);
  });

  test("is not written without an address, or for a server without TLS", () => {
    expect(() => runTool("unused")).toThrow(/OAUTH_SITE_URL/);
    expect(() => runTool("unused", "http://vault.example.org")).toThrow(
      /https/,
    );
  });
});

describe("the return page", () => {
  const given = {
    state: "eU7MI6xnPxUkvvSItVq1pw",
    iss: "https://pds.example",
    code: "cod-78352d6b",
  };

  test.each(["#", "?"])(
    "hands the sign-in over to Obsidian, after %s",
    (mark) => {
      const query = new URLSearchParams({ ...given, tracking: "me" });
      const element = openPage(`${mark}${query.toString()}`);
      const link = element("open").getAttribute("href") ?? "";
      expect(link.startsWith("obsidian://atproto-oauth?")).toBe(true);
      expect(Object.fromEntries(new URL(link).searchParams)).toEqual(given);
      expect((element("link") as HTMLTextAreaElement).value).toBe(link);
      expect(Object.fromEntries(readReturn(link))).toEqual(given);
      expect(element("actions").hidden).toBe(false);
    },
  );

  test("hands a refusal over too, and says it", () => {
    const refusal = {
      state: "s",
      error: "access_denied",
      error_description: "This request has expired",
    };
    const element = openPage(`#${new URLSearchParams(refusal).toString()}`);
    const link = element("open").getAttribute("href") ?? "";
    expect(link).not.toContain("+");
    expect(Object.fromEntries(readReturn(link))).toEqual(refusal);
    expect(element("message").textContent).toContain("did not succeed");
  });

  test("offers nothing when it is opened by mistake", () => {
    const element = openPage("");
    expect(element("actions").hidden).toBe(true);
    expect(element("message").textContent).toContain("Start the sign-in");
  });

  test("is where the server sends the user", () => {
    const { redirect_uris } = oauthClientMetadataSchema.parse(
      JSON.parse(files["client-metadata.json"] ?? ""),
    );
    expect(redirect_uris).toEqual([`${SITE}/callback/`]);
  });
});

describe("every page", () => {
  test.each(["callback/index.html", "index.html", "404.html"])(
    "%s loads nothing from anywhere",
    (name) => {
      const page = files[name] ?? "";
      expect(page).toContain("default-src 'none'");
      expect(page).not.toMatch(/https?:|src=|unsafe-inline|@import|url\(/);
    },
  );

  test("gives the address of the sign-in to nobody", () => {
    expect(files["_headers"]).toMatch(
      /^\/\*\n(?: {2}.+\n)* {2}Referrer-Policy: no-referrer\n/,
    );
  });
});

describe("the check of the pages online", () => {
  /**
   * What the server of the test answers, by path. Any other one is a 404.
   */
  let answers: Record<string, [status: number, type: string, body: string]>;

  /**
   * Run the check against a server of this machine.
   *
   * @returns Whether it succeeds, and what it says.
   */
  async function check(): Promise<{ right: boolean; said: string }> {
    const fs = nodeModule<NodeFs>("node:fs");
    const http = nodeModule<NodeHttp>("node:http");
    const system = nodeModule<{ tmpdir(): string }>("node:os");
    const folder = fs.mkdtempSync(`${system.tmpdir()}/oauth-check-`);
    const server = http.createServer((request, response) => {
      const [status, type, body] = answers[request.url] ?? [404, "x", ""];
      response.writeHead(status, { "content-type": type, location: "/other" });
      response.end(body);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      runTool(folder, SITE);
      return await new Promise((resolve) => {
        nodeModule<NodeChildProcess>("node:child_process").execFile(
          "node",
          [
            "tools/oauth-check.mjs",
            folder,
            `http://127.0.0.1:${server.address().port}/`,
          ],
          (error, said) => resolve({ right: error === null, said }),
        );
      });
    } finally {
      server.close();
      fs.rmSync(folder, { recursive: true });
    }
  }

  beforeEach(() => {
    answers = {
      "/client-metadata.json": [
        200,
        "application/json",
        files["client-metadata.json"]!,
      ],
      "/callback/": [
        200,
        "text/html; charset=utf-8",
        files["callback/index.html"]!,
      ],
      "/": [200, "text/html", files["index.html"]!],
    };
  });

  test("accepts the pages that were written", async () => {
    expect(await check()).toMatchObject({ right: true });
  });

  test.each<[string, string, [number, string, string]]>([
    ["a redirect", "answers 308, to /other", [308, "text/html", ""]],
    ["another type", "has the type text/plain", [200, "text/plain", "{}"]],
    ["another version", "not the version", [200, "application/json", "{}"]],
  ])("refuses %s", async (_, words, answer) => {
    answers["/client-metadata.json"] = answer;
    const { right, said } = await check();
    expect(right).toBe(false);
    expect(said).toContain(words);
  });
});
