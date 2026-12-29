/**
 * Check that the sign-in pages are online, and the same as in a folder.
 *
 * Usage: node tools/oauth-check.mjs [folder] [address]
 *
 * The address is the one that the plugin gives, unless another one is given,
 * for instance to check a preview.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { SITE_URL } from "./site.mjs";

/**
 * The file behind each address, with what its type must contain.
 *
 * @type {[path: string, file: string, type: string][]}
 */
const PAGES = [
  ["client-metadata.json", "client-metadata.json", "application/json"],
  ["callback/", "callback/index.html", "text/html"],
  ["", "index.html", "text/html"],
  ["style.css", "style.css", "text/css"],
  // Some hosts say text/javascript, and others application/javascript.
  ["callback.js", "callback.js", "javascript"],
];

/**
 * Find why a request failed. The error itself only says that it did.
 *
 * @param {unknown} error What the request threw.
 * @returns {string} The words of the system.
 */
function reason(error) {
  return error instanceof Error && error.cause instanceof Error
    ? error.cause.message
    : String(error);
}

/**
 * Compare a page with its file.
 *
 * @param {string} address The full address of the page.
 * @param {string} path The place of the file on this machine.
 * @param {string} type What the type that the server announces must contain.
 * @returns {Promise<string | null>} What is wrong, or `null`.
 */
async function inspect(address, path, type) {
  // A server refuses a description that it has to look for elsewhere.
  let response;
  try {
    response = await fetch(address, { redirect: "manual" });
  } catch (error) {
    return `cannot be reached: ${reason(error)}`;
  }
  if (response.status !== 200) {
    const target = response.headers.get("location");
    return `answers ${response.status}${target ? `, to ${target}` : ""}`;
  }
  const given = response.headers.get("content-type") ?? "nothing";
  if (!given.includes(type)) {
    return `has the type ${given} instead of ${type}`;
  }
  return (await response.text()) === (await readFile(path, "utf8"))
    ? null
    : "is not the version of this machine";
}

/**
 * Check every page, and say what is wrong.
 *
 * @param {string} folder Where the pages are on this machine.
 * @param {string} site The address that holds them on the web.
 * @returns {Promise<boolean>} Whether all of them are right.
 */
async function checkSite(folder, site) {
  const base = `${site.replace(/\/+$/, "")}/`;
  let right = true;
  for (const [path, file, type] of PAGES) {
    const problem = await inspect(base + path, join(folder, file), type);
    right &&= problem === null;
    console.log(
      `${problem ? "✗" : "✓"} ${base}${path} ${problem ?? "is right"}`,
    );
  }
  return right;
}

if (import.meta.main) {
  const [folder = "oauth", site = SITE_URL] = process.argv.slice(2);
  if (!site) {
    console.error("OAUTH_SITE_URL is empty: give the address to check.");
    process.exit(1);
  }
  process.exitCode = (await checkSite(folder, site)) ? 0 : 1;
}
