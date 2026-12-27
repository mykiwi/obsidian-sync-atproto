import { defineConfig } from "vitest/config";

/** The vitest configuration: unit, simulation, PDS and UI suites. */
export default defineConfig({
  resolve: {
    alias: [
      {
        find: "@atproto/oauth-client-browser/dist/browser-runtime-implementation.js",
        replacement: new URL(
          "./node_modules/@atproto/oauth-client-browser/dist/browser-runtime-implementation.js",
          import.meta.url,
        ).pathname,
      },
      {
        find: "obsidian",
        replacement: new URL("./tests/mocks/obsidian.ts", import.meta.url)
          .pathname,
      },
    ],
  },
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
