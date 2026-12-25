import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, parse, resolve } from "node:path";
import { createRequire } from "node:module";

function findPackageRoot(entryPath, moduleName) {
  let current = dirname(entryPath);
  while (current !== parse(current).root) {
    const manifest = resolve(current, "package.json");
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).name === moduleName)
      return current;
    current = dirname(current);
  }
  return null;
}
function readRuntimePackage(roots, name, parent = null) {
  if (!/^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+$/u.test(name))
    throw new Error(`Invalid runtime package name: ${name}`);
  const candidates = [];
  if (parent) {
    try {
      const entry = createRequire(parent).resolve(name);
      const found = findPackageRoot(entry, name);
      if (found) candidates.push(found);
    } catch {
      /* A manifest-only or import-only package can still resolve through local directories. */
    }
    let current = dirname(parent);
    while (current !== parse(current).root) {
      candidates.push(resolve(current, "node_modules", name));
      current = dirname(current);
    }
  }
  for (const root of roots) candidates.push(resolve(root, "node_modules", name));
  for (const candidate of candidates) {
    const manifest = resolve(candidate, "package.json");
    if (!existsSync(manifest)) continue;
    const packageRoot = realpathSync(candidate);
    const packageJsonPath = resolve(packageRoot, "package.json");
    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"));
    if (packageJson.name !== name) throw new Error(`Runtime package name mismatch: ${name}`);
    return { packageRoot, packageJsonPath, packageJson };
  }
  return null;
}
export function collectRuntimeModuleClosure(names, roots) {
  return [
    ...new Set(
      collectRuntimeModuleClosureEntries(names, roots)
        .filter((entry) => entry.sourceModulePath)
        .map((entry) => entry.moduleName),
    ),
  ];
}
export function collectRuntimeModuleClosureEntries(names, roots) {
  const entries = [];
  const placements = new Map();
  const seeds = new Map(names.map((name) => [name, readRuntimePackage(roots, name)]));
  function visit(name, pkg, target, ancestors = [], optional = false) {
    if (!pkg) {
      if (!optional) throw new Error(`Missing required runtime dependency: ${name}`);
      entries.push({
        moduleName: name,
        sourceModulePath: null,
        packageJsonPath: null,
        targetRelativePath: target,
        optional: true,
      });
      return;
    }
    if (placements.has(target)) {
      if (placements.get(target) !== pkg.packageRoot)
        throw new Error(`Conflicting runtime dependency placement: ${target}`);
      return;
    }
    placements.set(target, pkg.packageRoot);
    const entry = {
      moduleName: name,
      sourceModulePath: pkg.packageRoot,
      packageJsonPath: pkg.packageJsonPath,
      targetRelativePath: target,
      version: pkg.packageJson.version,
      optional,
      dependencies: [],
    };
    entries.push(entry);
    const lineage = [...ancestors, { name, root: pkg.packageRoot, target }];
    const dependencies = new Map(
      Object.keys(pkg.packageJson.dependencies ?? {}).map((dependency) => [dependency, false]),
    );
    for (const dependency of Object.keys(pkg.packageJson.optionalDependencies ?? {}))
      dependencies.set(dependency, true);
    // An installed peer is part of the runtime closure (zod-to-json-schema loads zod/v3).
    // A peer that is not installed stays optional so packaging does not fail on an unused peer.
    for (const dependency of Object.keys(pkg.packageJson.peerDependencies ?? {})) {
      if (!dependencies.has(dependency)) dependencies.set(dependency, true);
    }
    for (const [dependency, isOptional] of [...dependencies].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const child = readRuntimePackage(roots, dependency, pkg.packageJsonPath);
      const ancestor =
        child &&
        [...lineage]
          .reverse()
          .find((item) => item.name === dependency && item.root === child.packageRoot);
      const seed = seeds.get(dependency);
      const childTarget =
        ancestor?.target ??
        (child && seed?.packageRoot === child.packageRoot
          ? `node_modules/${dependency}`
          : `${target}/node_modules/${dependency}`);
      entry.dependencies.push({
        moduleName: dependency,
        targetRelativePath: childTarget,
        sourceModulePath: child?.packageRoot ?? null,
        optional: isOptional,
      });
      if (!ancestor) visit(dependency, child, childTarget, lineage, isOptional);
    }
  }
  for (const [name, pkg] of seeds) visit(name, pkg, `node_modules/${name}`);
  return entries;
}
