import obsidianmd from "eslint-plugin-obsidianmd";
import { defineConfig, globalIgnores } from "eslint/config";
import globals from "globals";

export default defineConfig(
  globalIgnores([
    ".claude",
    "dist",
    "vault",
    "src/lexicons",
    "eslint.config.mjs",
    "package.json",
    "tsconfig.json",
    "versions.json",
  ]),
  {
    languageOptions: {
      globals: globals.browser,
      parserOptions: {
        projectService: { allowDefaultProject: ["manifest.json"] },
        tsconfigRootDir: import.meta.dirname,
        extraFileExtensions: [".json"],
      },
    },
  },
  ...obsidianmd.configs.recommended,
  {
    // The tests run in Node, where `requestUrl` does not exist.
    files: ["tests/**"],
    rules: { "no-restricted-globals": "off" },
  },
);
