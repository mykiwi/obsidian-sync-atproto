import jsdoc from "eslint-plugin-jsdoc";
import obsidianmd from "eslint-plugin-obsidianmd";
import { defineConfig, globalIgnores } from "eslint/config";
import globals from "globals";

export default defineConfig(
  globalIgnores([
    ".claude",
    "dist",
    "dist-dev",
    "vault",
    "devices",
    "src/core/lexicons",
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
  {
    files: ["src/**/*.ts", "tests/**/*.ts", "tools/**/*.mjs", "oauth/**/*.js"],
    plugins: { jsdoc },
    settings: {
      jsdoc: {
        mode: "typescript",
        tagNamePreference: { rejects: "throws" },
      },
    },
    rules: {
      "jsdoc/require-jsdoc": [
        "error",
        {
          contexts: [
            "TSInterfaceDeclaration",
            "TSTypeAliasDeclaration",
            "TSEnumDeclaration",
            "TSEnumMember",
            'TSModuleDeclaration[kind!="global"]',
            ":matches(TSInterfaceBody, TSTypeAliasDeclaration > TSTypeLiteral) > :matches(TSPropertySignature, TSMethodSignature, TSIndexSignature, TSCallSignatureDeclaration)",
            "ClassBody > MethodDefinition",
            "TSAbstractMethodDefinition",
            "PropertyDefinition",
            "TSAbstractPropertyDefinition",
            "AccessorProperty",
            "TSAbstractAccessorProperty",
            "TSDeclareFunction",
            "ExportNamedDeclaration > VariableDeclaration",
            "Program > VariableDeclaration",
          ],
          require: {
            FunctionDeclaration: true,
            ClassDeclaration: true,
            MethodDefinition: false,
            ClassExpression: false,
            ArrowFunctionExpression: false,
            FunctionExpression: false,
          },
          exemptEmptyConstructors: false,
          enableFixer: false,
        },
      ],
      "jsdoc/require-description": [
        "error",
        { contexts: ["any"], descriptionStyle: "body" },
      ],
      "jsdoc/informative-docs": "error",
      "jsdoc/match-description": [
        "error",
        {
          contexts: ["any"],
          matchDescription:
            "^\\n?[A-Z`\\d](?:(?!\\n\\n)[\\s\\S])*\\.(?:\\n\\n[\\s\\S]*)?\\s*$",
          tags: {
            param: "^[A-Z`\\d][\\s\\S]*\\.\\s*$",
            returns: "^[A-Z`\\d][\\s\\S]*\\.\\s*$",
            throws: "^[A-Z`\\d][\\s\\S]*\\.\\s*$",
          },
        },
      ],
      "jsdoc/multiline-blocks": ["error", { noSingleLineBlocks: true }],
      "jsdoc/lines-before-block": ["error", { lines: 1 }],
      "jsdoc/no-blank-block-descriptions": "error",
      "jsdoc/no-bad-blocks": "error",
      "jsdoc/no-multi-asterisks": "error",
      "jsdoc/require-asterisk-prefix": "error",
      "jsdoc/check-alignment": "error",
      "jsdoc/no-types": "error",
      "jsdoc/check-tag-names": ["error", { typed: true }],
      "jsdoc/empty-tags": "error",
      "jsdoc/check-param-names": ["error", { checkDestructured: false }],
      "jsdoc/require-param": [
        "error",
        {
          ignoreWhenAllParamsMissing: true,
          checkDestructured: false,
          enableFixer: false,
        },
      ],
      "jsdoc/require-param-description": "error",
      "jsdoc/require-hyphen-before-param-description": ["error", "never"],
      "jsdoc/require-returns-description": "error",
      "jsdoc/require-returns-check": "error",
      "jsdoc/require-throws": ["error", { checkLocalCalls: true }],
      "jsdoc/require-rejects": "error",
      "jsdoc/require-throws-type": "error",
      "jsdoc/require-throws-description": "error",
      "jsdoc/tag-lines": ["error", "any", { startLines: 1 }],
      "jsdoc/sort-tags": [
        "error",
        {
          linesBetween: 1,
          tagSequence: [
            { tags: ["template"] },
            { tags: ["param", "returns"] },
            { tags: ["throws"] },
            { tags: ["deprecated", "see", "example"] },
          ],
        },
      ],
      "jsdoc/no-restricted-syntax": [
        "error",
        {
          contexts: [
            {
              context:
                'MethodDefinition[kind="constructor"]:has(TSParameterProperty)',
              comment: 'JsdocBlock:not(:has(JsdocTag[tag="param"]))',
              message:
                "Describe each parameter of a constructor that declares properties.",
            },
            {
              context: 'MethodDefinition[kind="constructor"]',
              comment:
                "JsdocBlock:not([description=/^Create a new .+ instance\\./])",
              message: 'Start with "Create a new ... instance."',
            },
          ],
        },
      ],
      "capitalized-comments": [
        "error",
        "always",
        {
          ignoreConsecutiveComments: true,
          ignorePattern: "(oxfmt|prettier)-ignore|(v8|c8) ignore",
        },
      ],
      "no-inline-comments": "error",
      "no-warning-comments": "error",
    },
  },
  {
    // The tools are programs for Node, and the sign-in pages run in a browser:
    // neither is a part of the plugin. Their comments hold their types, which
    // `tsc` checks.
    files: ["tools/**/*.mjs", "oauth/**/*.js"],
    languageOptions: {
      globals: globals.node,
      parserOptions: { projectService: false },
    },
    rules: {
      // These are for code that runs in the application.
      "no-console": "off",
      "no-restricted-globals": "off",
      "no-unsanitized/method": "off",
      "@microsoft/sdl/no-inner-html": "off",
      "obsidianmd/hardcoded-config-path": "off",
      "obsidianmd/no-nodejs-modules": "off",
      "obsidianmd/no-static-styles-assignment": "off",
      "obsidianmd/prefer-active-doc": "off",
      "obsidianmd/prefer-window-timers": "off",
      "obsidianmd/rule-custom-message": "off",
      "jsdoc/no-types": "off",
      "jsdoc/check-tag-names": ["error", { typed: false }],
      "jsdoc/check-types": "error",
      "jsdoc/valid-types": "error",
      "jsdoc/require-param-type": "error",
      "jsdoc/require-returns-type": "error",
    },
  },
  {
    // Ported verbatim from RESEARCH/merge/src: keep the original comments.
    files: [
      "src/core/merge/merge3.ts",
      "tests/unit/merge-corpus.ts",
      "tests/unit/merge3.test.ts",
    ],
    rules: {
      "jsdoc/require-jsdoc": "off",
      "jsdoc/require-description": "off",
      "jsdoc/informative-docs": "off",
      "jsdoc/match-description": "off",
      "jsdoc/multiline-blocks": "off",
      "jsdoc/lines-before-block": "off",
      "jsdoc/no-blank-block-descriptions": "off",
      "jsdoc/no-bad-blocks": "off",
      "jsdoc/no-multi-asterisks": "off",
      "jsdoc/require-asterisk-prefix": "off",
      "jsdoc/check-alignment": "off",
      "jsdoc/no-types": "off",
      "jsdoc/check-tag-names": "off",
      "jsdoc/empty-tags": "off",
      "jsdoc/check-param-names": "off",
      "jsdoc/require-param": "off",
      "jsdoc/require-param-description": "off",
      "jsdoc/require-hyphen-before-param-description": "off",
      "jsdoc/require-returns-description": "off",
      "jsdoc/require-returns-check": "off",
      "jsdoc/require-throws": "off",
      "jsdoc/require-rejects": "off",
      "jsdoc/require-throws-type": "off",
      "jsdoc/require-throws-description": "off",
      "jsdoc/tag-lines": "off",
      "jsdoc/sort-tags": "off",
      "jsdoc/no-restricted-syntax": "off",
      "capitalized-comments": "off",
      "no-inline-comments": "off",
      "no-warning-comments": "off",
    },
  },
  {
    files: ["src/**/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.property.name='structuredClone']",
          message: "Use a manual copy: iOS < 15.4 has no structuredClone.",
        },
        {
          selector: "CallExpression[callee.property.name='randomUUID']",
          message: "Use randomBytes: iOS < 15.4 has no crypto.randomUUID.",
        },
        {
          selector: "MemberExpression[property.name='locks']",
          message: "iOS < 15.4 has no navigator.locks.",
        },
        {
          selector: "CallExpression[callee.property.name='at']",
          message: "iOS < 15.4 has no Array.prototype.at.",
        },
        {
          selector: "CallExpression[callee.property.name='hasOwn']",
          message: "iOS < 15.4 has no Object.hasOwn.",
        },
      ],
    },
  },
  ...[
    // The core and the commands run anywhere: Obsidian gives them the disk,
    // the databases and the screens.
    ["core", "obsidian|cli"],
    ["cli", "obsidian"],
  ].map(([folder, others]) => ({
    files: [`src/${folder}/**/*.ts`],
    rules: {
      // The other rule of this name belongs to the plugins of Obsidian.
      "no-restricted-imports": [
        "error",
        {
          paths: ["obsidian"],
          patterns: [
            {
              regex: `^\\.\\.?/.*(${others})/`,
              message: `src/${folder}/ must not depend on this folder.`,
            },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        "app",
        "document",
        "fetch",
        "indexedDB",
        "localStorage",
        "navigator",
        "window",
      ],
    },
  })),
);
