/**
 * Build the plugin.
 *
 * Usage: node tools/build.mjs release|dev
 *
 * - `release` writes dist/. OAUTH_SITE_URL is the folder of the web that holds
 *   the two sign-in files. Without it, the user pastes the address of the last
 *   page by hand.
 * - `dev` writes dist-dev/ again at each change, until Ctrl+C.
 */
import { build, context } from "esbuild";

/**
 * Describe a build of the plugin to the bundler.
 *
 * @param {string} folder The folder to write in.
 * @param {Record<string, string | boolean>} values The values that
 *   `src/core/auth/config.ts` reads, by name.
 * @returns {import("esbuild").BuildOptions} The options.
 */
function describeBuild(folder, values) {
  return {
    // The two other files of a plugin are copied, and watched like the code.
    entryPoints: [
      { in: "src/obsidian/main.ts", out: "main" },
      { in: "manifest.json", out: "manifest" },
      { in: "styles.css", out: "styles" },
    ],
    loader: { ".json": "copy", ".css": "copy" },
    outdir: folder,
    bundle: true,
    format: "cjs",
    platform: "browser",
    target: "es2021",
    // Node modules are not external: a dependency that needs one breaks the
    // build here, and not the plugin on iOS and Android.
    external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
    define: Object.fromEntries(
      Object.entries(values).map(([name, value]) => [
        name,
        JSON.stringify(value),
      ]),
    ),
    logLevel: "info",
  };
}

/**
 * Write the plugin of the test vault again at each change.
 *
 * @param {Record<string, string | boolean>} [values] The values that differ
 *   from those of a development build.
 * @returns {Promise<import("esbuild").BuildContext>} The watch, which the
 *   caller has to dispose.
 */
export async function watchPlugin(values = {}) {
  const watching = await context({
    ...describeBuild("dist-dev", values),
    sourcemap: "inline",
  });
  await watching.watch();
  return watching;
}

if (import.meta.main) {
  const [mode] = process.argv.slice(2);
  if (mode === "release") {
    const { OAUTH_SITE_URL = "" } = process.env;
    const values = {
      BUILD_RELEASE: true,
      BUILD_OAUTH_SITE_URL: OAUTH_SITE_URL,
    };
    await build({ ...describeBuild("dist", values), minify: true });
  } else if (mode === "dev") {
    await watchPlugin();
  } else {
    console.error("Say which build you want: release or dev.");
    process.exit(1);
  }
}
