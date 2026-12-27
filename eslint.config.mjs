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
  {
    files: ["src/**/*.ts", "tests/**/*.ts"],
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
);
