import { defineConfig } from "vitest/config";

/** The vitest configuration: unit, simulation, PDS and UI suites. */
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
