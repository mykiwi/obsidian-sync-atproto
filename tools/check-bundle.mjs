/**
 * Fail when the built plugin lacks a part that only a string can prove.
 *
 * Usage: node tools/check-bundle.mjs [bundle]
 *
 * The bundler drops what nothing calls: a plugin that never starts its engine
 * builds without any error.
 */
import { readFileSync } from "node:fs";

/**
 * The path of the bundle to check.
 */
const [file = "dist/main.js"] = process.argv.slice(2);

/**
 * The code that users would run.
 */
const bundle = readFileSync(file, "utf8");

/**
 * A text that only one part of the plugin holds, for each part.
 */
const PARTS = {
  "key derivation": "atproto-obsidian-e2ee-v1",
  "blob packs": "The pack is too large.",
  "commit records": "software.mk.obsidian.commit",
  "remote reading": "com.atproto.space.listRepoOps",
  "atomic writes": "com.atproto.space.applyWrites",
  "conflict copies": "conflict-copy",
  "local database": "indexedDB",
  "sign-in": "atproto-oauth",
};

/**
 * What only a development build holds: the test server and the source map.
 */
const FORBIDDEN = ["localhost:2582", "localhost:2583", "sourceMappingURL"];

/**
 * What is wrong with the bundle, one sentence each.
 */
const problems = [
  ...Object.entries(PARTS)
    .filter(([, text]) => !bundle.includes(text))
    .map(([name, text]) => `${file} has no ${name}: "${text}" is not there.`),
  ...FORBIDDEN.filter((text) => bundle.includes(text)).map(
    (text) => `${file} holds a development setting: "${text}".`,
  ),
];

for (const problem of problems) {
  console.error(problem);
}
if (problems.length > 0) {
  process.exit(1);
}
console.log(`${file} holds its ${Object.keys(PARTS).length} parts.`);
