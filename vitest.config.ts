import { defineConfig } from "vitest/config";

/** The vitest configuration: unit, simulation, PDS and UI suites. */
export default defineConfig({
  resolve: {
    alias: [
      {
        find: "obsidian",
        replacement: new URL("./tests/mocks/obsidian.ts", import.meta.url)
          .pathname,
      },
    ],
  },
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: "./tools/test-setup.mjs",
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
