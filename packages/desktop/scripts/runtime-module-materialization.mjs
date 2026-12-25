import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
function contained(root, path) {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../"));
}
export function assertContainedRuntimeLinks(directory) {
  const root = realpathSync(directory);
  function walk(path) {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) {
      const canonical = realpathSync(path);
      if (!contained(root, canonical))
        throw new Error(`Runtime output link escapes staging: ${path}`);
      return;
    }
    if (info.isDirectory()) for (const name of readdirSync(path)) walk(resolve(path, name));
  }
  walk(root);
}
export function materializeRuntimeModuleClosure(stagingDirectory, entries) {
  const root = realpathSync(stagingDirectory);
  const optionalMissing = [];
  for (const entry of entries) {
    if (!entry.sourceModulePath) {
      if (!entry.optional)
        throw new Error(`Missing required runtime dependency: ${entry.moduleName}`);
      optionalMissing.push(entry.moduleName);
      continue;
    }
    const target = resolve(root, entry.targetRelativePath);
    if (!contained(root, target) || target === root)
      throw new Error("Invalid runtime package output placement");
    const source = realpathSync(entry.sourceModulePath);
    // Remove the exact packaged placement without following a dangling root link.
    const parts = relative(root, dirname(target)).split(/[\\/]/u).filter(Boolean);
    let parent = root;
    for (const part of parts) {
      parent = resolve(parent, part);
      try {
        if (lstatSync(parent).isSymbolicLink())
          throw new Error(`Runtime placement parent is a link: ${parent}`);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      mkdirSync(parent, { recursive: true });
    }
    rmSync(target, { recursive: true, force: true });
    function copy(from, to, ancestry = new Set()) {
      const canonical = realpathSync(from);
      if (!contained(source, canonical))
        throw new Error(`Runtime package content link escapes declared input: ${from}`);
      const info = statSync(canonical);
      if (info.isDirectory()) {
        if (ancestry.has(canonical)) throw new Error("Runtime package content link cycle");
        mkdirSync(to, { recursive: true });
        const next = new Set(ancestry);
        next.add(canonical);
        for (const name of readdirSync(canonical)) {
          if (canonical === source && name === "node_modules") continue;
          copy(resolve(canonical, name), resolve(to, name), next);
        }
        chmodSync(to, info.mode & 0o777);
      } else if (info.isFile()) {
        copyFileSync(canonical, to);
        chmodSync(to, info.mode & 0o777);
      } else throw new Error(`Unsupported runtime package content: ${from}`);
    }
    copy(source, target);
  }
  for (const entry of entries.filter((item) => item.sourceModulePath)) {
    const target = resolve(root, entry.targetRelativePath);
    const manifest = JSON.parse(readFileSync(resolve(target, "package.json"), "utf8"));
    if (manifest.name !== entry.moduleName || manifest.version !== entry.version)
      throw new Error(`Runtime package manifest mismatch: ${entry.moduleName}`);
    for (const dependency of entry.dependencies ?? []) {
      if (!dependency.sourceModulePath && dependency.optional) continue;
      const dependencyManifest = resolve(root, dependency.targetRelativePath, "package.json");
      if (!existsSync(dependencyManifest))
        throw new Error(`Missing materialized runtime dependency: ${dependency.moduleName}`);
    }
  }
  assertContainedRuntimeLinks(root);
  return {
    materialized: entries.filter((entry) => entry.sourceModulePath).length,
    optionalMissing,
  };
}
