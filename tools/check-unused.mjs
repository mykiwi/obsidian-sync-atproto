/**
 * Fail when an export of src/ is used by nothing but the tests.
 *
 * Usage: node tools/check-unused.mjs [folder of the project]
 *
 * Code that only its tests call looks finished, and does nothing for the user.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";

/**
 * The folder of the project.
 */
const root = resolve(process.argv[2] ?? ".");

/**
 * The folder of the code that the plugin is built from.
 */
const source = join(root, "src");

/**
 * The files to check, without the generated ones.
 */
const files = readdirSync(source, { encoding: "utf8", recursive: true })
  .map((name) => join(source, name))
  .filter((name) => name.endsWith(".ts") && !name.includes("/lexicons/"));

/**
 * The exports that their own file does not use.
 *
 * @type {{ file: string; name: string }[]}
 */
const exported = [];

/**
 * What the files import from each other, as `file#name`, or `file#*` for all.
 *
 * @type {Set<string>}
 */
const imported = new Set();

/**
 * Count how many times a file writes each name.
 *
 * @param {ts.Node} tree The file.
 * @returns {Map<string, number>} The number of times, by name.
 */
function countNames(tree) {
  const counts = new Map();

  /**
   * Count the names of a part of the file.
   *
   * @param {ts.Node} node The part.
   */
  const visit = (node) => {
    if (ts.isIdentifier(node)) {
      counts.set(node.text, (counts.get(node.text) ?? 0) + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return counts;
}

/**
 * Remember what a statement takes from another file.
 *
 * @param {string} file The path of the file that holds the statement.
 * @param {ts.ImportDeclaration | ts.ExportDeclaration} node The statement.
 */
function readImport(file, node) {
  const from = node.moduleSpecifier;
  if (!from || !ts.isStringLiteral(from) || !from.text.startsWith(".")) {
    return;
  }
  const target = resolve(file, "..", from.text).replace(/\.js$/, ".ts");
  const clause = ts.isImportDeclaration(node)
    ? node.importClause?.namedBindings
    : node.exportClause;
  if (!clause || ts.isNamespaceImport(clause) || ts.isNamespaceExport(clause)) {
    imported.add(`${target}#*`);
    return;
  }
  for (const { name, propertyName } of clause.elements) {
    imported.add(`${target}#${(propertyName ?? name).text}`);
  }
}

/**
 * Get the names that a statement exports.
 *
 * A type is left out: it costs nothing in the bundle, and often names a public
 * shape.
 *
 * @param {ts.Statement} node The statement.
 * @returns {string[]} The names, none when the statement exports nothing.
 */
function exportedNames(node) {
  const isExported =
    ts.canHaveModifiers(node) &&
    ts
      .getModifiers(node)
      ?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword);
  if (!isExported) {
    return [];
  }
  if (ts.isVariableStatement(node)) {
    return node.declarationList.declarations.flatMap(({ name }) =>
      ts.isIdentifier(name) ? [name.text] : [],
    );
  }
  const named =
    ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isEnumDeclaration(node);
  return named && node.name ? [node.name.text] : [];
}

for (const file of files) {
  const tree = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.ES2022,
    true,
  );
  const counts = countNames(tree);
  for (const node of tree.statements) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      readImport(file, node);
    }
    for (const name of exportedNames(node)) {
      // Used in its own file: the export alone is useless, not the code.
      if (counts.get(name) === 1) {
        exported.push({ file, name });
      }
    }
  }
}

/**
 * The exports that nothing uses, except those of the entry point.
 */
const unused = exported.filter(
  ({ file, name }) =>
    file !== join(source, "obsidian", "main.ts") &&
    !imported.has(`${file}#${name}`) &&
    !imported.has(`${file}#*`),
);
for (const { file, name } of unused) {
  console.error(`${file.slice(root.length + 1)}: nothing uses ${name}.`);
}
if (unused.length > 0) {
  process.exit(1);
}
console.log(`Every export of ${files.length} files is used.`);
