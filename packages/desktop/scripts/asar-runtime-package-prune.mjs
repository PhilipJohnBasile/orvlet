// Removes node_modules packages from the staged app.asar that no runtime code can load
// (specs/first-release-cleanup-row1618.md, "Packaged node_modules").
//
// The renderer is a Vite bundle (out/renderer) and Main, the Local Host, the scheduler and the
// preloads are tsup bundles that load only their externals from node_modules. Electron Builder
// still copies the production dependency graph of every workspace package the desktop depends
// on (the UI's charting, diagram, PDF and Office preview libraries among them) into app.asar.
// A top-level package is kept when it is in the dependency closure of:
//   - the desktop package's own non-workspace dependencies (always kept),
//   - the declared runtime modules (REQUIRED_ASAR_RUNTIME_MODULES and bundle.mjs checks),
//   - packages named by module syntax in staged Node scripts or by explicit node_modules paths.
// Everything else is removed from the staging directory before the archive is repacked.
// ORVLET_KEEP_UNREFERENCED_ASAR_PACKAGES=1 skips the removal (diagnosis only).
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";

const SCRIPT_EXTENSIONS = /\.(?:c|m)?js$/u;
const NON_RUNTIME_DIRECTORIES = new Set(["test", "tests", "__tests__", "docs"]);
const NON_RUNTIME_FILE = /\.(?:ts|mts|cts|map)$/u;
const PACKAGE_METADATA = /^(?:LICENSE|LICENCE|NOTICE|COPYING|COPYRIGHT)|^package\.json$/iu;
// Real module-loading syntax in runtime bundles (specs/first-release-cleanup-row1618.md):
// require("pkg"), __require("pkg"), require.resolve("pkg"), import("pkg"), from "pkg", import "pkg".
// Ordinary quoted words like "mermaid", "katex", "motion" or "ai" are NOT module loads.
const MODULE_CALL_SPECIFIER =
  /\b(?:__require|require(?:\.resolve)?|import)\s*\(\s*["'`]((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)(?:\/[^"'`]*)?["'`]\s*\)/giu;
const MODULE_CLAUSE_SPECIFIER =
  /\b(?:from|import)\s+["']((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)(?:\/[^"']*)?["']/giu;
const NODE_MODULES_PATH = /node_modules\/((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)/giu;
// A template literal inside require()/require.resolve()/import() that builds a module name, e.g.
// import(`@scope/native-${platform}`): every installed package starting with the literal prefix
// (which ends in "-" or "/") counts.
const TEMPLATE_PREFIX =
  /\b(?:__require|require(?:\.resolve)?|import)\s*\(\s*`(@?[a-z0-9][\w.-]*(?:\/[\w.-]*)?[-/])\$\{/giu;

/** Top-level packages of a node_modules directory: [{ name, dir }], scoped packages included. */
export function listTopLevelPackages(nodeModulesDir) {
  if (!existsSync(nodeModulesDir)) return [];
  const packages = [];
  for (const entry of readdirSync(nodeModulesDir)) {
    if (entry.startsWith(".")) continue;
    const dir = join(nodeModulesDir, entry);
    if (entry.startsWith("@")) {
      if (!lstatSync(dir).isDirectory()) continue;
      for (const scoped of readdirSync(dir)) {
        if (!scoped.startsWith(".")) packages.push({ name: `${entry}/${scoped}`, dir: join(dir, scoped) });
      }
    } else packages.push({ name: entry, dir });
  }
  return packages;
}

function* scriptFiles(directory) {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* scriptFiles(path);
    else if (entry.isFile() && SCRIPT_EXTENSIONS.test(entry.name)) yield path;
  }
}

/**
 * Installed package names the staged scripts can load, with one example file each. Main, Host,
 * scheduler, worker and preload scripts (out/** outside out/renderer) count every quoted module
 * name; renderer scripts run without require() and resolve only relative URLs, so they count
 * only explicit "node_modules/<name>" paths.
 */
export function collectRuntimeReferencedPackages(stagingDir, installedNames) {
  const referenced = new Map();
  const note = (name, file) => {
    if (installedNames.has(name) && !referenced.has(name)) referenced.set(name, relative(stagingDir, file));
  };
  const rendererDir = join(stagingDir, "out", "renderer") + sep;
  for (const file of scriptFiles(join(stagingDir, "out"))) {
    const text = readFileSync(file, "utf8");
    if (!file.startsWith(rendererDir)) {
      for (const match of text.matchAll(MODULE_CALL_SPECIFIER)) note(match[1], file);
      for (const match of text.matchAll(MODULE_CLAUSE_SPECIFIER)) note(match[1], file);
      for (const match of text.matchAll(TEMPLATE_PREFIX)) {
        for (const name of installedNames) if (name.startsWith(match[1])) note(name, file);
      }
    }
    for (const match of text.matchAll(NODE_MODULES_PATH)) note(match[1], file);
  }
  return referenced;
}

function readManifest(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    return null;
  }
}

/** Node's lookup from a package directory: <dir>/node_modules/<name> for it and every ancestor up to the staging root. */
function resolvePackageDir(stagingDir, fromDir, name) {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    if (basename(dir) !== "node_modules") {
      const candidate = join(dir, "node_modules", name);
      if (existsSync(join(candidate, "package.json"))) return candidate;
    }
    if (dir === stagingDir || dirname(dir) === dir || !dir.startsWith(stagingDir)) return null;
  }
}

/** Package directories in the dependency closure of the seed names (dependencies, optional, peer). */
export function runtimePackageClosure(stagingDir, seedNames) {
  const root = join(stagingDir, "node_modules");
  const kept = new Set();
  const queue = [];
  for (const name of seedNames) {
    const dir = join(root, name);
    if (existsSync(join(dir, "package.json"))) queue.push(dir);
  }
  while (queue.length > 0) {
    const dir = queue.shift();
    if (kept.has(dir)) continue;
    kept.add(dir);
    const manifest = readManifest(dir);
    const names = new Set([
      ...Object.keys(manifest?.dependencies ?? {}),
      ...Object.keys(manifest?.optionalDependencies ?? {}),
      ...Object.keys(manifest?.peerDependencies ?? {}),
    ]);
    for (const name of names) {
      const resolved = resolvePackageDir(stagingDir, dir, name);
      if (resolved && !kept.has(resolved)) queue.push(resolved);
    }
  }
  return kept;
}

function directorySize(path) {
  const info = lstatSync(path);
  if (!info.isDirectory()) return info.isFile() ? info.size : 0;
  let total = 0;
  for (const entry of readdirSync(path)) total += directorySize(join(path, entry));
  return total;
}

/** Which top-level packages stay and which go; nothing is changed on disk. */
export function planRuntimePackagePrune(stagingDir, { alwaysKeep = [] } = {}) {
  const root = join(stagingDir, "node_modules");
  const installed = listTopLevelPackages(root);
  const installedNames = new Set(installed.map((entry) => entry.name));
  const referenced = collectRuntimeReferencedPackages(stagingDir, installedNames);
  const seeds = new Set([...alwaysKeep.filter((name) => installedNames.has(name)), ...referenced.keys()]);
  const closure = runtimePackageClosure(stagingDir, seeds);
  const keptTopLevel = new Set();
  for (const dir of closure) {
    const parts = relative(root, dir).split(sep);
    keptTopLevel.add(parts[0].startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0]);
  }
  const keep = installed.filter((entry) => keptTopLevel.has(entry.name)).map((entry) => entry.name).sort();
  const remove = installed
    .filter((entry) => !keptTopLevel.has(entry.name))
    .map((entry) => ({ name: entry.name, bytes: directorySize(entry.dir) }))
    .sort((a, b) => b.bytes - a.bytes);
  return { keep, remove, referenced: Object.fromEntries(referenced), seeds: [...seeds].sort() };
}

/** Applies planRuntimePackagePrune to the staging directory; returns the plan with removedBytes. */
export function pruneUnreferencedRuntimePackages(stagingDir, { alwaysKeep = [], env = process.env } = {}) {
  if (env.ORVLET_KEEP_UNREFERENCED_ASAR_PACKAGES === "1") {
    return { skipped: true, keep: [], remove: [], removedBytes: 0 };
  }
  const plan = planRuntimePackagePrune(stagingDir, { alwaysKeep });
  const root = join(stagingDir, "node_modules");
  for (const { name } of plan.remove) rmSync(join(root, name), { recursive: true, force: true });
  // Drop scope directories the removal emptied.
  for (const entry of existsSync(root) ? readdirSync(root) : []) {
    const dir = join(root, entry);
    if (entry.startsWith("@") && statSync(dir).isDirectory() && readdirSync(dir).length === 0) rmSync(dir, { recursive: true });
  }
  return { ...plan, removedBytes: plan.remove.reduce((sum, entry) => sum + entry.bytes, 0) };
}

/** Remove non-runtime files after Electron Builder and materialization have both copied files. */
export function pruneRuntimePackageFiles(stagingDir) {
  let removedFiles = 0;
  let removedBytes = 0;

  function visitPackage({ name, dir }) {
    if (!lstatSync(dir).isDirectory()) return;
    visit(dir, "", false);

    function visit(directory, relativeDir, excluded) {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (entry.name === "node_modules") {
            for (const nested of listTopLevelPackages(path)) visitPackage(nested);
            continue;
          }
          const excludeDirectory = excluded || NON_RUNTIME_DIRECTORIES.has(entry.name) ||
            (name === "playwright-core" && relativePath === "lib/vite");
          visit(path, relativePath, excludeDirectory);
          if (excludeDirectory && readdirSync(path).length === 0) rmSync(path, { recursive: true });
          continue;
        }
        if (PACKAGE_METADATA.test(entry.name)) continue;
        if (excluded || NON_RUNTIME_FILE.test(entry.name) ||
          (name === "pngjs" && relativePath === "browser.js")) {
          if (entry.isFile()) removedBytes += lstatSync(path).size;
          rmSync(path);
          removedFiles += 1;
        }
      }
    }
  }

  for (const directory of listTopLevelPackages(join(stagingDir, "node_modules"))) visitPackage(directory);
  return { removedFiles, removedBytes };
}

/** The desktop package's own non-workspace runtime dependencies (always kept in app.asar). */
export function desktopDirectRuntimeDependencies(desktopManifest) {
  return Object.entries(desktopManifest?.dependencies ?? {})
    .filter(([, range]) => !String(range).startsWith("workspace:"))
    .map(([name]) => name);
}
