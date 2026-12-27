/**
 * Serve the page that ends the sign-in of a development build.
 *
 * Usage: node tools/oauth-serve.mjs, then stop it with Ctrl+C.
 */
import { once } from "node:events";
import { createServer } from "node:http";
import { callbackPage, loadConfig } from "./oauth-site.mjs";

/**
 * Serve the page on this machine only, at the address that the plugin gives to
 * the servers.
 *
 * @returns {Promise<import("node:http").Server>} The server, which listens.
 */
export async function serveCallback() {
  const { LOCAL_RETURN_URL } = await loadConfig();
  const { hostname, pathname, port } = new URL(LOCAL_RETURN_URL);
  const page = await callbackPage();
  const server = createServer((request, response) => {
    const found = request.url?.split("?")[0] === pathname;
    response.writeHead(found ? 200 : 404, {
      "content-type": found ? "text/html; charset=utf-8" : "text/plain",
      "cache-control": "no-store",
    });
    response.end(found ? page : "Not found");
  });
  server.listen(Number(port), hostname);
  await once(server, "listening");
  console.log(`The sign-in page is at ${LOCAL_RETURN_URL}`);
  return server;
}

if (import.meta.main) {
  await serveCallback();
}
