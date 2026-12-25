// Rewrites static named imports from side-effect-free workspace barrels (`@orvlet/shared`,
// `@orvlet/services/node`) to their defining module files during CJS CLI bundling.
//
// In esbuild's `format: "cjs"`, any dynamic `import()` wraps transitively imported ESM modules in
// lazy `__esm(...)` initializers, which prevents esbuild from dropping unused `export *` / named
// re-exports through barrel files even when `package.json` declares `"sideEffects": false`.
// Resolving static named imports directly to the defining file lets esbuild bundle only the modules
// the CLI actually references while leaving namespace, default, dynamic, and ambiguous imports intact.
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname, relative, resolve } from "node:path";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const AMBIGUOUS = Symbol("ambiguous");
const LOADER_BY_EXT = {
  ".ts": "ts",
  ".tsx": "tsx",
  ".mts": "ts",
  ".js": "js",
  ".mjs": "js",
};

function resolveRelativeModule(fromFile, specifier) {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return undefined;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [];
  if (/\.(?:js|mjs)$/.test(base)) {
    const stem = base.replace(/\.(?:js|mjs)$/, "");
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, base);
  } else {
    candidates.push(
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.mts`,
      `${base}.js`,
      `${base}.mjs`,
      resolve(base, "index.ts"),
      resolve(base, "index.tsx"),
      resolve(base, "index.js"),
    );
  }
  return candidates.find((candidate) => existsSync(candidate));
}

function readPackageSideEffects(packageRoot) {
  const manifest = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8"));
  if (manifest.sideEffects === false) return new Set();
  if (Array.isArray(manifest.sideEffects)) {
    return new Set(manifest.sideEffects.map((entry) => resolve(packageRoot, entry)));
  }
  return null;
}

function isInsideDirectory(file, directory) {
  const rel = relative(directory, file);
  return rel !== "" && !rel.startsWith("..") && !rel.includes("node_modules");
}

function addLocalExport(map, name, file) {
  if (!name || name === "default") return;
  map.set(name, { file, importedName: name });
}

function collectDeclaredNames(bindingName, out) {
  if (ts.isIdentifier(bindingName)) {
    out.push(bindingName.text);
  } else if (ts.isObjectBindingPattern(bindingName) || ts.isArrayBindingPattern(bindingName)) {
    for (const element of bindingName.elements) {
      if (ts.isBindingElement(element)) collectDeclaredNames(element.name, out);
    }
  }
}

function hasExportModifier(node) {
  return Boolean(
    ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword),
  );
}

function hasDefaultModifier(node) {
  return Boolean(
    ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword),
  );
}

/** Builds a symbol -> `{ file, importedName } | { file, namespace: true }` table for one barrel. */
export function indexSideEffectFreeBarrel({ barrelFile, packageRoot }) {
  const sideEffects = readPackageSideEffects(packageRoot);
  if (sideEffects === null) {
    throw new Error(`Barrel package does not declare sideEffects metadata: ${packageRoot}`);
  }
  if (sideEffects.has(barrelFile)) {
    throw new Error(`Barrel entry itself has declared side effects: ${barrelFile}`);
  }

  const fileExportsCache = new Map();
  const inProgress = new Set();

  function mergeExport(map, name, entry) {
    const existing = map.get(name);
    if (!existing) {
      map.set(name, entry);
      return;
    }
    if (existing === AMBIGUOUS) return;
    if (
      existing.file !== entry.file ||
      existing.importedName !== entry.importedName ||
      Boolean(existing.namespace) !== Boolean(entry.namespace)
    ) {
      map.set(name, AMBIGUOUS);
    }
  }

  function indexFile(filePath) {
    if (fileExportsCache.has(filePath)) return fileExportsCache.get(filePath);
    if (inProgress.has(filePath)) return new Map();
    inProgress.add(filePath);

    const map = new Map();
    const sourceText = readFileSync(filePath, "utf8");
    const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, false);

    for (const stmt of sf.statements) {
      if (ts.isExportDeclaration(stmt)) {
        const moduleSpec =
          stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
            ? stmt.moduleSpecifier.text
            : undefined;
        if (!moduleSpec) {
          if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
            for (const element of stmt.exportClause.elements) {
              addLocalExport(map, element.name.text, filePath);
            }
          }
          continue;
        }
        const target = resolveRelativeModule(filePath, moduleSpec);
        if (!target || !isInsideDirectory(target, packageRoot) || sideEffects.has(target)) {
          continue;
        }
        if (!stmt.exportClause) {
          const targetExports = indexFile(target);
          for (const [name, entry] of targetExports.entries()) {
            if (name === "default") continue;
            if (entry === AMBIGUOUS) map.set(name, AMBIGUOUS);
            else mergeExport(map, name, entry);
          }
        } else if (ts.isNamespaceExport(stmt.exportClause)) {
          mergeExport(map, stmt.exportClause.name.text, { file: target, namespace: true });
        } else if (ts.isNamedExports(stmt.exportClause)) {
          const targetExports = indexFile(target);
          for (const element of stmt.exportClause.elements) {
            const origName = element.propertyName ? element.propertyName.text : element.name.text;
            const exportedName = element.name.text;
            const resolved = targetExports.get(origName);
            if (resolved === AMBIGUOUS) {
              map.set(exportedName, AMBIGUOUS);
            } else if (resolved) {
              mergeExport(map, exportedName, resolved);
            } else {
              mergeExport(map, exportedName, { file: target, importedName: origName });
            }
          }
        }
        continue;
      }

      if (!hasExportModifier(stmt) || hasDefaultModifier(stmt)) continue;

      if (ts.isVariableStatement(stmt)) {
        const names = [];
        for (const decl of stmt.declarationList.declarations) {
          collectDeclaredNames(decl.name, names);
        }
        for (const name of names) addLocalExport(map, name, filePath);
      } else if (
        (ts.isFunctionDeclaration(stmt) ||
          ts.isClassDeclaration(stmt) ||
          ts.isInterfaceDeclaration(stmt) ||
          ts.isTypeAliasDeclaration(stmt) ||
          ts.isEnumDeclaration(stmt) ||
          ts.isModuleDeclaration(stmt)) &&
        stmt.name &&
        ts.isIdentifier(stmt.name)
      ) {
        addLocalExport(map, stmt.name.text, filePath);
      }
    }

    inProgress.delete(filePath);
    fileExportsCache.set(filePath, map);
    return map;
  }

  return indexFile(barrelFile);
}

/** Rewrites static named imports in `source` according to `barrels` (`Map<specifier, { barrelFile, exports }>`). */
export function rewriteBarrelImports(source, filePath, barrels) {
  let maybeMatches = false;
  for (const specifier of barrels.keys()) {
    if (source.includes(specifier)) {
      maybeMatches = true;
      break;
    }
  }
  if (!maybeMatches) return null;

  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, false);
  const edits = [];

  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) {
        continue;
      }
      if (!stmt.exportClause || !ts.isNamedExports(stmt.exportClause)) continue;
      const specifier = stmt.moduleSpecifier.text;
      const barrel = barrels.get(specifier);
      if (!barrel) continue;

      const grouped = new Map();
      const namespaceExports = [];
      const remaining = [];
      let rewroteAny = false;

      for (const element of stmt.exportClause.elements) {
        const importedName = element.propertyName ? element.propertyName.text : element.name.text;
        const exportedName = element.name.text;
        const entry = barrel.exports.get(importedName);
        if (!entry || entry === AMBIGUOUS || entry.file === barrel.barrelFile) {
          const prefix = element.isTypeOnly ? "type " : "";
          remaining.push(
            importedName === exportedName
              ? `${prefix}${exportedName}`
              : `${prefix}${importedName} as ${exportedName}`,
          );
          continue;
        }
        rewroteAny = true;
        if (entry.namespace) {
          namespaceExports.push(
            `export ${element.isTypeOnly ? "type " : ""}* as ${exportedName} from ${JSON.stringify(entry.file)};`,
          );
          continue;
        }
        let list = grouped.get(entry.file);
        if (!list) {
          list = [];
          grouped.set(entry.file, list);
        }
        const prefix = element.isTypeOnly ? "type " : "";
        list.push(
          entry.importedName === exportedName
            ? `${prefix}${exportedName}`
            : `${prefix}${entry.importedName} as ${exportedName}`,
        );
      }

      if (!rewroteAny) continue;

      const parts = [];
      for (const [targetFile, specs] of grouped.entries()) {
        parts.push(`export { ${specs.join(", ")} } from ${JSON.stringify(targetFile)};`);
      }
      for (const nsExport of namespaceExports) {
        parts.push(nsExport);
      }
      if (remaining.length > 0) {
        parts.push(`export { ${remaining.join(", ")} } from ${JSON.stringify(specifier)};`);
      }

      const start = stmt.getStart(sf);
      const end = stmt.getEnd();
      const originalNewlines = source.slice(start, end).match(/\n/g)?.length ?? 0;
      edits.push({
        start,
        end,
        replacement: parts.join(" ") + "\n".repeat(originalNewlines),
      });
      continue;
    }

    if (!ts.isImportDeclaration(stmt)) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const specifier = stmt.moduleSpecifier.text;
    const barrel = barrels.get(specifier);
    if (!barrel) continue;

    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly || clause.name) continue;
    if (!clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;

    const grouped = new Map();
    const namespaceImports = [];
    const remaining = [];
    let rewroteAny = false;

    for (const element of clause.namedBindings.elements) {
      const importedName = element.propertyName ? element.propertyName.text : element.name.text;
      const localName = element.name.text;
      const entry = barrel.exports.get(importedName);
      if (!entry || entry === AMBIGUOUS || entry.file === barrel.barrelFile) {
        const prefix = element.isTypeOnly ? "type " : "";
        remaining.push(
          importedName === localName
            ? `${prefix}${localName}`
            : `${prefix}${importedName} as ${localName}`,
        );
        continue;
      }
      rewroteAny = true;
      if (entry.namespace) {
        namespaceImports.push(
          `import ${element.isTypeOnly ? "type " : ""}* as ${localName} from ${JSON.stringify(entry.file)};`,
        );
        continue;
      }
      let list = grouped.get(entry.file);
      if (!list) {
        list = [];
        grouped.set(entry.file, list);
      }
      const prefix = element.isTypeOnly ? "type " : "";
      list.push(
        entry.importedName === localName
          ? `${prefix}${localName}`
          : `${prefix}${entry.importedName} as ${localName}`,
      );
    }

    if (!rewroteAny) continue;

    const parts = [];
    for (const [targetFile, specs] of grouped.entries()) {
      parts.push(`import { ${specs.join(", ")} } from ${JSON.stringify(targetFile)};`);
    }
    for (const nsImport of namespaceImports) {
      parts.push(nsImport);
    }
    if (remaining.length > 0) {
      parts.push(`import { ${remaining.join(", ")} } from ${JSON.stringify(specifier)};`);
    }

    const start = stmt.getStart(sf);
    const end = stmt.getEnd();
    const originalNewlines = source.slice(start, end).match(/\n/g)?.length ?? 0;
    edits.push({
      start,
      end,
      replacement: parts.join(" ") + "\n".repeat(originalNewlines),
    });
  }

  if (edits.length === 0) return null;
  let output = source;
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const { start, end, replacement } = edits[i];
    output = output.slice(0, start) + replacement + output.slice(end);
  }
  return output;
}

export function createBarrelDebarrelPlugin({ barrels: barrelSpecs }) {
  const barrels = new Map();
  const barrelFiles = new Set();
  for (const { specifier, barrelFile, packageRoot } of barrelSpecs) {
    barrels.set(specifier, {
      barrelFile,
      exports: indexSideEffectFreeBarrel({ barrelFile, packageRoot }),
    });
    barrelFiles.add(barrelFile);
  }

  return {
    name: "orvlet-barrel-debarrel",
    setup(builder) {
      builder.onLoad({ filter: /\.(?:ts|tsx|mts|js|mjs)$/, namespace: "file" }, async (args) => {
        if (args.path.includes("node_modules") || barrelFiles.has(args.path)) return;
        const loader = LOADER_BY_EXT[extname(args.path)];
        if (!loader) return;
        const source = await readFile(args.path, "utf8");
        const rewritten = rewriteBarrelImports(source, args.path, barrels);
        if (rewritten === null) return;
        return {
          contents: rewritten,
          loader,
          resolveDir: dirname(args.path),
        };
      });
    },
  };
}
