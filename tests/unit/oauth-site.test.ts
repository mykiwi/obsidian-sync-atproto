import { oauthClientMetadataSchema } from "@atproto/oauth-client-browser";
import { Browser } from "happy-dom";
import { beforeAll, describe, expect, test } from "vitest";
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
    for (const name of ["client-metadata.json", "callback.html"]) {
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
  page.url = `${SITE}/callback.html${end}`;
  page.content = files["callback.html"] ?? "";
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

  test("loads nothing from anywhere", () => {
    const page = files["callback.html"] ?? "";
    expect(page).toContain("default-src 'none'");
    expect(page).not.toMatch(/https?:|src=|unsafe-inline|@import|url\(/);
  });
});
