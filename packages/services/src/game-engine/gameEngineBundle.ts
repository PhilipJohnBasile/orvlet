// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The local game build toolchain (specs/game-engine-mode.md, rows 2845, 2848): Node's own TypeScript
// type stripper plus a tiny ESM-bundling pass. No download, no third-party bundler, and the output
// is a classic script so the static export plays from file://. It supports the engine's TS subset
// (named exports, destructured imports, JSON default imports); anything else fails with the file.
import { stripTypeScriptTypes } from "node:module";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

interface ModuleSource {
  id: string;
  path: string;
  source: string;
}

type ImportTarget = { kind: "module"; id: string; path: string } | { kind: "json"; path: string };

const IMPORT_LINE = /^import\s+(.*?)\s+from\s+["'](.+?)["'];?\s*$/u;
const SIDE_EFFECT_IMPORT = /^import\s+["'](.+?)["'];?\s*$/u;
const EXPORT_DECLARATION = /^export\s+(const|let|var|function|async function|class)\s+([A-Za-z_$][\w$]*)/u;
const EXPORT_LIST = /^export\s*\{([^}]*)\}\s*;?\s*$/u;

function strip(source: string, path: string): string {
  try {
    return stripTypeScriptTypes(source, { mode: "strip", sourceUrl: path });
  } catch (error) {
    throw new Error(`${relative(process.cwd(), path)} cannot be built by the local TypeScript stripper: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function moduleId(root: string, path: string): string {
  return relative(root, path).replace(/\.(ts|mts|js|mjs|json)$/u, "");
}

async function resolveImport(root: string, from: string, specifier: string): Promise<ImportTarget> {
  if (!specifier.startsWith(".")) throw new Error(`${relative(root, from)} imports "${specifier}"; the generated engine may import only project files.`);
  const base = join(dirname(from), specifier.replace(/\.(js|mjs)$/u, ""));
  if (specifier.endsWith(".json")) return { kind: "json", path: base };
  for (const candidate of [`${base}.ts`, `${base}.mts`, `${base}.js`, base]) {
    if (await access(candidate).then(() => true, () => false)) return { kind: "module", id: moduleId(root, candidate), path: candidate };
  }
  throw new Error(`${relative(root, from)} imports "${specifier}", which does not exist.`);
}

function parseNames(clause: string): string[] {
  return clause
    .replace(/[{}]/gu, "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value && !value.startsWith("type "))
    .map((value) => value.split(/\s+as\s+/u)[0]?.trim() ?? value);
}

async function transformModule(root: string, module: ModuleSource, mode: "bundle" | "esm"): Promise<{ code: string; dependencies: string[] }> {
  const stripped = strip(module.source, module.path);
  const dependencies: string[] = [];
  const exported: string[] = [];
  const body: string[] = [];
  for (const line of stripped.split("\n")) {
    if (SIDE_EFFECT_IMPORT.test(line)) {
      const specifier = SIDE_EFFECT_IMPORT.exec(line)?.[1] ?? "";
      const target = await resolveImport(root, module.path, specifier);
      if (target.kind === "module") dependencies.push(target.id);
      continue;
    }
    const imported = IMPORT_LINE.exec(line);
    if (imported) {
      const clause = imported[1] ?? "";
      const target = await resolveImport(root, module.path, imported[2] ?? "");
      if (target.kind === "json") {
        const name = clause.trim();
        if (!/^[A-Za-z_$][\w$]*$/u.test(name)) throw new Error(`${relative(root, module.path)} must import JSON with a single default name.`);
        body.push(`const ${name} = ${JSON.stringify(JSON.parse(await readFile(target.path, "utf8")))};`);
        continue;
      }
      dependencies.push(target.id);
      if (clause.startsWith("* as ")) {
        body.push(`const ${clause.slice(5).trim()} = __require(${JSON.stringify(target.id)});`);
      } else if (clause.includes("{")) {
        const brace = clause.indexOf("{");
        const before = clause.slice(0, brace).replace(/,\s*$/u, "").trim();
        const names = parseNames(clause.slice(brace));
        if (before) body.push(`const ${before} = __require(${JSON.stringify(target.id)}).default;`);
        if (names.length > 0) body.push(`const { ${names.join(", ")} } = __require(${JSON.stringify(target.id)});`);
      } else {
        body.push(`const ${clause.trim()} = __require(${JSON.stringify(target.id)}).default;`);
      }
      continue;
    }
    const list = EXPORT_LIST.exec(line);
    if (list) {
      for (const entry of parseNames(list[1] ?? "")) {
        const [local, alias] = entry.split(/\s+as\s+/u).map((value) => value.trim());
        if (local) body.push(`exports.${alias ?? local} = ${local};`);
      }
      continue;
    }
    const declaration = EXPORT_DECLARATION.exec(line);
    if (declaration) {
      exported.push(declaration[2] ?? "");
      body.push(line.replace(/^export\s+/u, ""));
      continue;
    }
    if (/^export\s+default\b/u.test(line)) throw new Error(`${relative(root, module.path)} uses a default export; use named exports in the engine.`);
    body.push(line);
  }
  if (/\bimport\s+[^\n]*\bfrom\b|\bexport\s+default\b/u.test(body.join("\n"))) {
    throw new Error(`${relative(root, module.path)} uses an import or export form the local bundler does not support; keep imports on one line with named exports.`);
  }
  if (mode === "esm") {
    const names = exported.filter(Boolean);
    return { code: `${body.join("\n")}\nexport { ${names.join(", ")} };\n`, dependencies };
  }
  const registration = exported.filter(Boolean).map((name) => `exports.${name} = ${name};`).join("\n");
  return { code: `__define(${JSON.stringify(module.id)}, function (exports, __require) {\n${body.join("\n")}\n${registration}\n});\n`, dependencies };
}

async function collectModules(root: string, entry: string): Promise<ModuleSource[]> {
  const seen = new Set<string>();
  const order: ModuleSource[] = [];
  const visit = async (path: string) => {
    const id = moduleId(root, path);
    if (seen.has(id)) return;
    seen.add(id);
    const source = await readFile(path, "utf8").catch(() => {
      throw new Error(`${relative(root, path)} does not exist; the engine needs ${relative(root, entry)} and its imports.`);
    });
    const module: ModuleSource = { id, path, source };
    for (const line of strip(source, path).split("\n")) {
      const side = SIDE_EFFECT_IMPORT.exec(line);
      const imported = side ? null : IMPORT_LINE.exec(line);
      const specifier = side?.[1] ?? imported?.[2];
      if (!specifier) continue;
      const target = await resolveImport(root, path, specifier);
      if (target.kind === "module") await visit(target.path);
    }
    order.push(module);
  };
  await visit(entry);
  return order;
}

/** Bundles src/main.ts into one classic script with a tiny module registry. */
export async function bundleGame(root: string, outDir: string): Promise<void> {
  const modules = await collectModules(root, join(root, "src/main.ts"));
  await mkdir(outDir, { recursive: true });
  const defined: string[] = [];
  for (const module of modules) defined.push((await transformModule(root, module, "bundle")).code);
  const output = `(function () {
"use strict";
var __modules = Object.create(null);
function __define(name, factory) { __modules[name] = { factory: factory, exports: null }; }
function __require(name) {
  var module = __modules[name];
  if (!module) throw new Error("Unknown engine module " + name);
  if (!module.exports) { module.exports = {}; module.factory(module.exports, __require); }
  return module.exports;
}
${defined.join("\n")}
__require("src/main");
})();
`;
  await writeFile(join(outDir, "game.js"), output, "utf8");
}

/** Builds src/core.ts as one dependency-free ES module for the headless replay runner. */
export async function bundleCore(root: string, outFile: string): Promise<void> {
  let core = await readFile(join(root, "src/core.ts"), "utf8").catch(() => {
    throw new Error("The engine has no src/core.ts; replays need the portable core.");
  });
  // Inline every project JSON import the core declares (scene, level and the generated art
  // manifest), so one dependency-free core.mjs runs headlessly for the replay gate.
  const imports = [...core.matchAll(/^import\s+(\w+)\s+from\s+["']([^"']+\.json)["'];?\s*$/gmu)];
  for (const match of imports) {
    const name = match[1]!;
    const specifier = match[2]!;
    const path = join(root, "src", specifier);
    const json = await readFile(path, "utf8").catch(() => {
      throw new Error(`The engine core imports ${specifier}, which does not exist.`);
    });
    core = core.replace(match[0]!, `const ${name} = ${json};`);
  }
  const transformed = await transformModule(root, { id: "src/core", path: join(root, "src/core.ts"), source: core }, "esm");
  await mkdir(dirname(outFile), { recursive: true });
  await writeFile(outFile, transformed.code, "utf8");
}
