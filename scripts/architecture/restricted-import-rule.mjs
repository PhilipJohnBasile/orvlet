// The `restricted-import` rule (specs/desktop-build-contract.md): files listed under
// `restrictedImports` in architecture-policy.yaml may not import the listed module specifiers, in
// value or type position (static imports, re-exports, `import("x")` calls and `import("x").T` types).
// It exists so that small single-purpose preloads never bundle the whole `@orvlet/shared` barrel, and
// so that the preload, scheduler and host bundles import package subpaths only
// (specs/code-quality-gates.md, "Package side effects and subpath imports"). A path ending in `/**`
// names every source file under that folder (test files excluded).
import { promises as fs } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { posix } from "./policy.mjs";

/** Every module specifier `source` refers to, with its 1-based line. */
export function moduleSpecifiersOf(file, source) {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found = [];
  const add = (literal) => {
    found.push({ specifier: literal.text, line: sourceFile.getLineAndCharacterOfPosition(literal.getStart(sourceFile)).line + 1 });
  };
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      add(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
      add(node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      add(node.argument.literal);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return found;
}

const SOURCE_FILE = /\.(ts|tsx|mts|cts)$/u;
const TEST_FILE = /(\.d\.ts|\.test\.(ts|tsx|mts)|\.spec\.(ts|tsx))$/u;

async function sourceFilesUnder(dir) {
  const found = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await sourceFilesUnder(full)));
    else if (SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name)) found.push(full);
  }
  return found;
}

/** The files a `paths` entry names: one file, or every source file under `folder/**`. */
async function expandPath(cwd, relative) {
  if (!relative.endsWith("/**")) return [path.join(cwd, relative)];
  const dir = path.join(cwd, relative.slice(0, -3));
  try {
    return (await sourceFilesUnder(dir)).sort();
  } catch {
    throw new Error(`architecture-policy.yaml restrictedImports names a missing folder: ${posix(relative)}`);
  }
}

/** Runs every `restrictedImports` entry; each needs paths, forbidden specifiers and a reason. */
export async function restrictedImportViolations({ cwd, policy, violation }) {
  const violations = [];
  for (const entry of policy.restrictedImports ?? []) {
    if (!Array.isArray(entry?.paths) || entry.paths.length === 0 || !Array.isArray(entry?.forbid) || entry.forbid.length === 0 || !entry?.reason?.trim()) {
      throw new Error("architecture-policy.yaml restrictedImports entries need paths, forbid and a reason");
    }
    const forbidden = new Set(entry.forbid);
    const files = [];
    for (const relative of entry.paths) files.push(...(await expandPath(cwd, relative)));
    for (const file of [...new Set(files)]) {
      const relative = path.relative(cwd, file);
      let source;
      try {
        source = await fs.readFile(file, "utf8");
      } catch {
        throw new Error(`architecture-policy.yaml restrictedImports names a missing file: ${posix(relative)}`);
      }
      for (const { specifier, line } of moduleSpecifiersOf(file, source)) {
        if (!forbidden.has(specifier)) continue;
        violations.push(
          violation({
            rule: "restricted-import",
            file,
            detail: `${line}:${specifier}`,
            message: `line ${line} imports ${specifier}, which this file may not import: ${entry.reason.trim()}`,
            global: true,
          }),
        );
      }
    }
  }
  return violations;
}
