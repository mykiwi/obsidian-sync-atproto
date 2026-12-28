/**
 * Write the site that a release needs on the web.
 *
 * Usage: OAUTH_SITE_URL=https://example.org/folder node tools/oauth-site.mjs [output folder]
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/**
 * The style of the page that ends the sign-in.
 */
const STYLE = `
:root { color-scheme: light dark; font: 1.1rem/1.5 system-ui, sans-serif; }
body { max-width: 32rem; margin: 15vh auto 0; padding: 0 1.5rem; }
a, button, textarea { box-sizing: border-box; width: 100%; margin: 0.5rem 0; font: inherit; }
a, button { display: block; min-height: 3rem; padding: 0.6rem; border: 1px solid; border-radius: 0.5rem; text-align: center; text-decoration: none; color: inherit; background: none; cursor: pointer; }
a { background: #6d4aff; border-color: #6d4aff; color: #fff; }
textarea { height: 6rem; padding: 0.6rem; }
[hidden] { display: none; }
`;

/**
 * Hand the parameters of the address over to Obsidian. It runs in the page.
 *
 * @param {string} action The action of the link to Obsidian.
 * @param {string[]} names The only parameters to hand over.
 */
function handOver(action, names) {
  /**
   * Find an element that the page always holds, whatever its kind.
   *
   * @type {(id: string) => any}
   */
  const find = (id) => document.getElementById(id);
  const given = new URLSearchParams(
    `${location.search.slice(1)}&${location.hash.slice(1)}`,
  );
  const kept = new URLSearchParams();
  for (const name of names) {
    const value = given.get(name);
    if (value !== null) {
      kept.set(name, value);
    }
  }
  if (!kept.has("state")) {
    find("message").textContent =
      "Nothing to finish here. Start the sign-in from Obsidian.";
    return;
  }
  find("message").textContent = kept.has("error")
    ? "The sign-in did not succeed. Go back to Obsidian to see why."
    : "Almost done. Go back to Obsidian to finish the sign-in.";
  // Not every reader of such a link turns a plus sign into a space.
  const link = `obsidian://${action}?${kept.toString().replace(/\+/g, "%20")}`;
  find("open").href = link;
  find("link").value = link;
  find("actions").hidden = false;
  find("copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(link);
      find("copied").textContent = "Copied. Paste it in Obsidian.";
    } catch {
      find("link").select();
      find("copied").textContent = "Copy the selected text by hand.";
    }
  });
}

/**
 * Read the settings from the code of the plugin, so that both always agree.
 *
 * @returns {Promise<typeof import("../src/core/auth/config.js")>} The module.
 */
export async function loadConfig() {
  const { outputFiles } = await build({
    entryPoints: [
      fileURLToPath(new URL("../src/core/auth/config.ts", import.meta.url)),
    ],
    bundle: true,
    format: "esm",
    write: false,
  });
  const code = Buffer.from(outputFiles[0]?.contents ?? "").toString("base64");
  return import(`data:text/javascript;base64,${code}`);
}

/**
 * Allow one inline block and nothing else.
 *
 * @param {string} text The exact content of the block.
 * @returns {string} The source, for a content security policy.
 */
function allow(text) {
  return `'sha256-${createHash("sha256").update(text).digest("base64")}'`;
}

/**
 * Build the page that brings the user back to Obsidian.
 *
 * It loads nothing and sends nothing: the parameters stay in the browser.
 *
 * @returns {Promise<string>} The text of the page, in HTML.
 */
export async function callbackPage() {
  const { RETURN_ACTION, RETURN_PARAMETERS } = await loadConfig();
  const input = [RETURN_ACTION, RETURN_PARAMETERS].map((value) =>
    JSON.stringify(value),
  );
  const script = `(${handOver.toString()})(${input.join(", ")});`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${allow(STYLE)}; script-src ${allow(script)}; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Back to Obsidian</title>
<style>${STYLE}</style>
</head>
<body>
<p id="message">This page needs JavaScript. You can also copy its address and paste it in Obsidian.</p>
<div id="actions" hidden>
<a id="open">Open Obsidian</a>
<p>If nothing happens, copy this link and paste it in the settings of the plugin.</p>
<textarea id="link" readonly aria-label="Link to paste in Obsidian"></textarea>
<button id="copy" type="button">Copy link</button>
<p id="copied" role="status"></p>
</div>
<script>${script}</script>
</body>
</html>
`;
}

/**
 * Build a page that only holds a text.
 *
 * @param {string} title What the browser shows in its tab, and the page at its top.
 * @param {string[]} paragraphs The sentences to show, without any markup.
 * @returns {string} The text of the page, in HTML.
 */
function textPage(title, paragraphs) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${allow(STYLE)}; base-uri 'none'; form-action 'none'">
<meta name="robots" content="noindex">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body>
<h1>${title}</h1>
${paragraphs.map((text) => `<p>${text}</p>`).join("\n")}
</body>
</html>
`;
}

/**
 * The headers that Cloudflare Pages adds. Other hosts ignore this file.
 */
const HEADERS = `/*
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
  X-Robots-Tag: noindex
`;

/**
 * Write the files to host at an address.
 *
 * @param {string} siteUrl The address of the folder on the web.
 * @param {string} folder The folder to write in.
 */
export async function writeSite(siteUrl, folder) {
  const { clientMetadata, createAuthConfig } = await loadConfig();
  const config = createAuthConfig({ release: true, siteUrl });
  const metadata = `${JSON.stringify(clientMetadata(config), null, 2)}\n`;
  const files = {
    "client-metadata.json": metadata,
    "callback/index.html": await callbackPage(),
    // The page of the server links to it when it asks for the approval.
    "index.html": textPage("Obsidian sync AT Protocol", [
      "This site lets an Obsidian plugin sign in to your AT Protocol account.",
      "It only holds a description of the plugin, and the page that brings you back to Obsidian. It receives none of your notes, and keeps nothing about you.",
    ]),
    // Without it, Cloudflare Pages answers every wrong address with the home page.
    "404.html": textPage("Nothing here", ["This page does not exist."]),
    _headers: HEADERS,
  };
  for (const [name, content] of Object.entries(files)) {
    const path = join(folder, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
}

if (import.meta.main) {
  const siteUrl = process.env.OAUTH_SITE_URL;
  const [folder = "dist-site"] = process.argv.slice(2);
  if (!siteUrl) {
    console.error(
      "Set OAUTH_SITE_URL to the address that will hold the files.",
    );
    process.exit(1);
  }
  await writeSite(siteUrl, folder);
  console.log(`The files of ${folder}/ are ready to be online at ${siteUrl}.`);
  console.log("Serve client-metadata.json as application/json.");
}
