import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, join, posix, relative, resolve, sep } from "node:path";
import { existsSync } from "node:fs";
import { targetParts } from "./sea-targets.mjs";
import {
  hasRootCompatibilityEntry,
  resolveRuntimePackageDirectory,
  placeRuntimePackage,
} from "./sea-runtime-package-resolution.mjs";
import { stageSeaPackageAssets } from "./sea-workspace-package-assets.mjs";

export const seaTuiAssetPrefix = "orvlet-tui-runtime/";
export const seaTuiManifestAssetKey = `${seaTuiAssetPrefix}manifest.json`;

const workspacePackageParentDirectoryNames = ["packages", "tools"];

const opentuiCorePackageName = "@mbears/opentui-core";
const opentuiReactPackageName = "@mbears/opentui-react";

export const opentuiNativePackageForTarget = (target) => {
  const { arch, releasePlatform } = targetParts(target);
  return `@mbears/opentui-core-${releasePlatform}-${arch}`;
};

export const collectSeaTuiAssets = async ({ root, stagingDirectory, target, buildPointer }) => {
  const workspacePackageDirectories = await discoverWorkspacePackageDirectories(root);
  const packageEntries = await runtimePackageNames({
    root,
    target,
    workspacePackageDirectories,
  });
  const files = [];
  const assets = {};

  await rm(stagingDirectory, {
    force: true,
    recursive: true,
  });

  for (const { packageDirectory, packageName, assetPackagePath } of packageEntries) {
    const packageFiles = await collectPackageFiles({
      assetPackagePath,
      packageDirectory,
      packageName,
      stagingDirectory,
      buildPointer,
      target,
      workspacePackageDirectories,
    });

    const staged = await stageSeaPackageAssets({
      packageFiles,
      workspacePackage: workspacePackageDirectories.has(packageName),
      stagingDirectory,
      assetPrefix: seaTuiAssetPrefix,
    });
    Object.assign(assets, staged.assets);
    files.push(...staged.files);
  }

  files.sort((left, right) => left.path.localeCompare(right.path));
  const manifestHash = createHash("sha256")
    .update(JSON.stringify(files.map(({ path, sha256 }) => [path, sha256])))
    .digest("hex");
  const manifest = {
    files,
    hash: manifestHash,
    target,
    version: 1,
  };
  const manifestPath = resolve(stagingDirectory, "manifest.json");
  await mkdir(stagingDirectory, {
    recursive: true,
  });
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  assets[seaTuiManifestAssetKey] = manifestPath;

  return {
    assets,
    manifest,
  };
};

const discoverWorkspacePackageDirectories = async (root) => {
  const directories = new Map();

  for (const parentDirectory of workspacePackageParentDirectories(root)) {
    let entries;
    try {
      entries = await readdir(parentDirectory, {
        withFileTypes: true,
      });
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const directory = resolve(parentDirectory, entry.name);
      const packageJsonPath = resolve(directory, "package.json");
      if (!existsSync(packageJsonPath)) continue;

      const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8"));
      const packageName = packageJson.name;
      if (typeof packageName !== "string" || packageName.length === 0) continue;
      if (directories.has(packageName)) {
        throw new Error(`Duplicate workspace package ${packageName}.`);
      }
      directories.set(packageName, directory);
    }
  }

  return directories;
};

const workspacePackageParentDirectories = (root) => {
  const repositoryRoot = resolve(root, "../..");

  return [
    ...workspacePackageParentDirectoryNames.map((directoryName) => resolve(root, directoryName)),
    // TUI runtime Closed package will be passed @orvlet/contracts Depending on the warehouse @orvlet/shared;
    // Only scanning apps/orvlet-cli The child workspace This will be legal workspace Misconduct is a lack.
    resolve(repositoryRoot, "packages"),
  ];
};

const runtimePackageNames = async ({ root, target, workspacePackageDirectories }) => {
  const tuiDirectory = workspacePackageDirectories.get("@orvlet/tui");
  if (!tuiDirectory) {
    throw new Error("Missing @orvlet/tui workspace package.");
  }
  const queue = [
    { fromDirectory: tuiDirectory, packageName: "@orvlet/tui" },
    { fromDirectory: tuiDirectory, packageName: opentuiCorePackageName },
    { fromDirectory: tuiDirectory, packageName: opentuiReactPackageName },
    { fromDirectory: tuiDirectory, packageName: "react" },
    { fromDirectory: tuiDirectory, packageName: "react-devtools-core" },
    { fromDirectory: tuiDirectory, packageName: "ws" },
  ];
  const placements = new Map();
  const ordered = [];

  while (queue.length > 0) {
    const entry = queue.shift();
    const packageName = entry?.packageName;
    if (!packageName) continue;

    const packageDirectory = await realpath(
      await resolveRuntimePackageDirectory({
        fromDirectory: entry.fromDirectory,
        packageName,
        root,
        workspacePackageDirectories,
      }),
    );
    const assetPackagePath = placeRuntimePackage({
      packageName,
      packageDirectory,
      placements,
      fromAssetPath: entry.fromAssetPath ?? "node_modules/@orvlet/tui",
    });
    if (!assetPackagePath) continue;
    ordered.push({
      assetPackagePath,
      packageDirectory,
      packageName,
    });

    const packageJson = JSON.parse(
      await readFile(resolve(packageDirectory, "package.json"), "utf8"),
    );
    // SEA Cache directory cannot be analyzed pnpm workspace The link; the old @orvlet The list is missing i18n
    // The construction was successful, but TUI Starting is a mistake, so you have to manifest Dependency to the collection.
    for (const [dependencyName, dependencyRange] of Object.entries(
      packageJson.dependencies ?? {},
    )) {
      if (
        shouldQueueRuntimeDependency({
          dependencyName,
          dependencyRange,
          workspacePackageDirectories,
        })
      ) {
        queue.push({
          fromAssetPath: assetPackagePath,
          fromDirectory: packageDirectory,
          packageName: dependencyName,
        });
      }
    }
    if (packageName === opentuiCorePackageName) {
      queue.push({
        fromAssetPath: assetPackagePath,
        fromDirectory: packageDirectory,
        packageName: opentuiNativePackageForTarget(target),
      });
      for (const optionalName of ["koffi", "unsafe-pointer"]) {
        if (packageJson.optionalDependencies?.[optionalName]) {
          queue.push({
            fromAssetPath: assetPackagePath,
            fromDirectory: packageDirectory,
            packageName: optionalName,
          });
        }
      }
    }
  }

  return ordered;
};

const shouldQueueRuntimeDependency = ({
  dependencyName,
  dependencyRange,
  workspacePackageDirectories,
}) => {
  if (dependencyName.startsWith("@types/")) return false;

  if (typeof dependencyRange === "string" && dependencyRange.startsWith("workspace:")) {
    if (!workspacePackageDirectories.has(dependencyName)) {
      throw new Error(`Missing workspace runtime package ${dependencyName}.`);
    }
  }

  return true;
};

const collectPackageFiles = async ({
  assetPackagePath,
  packageDirectory,
  packageName,
  stagingDirectory,
  buildPointer,
  target,
  workspacePackageDirectories,
}) => {
  const files = [];
  const packageRoot = workspacePackageDirectories.get(packageName) ?? packageDirectory;
  const nativePaths = packageName === "unsafe-pointer"
    ? unsafePointerNativePathsForTarget(target)
    : undefined;
  let includesNativePrebuild = false;

  for await (const sourcePath of walkFiles(packageRoot)) {
    const relativePath = relative(packageRoot, sourcePath);
    if (
      !shouldIncludePackageFile({
        packageName,
        relativePath,
        target,
        nativePaths,
        workspacePackageDirectories,
      })
    ) {
      continue;
    }

    if (nativePaths?.has(relativePath)) {
      if (buildPointer) continue;
      includesNativePrebuild = true;
    }
    files.push({
      assetPath: posix.join(assetPackagePath, toPosixPath(relativePath)),
      sourcePath,
    });
  }

  if (nativePaths && buildPointer) {
    const sourcePath = await buildPointer({ packageRoot, stagingDirectory, target });
    const relativePath = join("prebuilds", target, basename(sourcePath));
    if (!nativePaths.has(relativePath)) throw new Error(`Unexpected unsafe-pointer output for ${target}`);
    files.push({ sourcePath, assetPath: posix.join(assetPackagePath, toPosixPath(relativePath)) });
  } else if (nativePaths && !includesNativePrebuild) {
    throw new Error(`Missing unsafe-pointer prebuild for ${target} at ${packageRoot}.`);
  }
  return files;
};

async function* walkFiles(directory) {
  const entries = await readdir(directory, {
    withFileTypes: true,
  });

  for (const entry of entries) {
    if (entry.name === "node_modules") continue;
    const fullPath = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(fullPath);
      continue;
    }
    if (entry.isFile()) {
      yield fullPath;
    }
  }
}

const toPosixPath = (value) => value.split(sep).join("/");

const shouldIncludePackageFile = ({
  packageName,
  relativePath,
  target,
  nativePaths,
  workspacePackageDirectories,
}) => {
  // Source maps and TypeScript incremental build info (dist/.tsbuildinfo) are build-only files.
  if (relativePath.endsWith(".map") || relativePath.endsWith(".tsbuildinfo")) return false;

  if (nativePaths) {
    return ["index.d.ts", "index.js", "index.mjs", "package.json"].includes(relativePath)
      || nativePaths.has(relativePath);
  }

  if (workspacePackageDirectories.has(packageName)) {
    if (hasRootCompatibilityEntry(packageName)) {
      return ["index.d.ts", "index.js", "package.json"].includes(relativePath);
    }
    // Workspace runtime packages resolve in dev via pnpm links, so SEA must copy
    // their built package surface explicitly instead of relying on node_modules.
    return relativePath === "package.json" || relativePath.startsWith(`dist${sep}`);
  }

  if (packageName === "koffi") {
    return (
      ["index.d.ts", "index.js", "indirect.js", "LICENSE.txt", "package.json"].includes(
        relativePath,
      ) || relativePath === join("build", "koffi", koffiTripletForTarget(target), "koffi.node")
    );
  }

  return true;
};

const koffiTripletForTarget = (target) => {
  const { arch, releasePlatform } = targetParts(target);
  return `${releasePlatform}_${arch}`;
};

const unsafePointerNativePathsForTarget = (target) => {
  const { arch, releasePlatform } = targetParts(target);
  const platform = releasePlatform;
  const directory = join("prebuilds", `${platform}-${arch}`);
  const filenames = platform === "linux"
    ? ["unsafe-pointer.glibc.node", "unsafe_pointer.glibc.node"]
    : ["unsafe-pointer.node", "unsafe_pointer.node"];
  return new Set(filenames.map((fileName) => join(directory, fileName)));
};
