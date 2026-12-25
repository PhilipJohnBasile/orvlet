import { chmod, cp, lstat, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import {
  collectSeaTuiAssets,
  seaTuiAssetPrefix,
} from "../../apps/orvlet-cli/packages/cli/scripts/sea-tui-assets.mjs";
import { supportedTargets } from "../../apps/orvlet-cli/packages/cli/scripts/sea-targets.mjs";
import { assertNativeFormat, buildTuiAddon } from "./build-tui-addon.mjs";
const root = resolve(import.meta.dirname, "../..");
const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));

export function serverRuntimePackageNames(manifest) {
  // Keep the server manifest authoritative when an external adapter is replaced.
  // The workspace code is bundled. Only the platform-specific PTY binaries are copied below.
  return Object.entries(manifest.dependencies)
    .filter(([name, version]) => !version.startsWith("workspace:") && !name.startsWith("@lydell/node-pty-"))
    .map(([name]) => name);
}

export async function stageTuiRuntime(packageRoot, { compileTuiAddon = false } = {}) {
  const stagingDirectory = resolve(packageRoot, "../tui-staging");
  const copied = new Map();
  try {
    for (const target of supportedTargets) {
      const { assets, manifest } = await collectSeaTuiAssets({
        root: resolve(root, "apps/orvlet-cli"),
        stagingDirectory,
        target,
        ...(compileTuiAddon ? { buildPointer: buildTuiAddon } : {}),
      });
      const pointers = manifest.files.filter(({ path }) =>
        path.includes(`/unsafe-pointer/prebuilds/${target}/`) && path.endsWith(".node"));
      if (pointers.length !== 1) throw new Error(`Expected one native pointer module for ${target}.`);
      const nativePath = pointers[0].path;
      assertNativeFormat(await readFile(assets[seaTuiAssetPrefix + nativePath]), target, nativePath);
      for (const file of manifest.files) {
        const previous = copied.get(file.path);
        if (previous) {
          if (previous !== file.sha256)
            throw new Error(`Conflicting TUI asset: ${file.path} (${target})`);
          continue;
        }
        const destination = resolve(packageRoot, "agent", file.path);
        await mkdir(dirname(destination), { recursive: true });
        await cp(assets[`${seaTuiAssetPrefix}${file.path}`], destination);
        await chmod(destination, file.mode);
        copied.set(file.path, file.sha256);
      }
    }
  } finally {
    await rm(stagingDirectory, { recursive: true, force: true });
  }
}
export function shouldCopyPackagePath(packageName, packageDirectory, source) {
  const rel = relative(packageDirectory, source);
  if (!rel) {
    return true;
  }
  const parts = rel.split(sep);
  // node-pty loads a local build before a platform prebuild, even after the archive changes machines.
  if (packageName === "node-pty" && ["build", "bin", "prebuilds"].includes(parts[0])) return false;
  if (packageName === "ssh2" && parts.includes("build")) return false;
  return !parts.includes("node_modules") && !parts.includes(".git");
}

async function resolvePackageJsonPath(requireFrom, packageName) {
  try {
    return requireFrom.resolve(`${packageName}/package.json`);
  } catch (error) {
    if (error?.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") {
      throw error;
    }
    let current = dirname(requireFrom.resolve(packageName));
    for (;;) {
      const candidate = resolve(current, "package.json");
      if (await pathExists(candidate)) {
        try {
          const packageJson = await readJson(candidate);
          if (packageJson.name === packageName) {
            return candidate;
          }
        } catch {
          // Keep walking; malformed nested metadata should not pick the package root.
        }
      }
      const parent = dirname(current);
      if (parent === current) {
        throw error;
      }
      current = parent;
    }
  }
}

async function copyRuntimePackageTree({ packageName, packageRoot, requireFrom, seen }) {
  if (seen.has(packageName)) {
    return;
  }
  seen.add(packageName);

  let packageJsonPath;
  try {
    packageJsonPath = await resolvePackageJsonPath(requireFrom, packageName);
  } catch (error) {
    throw new Error(`Unable to resolve runtime package ${packageName}`, {
      cause: error,
    });
  }

  const packageDirectory = dirname(packageJsonPath);
  const destination = resolve(packageRoot, "node_modules", ...packageName.split("/"));
  await mkdir(dirname(destination), {
    recursive: true,
  });
  await cp(packageDirectory, destination, {
    dereference: true,
    force: true,
    recursive: true,
    filter: (source) => shouldCopyPackagePath(packageName, packageDirectory, source),
  });

  const packageJson = await readJson(packageJsonPath);
  const requireFromPackage = createRequire(packageJsonPath);
  const dependencies = Object.assign(
    {},
    packageJson.dependencies,
    packageJson.optionalDependencies,
  );
  for (const dependencyName of Object.keys(dependencies)) {
    // ssh2 has portable defaults. Never carry a developer's CPU probe or its compiler intermediates.
    if (packageName === "ssh2" && dependencyName === "cpu-features" && packageJson.optionalDependencies?.[dependencyName]) continue;
    try {
      await copyRuntimePackageTree({
        packageName: dependencyName,
        packageRoot,
        requireFrom: requireFromPackage,
        seen,
      });
    } catch (error) {
      if (!Object.hasOwn(packageJson.optionalDependencies ?? {}, dependencyName)) {
        throw error;
      }
      console.warn(`[orvlet] optional package ${dependencyName} is unavailable; skipping`);
    }
  }
}

export async function copyRuntimeNodeModules(packageRoot) {
  const serverManifest = resolve(root, "packages", "server", "package.json");
  const requireFromServer = createRequire(serverManifest);
  const seen = new Set();
  for (const packageName of serverRuntimePackageNames(await readJson(serverManifest))) {
    await copyRuntimePackageTree({
      packageName,
      packageRoot,
      requireFrom: requireFromServer,
      seen,
    });
  }
  // The extracted CLI must resolve its browser dependency outside the development workspace.
  await copyRuntimePackageTree({
    packageName: "playwright-core",
    packageRoot: resolve(packageRoot, "agent"),
    requireFrom: createRequire(resolve(root, "apps/orvlet-cli/packages/cli/package.json")),
    seen: new Set(),
  });
}

export async function patchNodePtyPrebuilds(packageRoot) {
  const requireFromServer = createRequire(resolve(root, "packages", "server", "package.json"));
  const nodePtyPrebuildRoot = resolve(packageRoot, "node_modules", "node-pty", "prebuilds");

  for (const target of supportedTargets) {
    const manifest = await resolvePackageJsonPath(requireFromServer, "@lydell/node-pty-" + target);
    await copyTargetPty(target, dirname(manifest), nodePtyPrebuildRoot);
  }
}

export async function copyTargetPty(target, packageDirectory, destination) {
  if (!supportedTargets.includes(target)) throw new Error("Unsupported PTY target " + target);
  const directory = resolve(destination, target);
  await mkdir(directory, { recursive: true });
  for (const name of target === "darwin-arm64" ? ["pty.node", "spawn-helper"] : ["pty.node"]) {
    const source = resolve(packageDirectory, "prebuilds", target, name);
    const info = await lstat(source).catch(() => null);
    if (!info?.isFile() || !info.size) throw new Error(`Missing terminal asset ${name} for ${target}.`);
    const bytes = await readFile(source);
    assertNativeFormat(bytes, target, name);
    await writeFile(resolve(directory, name), bytes);
    if (name === "spawn-helper") await chmod(resolve(directory, name), 0o755);
  }
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
