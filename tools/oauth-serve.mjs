/**
 * Serve the page that ends the sign-in of a development build.
 *
 * Usage: node tools/oauth-serve.mjs, then stop it with Ctrl+C.
 */
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/**
 * Read the address of the page from the code of the plugin, so that both always
 * agree.
 *
 * @returns {Promise<URL>} The address that the plugin gives to the servers.
 */
async function returnUrl() {
  const { outputFiles } = await build({
    entryPoints: [
      fileURLToPath(new URL("../src/core/auth/config.ts", import.meta.url)),
    ],
    bundle: true,
    format: "esm",
    write: false,
  });
  const code = Buffer.from(outputFiles[0]?.contents ?? "").toString("base64");
  const config = await import(`data:text/javascript;base64,${code}`);
  return new URL(config.LOCAL_RETURN_URL);
}

/**
 * Serve the page on this machine only, at the address that the plugin gives to
 * the servers.
 *
 * @returns {Promise<import("node:http").Server>} The server, which listens.
 */
export async function serveCallback() {
  const url = await returnUrl();
  /**
   * The file behind each path, with its type.
   *
   * @type {Record<string, [file: string, type: string]>}
   */
  const files = {
    [url.pathname]: ["callback/index.html", "text/html"],
    "/style.css": ["style.css", "text/css"],
    "/callback.js": ["callback.js", "text/javascript"],
  };
  const pages = new Map();
  for (const [path, [file, type]] of Object.entries(files)) {
    const source = new URL(`../oauth/${file}`, import.meta.url);
    pages.set(path, { type, body: await readFile(source, "utf8") });
  }
  const server = createServer((request, response) => {
    const found = pages.get(request.url?.split("?")[0]);
    response.writeHead(found ? 200 : 404, {
      "content-type": `${found?.type ?? "text/plain"}; charset=utf-8`,
      "cache-control": "no-store",
    });
    response.end(found?.body ?? "Not found");
  });
  server.listen(Number(url.port), url.hostname);
  await once(server, "listening");
  console.log(`The sign-in page is at ${url.href}`);
  return server;
}

if (import.meta.main) {
  await serveCallback();
}
