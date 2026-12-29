import { oauthClientMetadataSchema } from "@atproto/oauth-client-browser";
import { Browser } from "happy-dom";
import { beforeEach, describe, expect, test } from "vitest";
import {
  clientMetadata,
  createAuthConfig,
  RETURN_ACTION,
  RETURN_PARAMETERS,
} from "../../src/core/auth/config.js";
import { readReturn } from "../../src/core/auth/session.js";
import { nodeModule } from "../helpers/node.js";

/**
 * What the test uses of the module `node:child_process`.
 */
interface NodeChildProcess {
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
 * The address that holds the files, which is the one of the releases.
 */
const SITE =
  /^const DEFAULT_SITE_URL = "([^"]+)"/m.exec(read("tools/site.mjs"))?.[1] ??
  "";

/**
 * The page of the plugin in the community directory.
 */
const PLUGIN_PAGE = "https://community.obsidian.md/plugins/atproto";

/**
 * The hosted files, by name.
 */
const files = Object.fromEntries(
  [
    "client-metadata.json",
    "callback/index.html",
    "index.html",
    "404.html",
    "style.css",
    "callback.js",
  ].map((name) => [name, read(`oauth/${name}`)]),
);

/**
 * Open the return page in a browser.
 *
 * @param end What follows the path of the page.
 * @returns The elements of the page, by identifier.
 */
function openPage(end: string) {
  const page = new Browser({
    settings: {
      enableJavaScriptEvaluation: true,
      // The test runs the script itself, once the page is there.
      disableJavaScriptFileLoading: true,
      handleDisabledFileLoadingAsSuccess: true,
    },
  }).newPage();
  page.url = `${SITE}/callback/${end}`;
  page.content = files["callback/index.html"] ?? "";
  page.evaluate(files["callback.js"] ?? "");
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

  test("hands over all that the plugin reads, and only that", () => {
    const read = Object.fromEntries(
      RETURN_PARAMETERS.map((name) => [name, `the ${name}`]),
    );
    const query = new URLSearchParams({ ...read, tracking: "me" });
    const link = openPage(`#${query.toString()}`)("open").getAttribute("href");
    const url = new URL(link ?? "");
    expect(url.protocol + url.host).toBe(`obsidian:${RETURN_ACTION}`);
    expect(Object.fromEntries(url.searchParams)).toEqual(read);
  });

  test("runs its script", () => {
    expect(files["callback/index.html"]).toContain(
      '<script src="../callback.js" defer></script>',
    );
  });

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

  test("gives its address, which holds the code, to nobody", () => {
    expect(files["callback/index.html"]).toContain(
      '<meta name="referrer" content="no-referrer" />',
    );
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
    "%s loads nothing from another site",
    (name) => {
      const page = (files[name] ?? "").replaceAll(PLUGIN_PAGE, "");
      expect(page).toContain("default-src 'none'");
      expect(page).not.toMatch(/https?:|["']\/\/|unsafe-/);
    },
  );

  test.each(["index.html", "404.html"])(
    "%s leads to the plugin, without telling from where",
    (name) => {
      const page = files[name] ?? "";
      expect(page.replace(/\s+/g, " ")).toContain(
        `<meta http-equiv="refresh" content="0; url=${PLUGIN_PAGE}" />`,
      );
      expect(page).toContain(`<a href="${PLUGIN_PAGE}">`);
      expect(page).toContain('<meta name="referrer" content="no-referrer" />');
    },
  );

  test("has a style that loads nothing", () => {
    expect(files["style.css"]).not.toMatch(/@import|url\(/);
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
    const http = nodeModule<NodeHttp>("node:http");
    const server = http.createServer((request, response) => {
      const [status, type, body] = answers[request.url] ?? [404, "x", ""];
      response.writeHead(status, { "content-type": type, location: "/other" });
      response.end(body);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      return await new Promise((resolve) => {
        nodeModule<NodeChildProcess>("node:child_process").execFile(
          "node",
          [
            "tools/oauth-check.mjs",
            "oauth",
            `http://127.0.0.1:${server.address().port}/`,
          ],
          (error, said) => resolve({ right: error === null, said }),
        );
      });
    } finally {
      server.close();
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
      "/style.css": [200, "text/css; charset=utf-8", files["style.css"]!],
      "/callback.js": [200, "application/javascript", files["callback.js"]!],
    };
  });

  test("accepts the pages of the project", async () => {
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
