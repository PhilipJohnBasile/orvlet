#!/usr/bin/env node
/* eslint-disable max-lines */

import {
  chmodSync,
  copyFileSync,
  cpSync,
  createWriteStream,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { resolveRemoteNativeSearchPrebuiltPlan } from "./remote-native-search-tools-config.mjs";
import { prepareNativeSearchTools } from "./prepare-native-search-tools.mjs";
import { noticesFileName, stageNodeNotices, stageThirdPartyNotices } from "./third-party-notices.mjs";
import {
  computeDeterministicSourceSha256 as computeComponentSourceSha256,
  packSourceAsDeterministicTarGzip as packComponentSourceAsArchive,
} from "./deterministic-tar-archive.mjs";
import { runCommand } from "./spawn-command.mjs";
import { resolveReleaseIdentity } from "./release-version.mjs";

export { computeComponentSourceSha256, packComponentSourceAsArchive };

const require = createRequire(import.meta.url);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(scriptDir, "..");
const desktopDir = join(rootDir, "packages/desktop");
// Local remote asset release: uploaded to SSH/WSL/Docker hosts and shipped in packaged builds.
// Nothing reads it over the network; see "Remote workspace agent delivery" in specs/vendor-service-removal.md.
const remoteAssetsDir = join(desktopDir, "remote-assets");
const version = resolveReleaseIdentity(require(join(rootDir, "package.json"))).appVersion;
const ORVLET_AGENT_RUNTIME = {
  orvlet: {
    version: readOrvletAgentRuntimeVersion(),
  },
};
const releaseDir = join(remoteAssetsDir, "releases", version);
const nodeVersion = "v26.12.0";
const nodeArchiveSha256 = {
  "darwin-arm64": "a2e255e35347f727f29aa158c552a60140b17b6ba68719d5d6fc46c7d058aa75",
  "linux-arm64": "fd6cc729fa4448c2ac27c3fca5606019ced63c65a15c152c8df03e0cbce7f4c5",
  "linux-x64": "fd47865ecd6391ebb431fc815e01b9135bf83ded5cf373247e9331e196b7aded",
};
const componentSchemaVersion = 1;
const remotePlatforms = ["linux-arm64", "linux-x64", "darwin-arm64"];
const pnpmCommand = "pnpm";
const isBootstrapWithRemote = process.env.ORVLET_BOOTSTRAP_WITH_REMOTE === "1";
// Packaging (prepare:runtime-assets) sets this: the installed app downloads the pinned Node.js runtime
// for a remote platform on demand (specs/ssh-remote-workspaces.md, "Node.js runtime on demand"), so
// the release it ships has no node/ folder. A plain `pnpm prepare:remote-assets` still stages the
// runtimes for development checkouts and the opt-in SSH/Docker tests.
export const SKIP_NODE_RUNTIMES_ENV = "ORVLET_REMOTE_ASSETS_SKIP_NODE_RUNTIMES";
const skipNodeRuntimes = process.env[SKIP_NODE_RUNTIMES_ENV] === "1";
/** The pins this script stages with; tests check they equal REMOTE_NODE_RUNTIME_MANIFEST. */
export const REMOTE_NODE_STAGING_PINS = { version: nodeVersion, archiveSha256: nodeArchiveSha256 };

/**
 * Node.js distribution used by this explicit build step to stage the runtime uploaded to remote
 * hosts. Defaults to the public nodejs.org dist; `ORVLET_NODE_DIST_MIRROR` selects another mirror.
 * Remote hosts and the desktop app never download it at connection time.
 */
export const DEFAULT_NODE_DIST_BASE = "https://nodejs.org/dist";

export function nodeDistBase(env = process.env) {
  const mirror = env.ORVLET_NODE_DIST_MIRROR?.trim();
  return (mirror || DEFAULT_NODE_DIST_BASE).replace(/\/+$/u, "");
}
const BROWSER_USE_PLUGIN_PACKAGE_NAME = "@orvlet/browser-use-plugin";
// The node_repl host is packaged separately as @orvlet/node-repl-host, after which browser-use
// No longer produces dist/mcp/server.js. This is **the third part** of the parallel lists.
// (The other two: production packaging in packages/desktop/scripts/prepare-agent-node-bundle.mjs,
// The dev build of scripts/build-desktop-agent-cli.mjs was changed for dev only, and then there
// build:macos:arm64 and build:remote:assets both hook into the "missing runtime" twice.
// The source of truth is bootstrap/official-plugin-definitions.ts.
const browserUseRequiredRuntimePaths = [
  "scripts/browser-client.mjs",
  "docs/api.json",
  "docs/documents.json",
  "docs/overview.md",
  // The remote prebuild must use the same manifest integrity contract as the table seed.
  "docs/recording.md",
  "docs/workflow.md",
  "skills/control-browser/SKILL.md",
  "skills/web-gui-tester/SKILL.md",
];
const remoteOfficialPluginPackages = [
  // Bundles the plugin source code, but if it fails this list, bootstrap:with-remote throws on the first manifest during staging
  // missing here and in the table seed of packages/desktop/scripts/prepare-agent-node-bundle.mjs
  // This list must remain consistent with the long-term contract in packages/server/src/remote/orvletAgentOfficialPluginAssets.ts.
  {
    // The remote shared-host must have the node_repl runtime deployed; otherwise only skill remains and no mcp__node_repl__js ——
    // The runtime is now provided by @orvlet/node-repl-host (see below); browser-use brings only its own
    // client script and skill/docs.
    packageName: "@orvlet/browser-use-plugin",
    relativePath: "apps/orvlet-cli/packages/browser-use-plugin",
    requiresRuntime: true,
    requiredRuntimePaths: browserUseRequiredRuntimePaths,
    runtimeBuildScript: "scripts/build.mjs",
    stagedPath: "packages/browser-use-plugin",
  },
  {
    // node_repl host: the Browser Use MCP runtime. Without it the remote shared-host has no
    // mcp__node_repl__js and Browser Use cannot connect.
    packageName: "@orvlet/node-repl-host",
    relativePath: "apps/orvlet-cli/packages/node-repl-host",
    requiresRuntime: true,
    requiredRuntimePaths: ["dist/mcp/server.js"],
    runtimeBuildScript: "scripts/build.mjs",
    stagedPath: "packages/node-repl-host",
  },
  {
    // Content-only plugin (the /workflow command and the dynamic-workflows skill); nothing to build.
    packageName: "orvlet-guide",
    relativePath: "apps/orvlet-cli/packages/orvlet-guide-plugin",
    requiresRuntime: false,
    stagedPath: "packages/orvlet-guide-plugin",
  },
];
const remoteOfficialPluginTopLevelPaths = new Set([
  ".mcp.json",
  ".orvlet-plugin",
  "README.md",
  // Production remote pre-building has an independent top white list, missed agents The subsidiary will be permanently dismissed before the upload.
  "agents",
  "commands",
  "dist",
  "docs",
  "hooks",
  "output-styles",
  "package.json",
  "scripts",
  "skills",
  "templates",
]);
const excludedOfficialPluginAssetNames = new Set([
  ".DS_Store",
  ".venv",
  "__pycache__",
  "node_modules",
]);

function shouldCopyOfficialPluginAsset(sourcePath) {
  const name = basename(sourcePath);
  return !excludedOfficialPluginAssetNames.has(name) && !name.endsWith(".pyc");
}
const remoteOfficialPluginRequiredPaths = [
  "packages/browser-use-plugin/.orvlet-plugin/plugin.json",
  "packages/node-repl-host/.orvlet-plugin/plugin.json",
  "packages/orvlet-guide-plugin/.orvlet-plugin/plugin.json",
  "packages/orvlet-guide-plugin/commands/workflow.md",
  "packages/orvlet-guide-plugin/skills/dynamic-workflows/SKILL.md",
  "packages/orvlet-guide-plugin/skills/skill-creator/SKILL.md",
  "packages/orvlet-guide-plugin/skills/dynamic-workflows/examples.md",
  "packages/orvlet-guide-plugin/skills/dynamic-workflows/patterns.md",
  "packages/orvlet-guide-plugin/commands/teamwork.md",
  "packages/orvlet-guide-plugin/commands/research.md",
  "packages/orvlet-guide-plugin/skills/teamwork/SKILL.md",
  "packages/orvlet-guide-plugin/skills/deep-research/SKILL.md",
];

function readOrvletAgentRuntimeVersion() {
  const runtimeSourcePath = join(rootDir, "packages/shared/src/orvlet-agent-runtime.ts");
  const runtimeSource = readFileSync(runtimeSourcePath, "utf8");
  const match = runtimeSource.match(/version:\s*["']([^"']+)["']/);
  if (!match?.[1]) {
    throw new Error("Unable to parse Orvlet Agent runtime version");
  }
  return match[1];
}

async function download(url, destinationPath) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`Download failed: HTTP ${response.status} (${url})`);
  }
  if (!response.body) {
    throw new Error(`Download failed: empty response body (${url})`);
  }

  // The original use response.pipe(file) + finish The internet may not be interrupted resolve Not too reject,
  // Finally triggered Node 24 of unsettled top-level await. changed to pipeline, Ensure that the unusual routes are observable and failure to get out.
  await pipeline(
    Readable.fromWeb(response.body),
    createWriteStream(destinationPath, { flags: "w" }),
  );
}

async function downloadWithRetry(url, destinationPath, maxAttempts = 3) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await download(url, destinationPath);
      return;
    } catch (error) {
      if (attempt >= maxAttempts) {
        throw error;
      }
      console.warn(`  [warn] download attempt ${attempt}/${maxAttempts} failed: ${url}`);
      console.warn(`  [warn] retry reason: ${String(error)}`);
    }
  }
}

async function extractArchiveMember(url, destinationDir, archiveMember, expectedSha256) {
  const tempDir = mkdtempSync(join(tmpdir(), "orvlet-node-dist-"));
  const archivePath = join(tempDir, "node.tar.xz");

  try {
    await downloadWithRetry(url, archivePath);
    const actualSha256 = computeFileSha256(archivePath);
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `Node.js ${nodeVersion} archive SHA-256 mismatch: expected ${expectedSha256}, received ${actualSha256}`,
      );
    }
    // Extract from the temporary directory with a relative archive name.
    runCommand(
      "tar",
      [
        "-xJf",
        "node.tar.xz",
        "--strip-components=2",
        "-C",
        destinationDir.replaceAll("\\", "/"),
        archiveMember,
      ],
      {
        cwd: tempDir,
      },
    );
  } finally {
    // A scanner or a lingering xz subprocess may briefly hold a handle, so
    // rmSync may fail immediately with EPERM, and finally The unusual thrown in will hide the real download/Remove the errors.
    // Remove with repeated trials, only alert when failing, let the original error go off normally.
    try {
      rmSync(tempDir, { force: true, recursive: true, maxRetries: 10, retryDelay: 500 });
    } catch (error) {
      console.warn(`  [warn] Could not remove the temporary directory (safe to ignore): ${tempDir}`);
      console.warn(`  [warn] ${String(error)}`);
    }
  }
}

function resolveDedicatedPackageRoot(packageName, fromDir) {
  const packageEntryPath = require.resolve(packageName, { paths: [fromDir] });
  let currentDir = dirname(packageEntryPath);

  while (true) {
    const packageJsonPath = join(currentDir, "package.json");
    if (existsSync(packageJsonPath)) {
      const packageJson = require(packageJsonPath);
      if (packageJson?.name === packageName) {
        return currentDir;
      }
    }

    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) {
      break;
    }
    currentDir = parentDir;
  }

  throw new Error(
    `Unable to resolve package root for ${packageName} from entry ${packageEntryPath}`,
  );
}

function resolveNodePtyPackageName(platformKey) {
  return `@lydell/node-pty-${platformKey}`;
}

function resolveNodePtyPackageVersion(platformKey) {
  const packageName = resolveNodePtyPackageName(platformKey);
  const packageRoot = resolveDedicatedPackageRoot(packageName, join(rootDir, "packages/server"));
  const packageJson = require(join(packageRoot, "package.json"));
  if (typeof packageJson?.version !== "string" || !packageJson.version.trim()) {
    throw new Error(`Unable to resolve version for ${packageName}`);
  }
  return packageJson.version.trim();
}

async function prepareNodeBinaries() {
  for (const platformKey of remotePlatforms) {
    const nodeDir = join(releaseDir, "node", platformKey);
    const nodeBinaryPath = join(nodeDir, "node");
    const nodeSourcesPath = join(nodeDir, "NODE-SOURCES.json");
    let cachedVersion;
    try {
      cachedVersion = JSON.parse(readFileSync(nodeSourcesPath, "utf8")).version;
    } catch {
      cachedVersion = undefined;
    }

    if (existsSync(nodeBinaryPath) && cachedVersion === nodeVersion.replace(/^v/u, "")) {
      console.log(`  [skip] remote-assets node/${platformKey} already exists`);
      continue;
    }

    mkdirSync(nodeDir, { recursive: true });
    if (existsSync(nodeBinaryPath)) rmSync(nodeBinaryPath, { force: true });
    await stageNodeNotices(nodeDir, nodeVersion, rootDir);
    const archiveName = `node-${nodeVersion}-${platformKey}.tar.xz`;
    const url = `${nodeDistBase()}/${nodeVersion}/${archiveName}`;

    console.log(`  [download] ${url}`);

    try {
      const expectedSha256 = nodeArchiveSha256[platformKey];
      if (!expectedSha256) {
        throw new Error(`No official Node.js ${nodeVersion} checksum is pinned for ${platformKey}`);
      }
      await extractArchiveMember(
        url,
        nodeDir,
        `node-${nodeVersion}-${platformKey}/bin/node`,
        expectedSha256,
      );
      chmodSync(nodeBinaryPath, 0o755);
      console.log(`  [ok] remote-assets node/${platformKey}`);
    } catch (error) {
      console.error(`  [error] Download or extraction failed: ${url}`);
      console.error(
        `  [error] Check network access to ${nodeDistBase()}, that tar/xz are installed, or set ORVLET_NODE_DIST_MIRROR to another Node.js mirror.`,
      );
      throw error;
    }
  }
}

function buildServerBundle() {
  console.log("==> Building server bundle");

  try {
    if (isBootstrapWithRemote) {
      runBootstrapServerRemoteBuild();
      return;
    }

    runCommand(pnpmCommand, ["run", "build:remote"], {
      cwd: join(rootDir, "packages/server"),
    });
  } catch (error) {
    console.error(
      "  [error] packages/server build:remote failed; check the TypeScript / esbuild output above (or in the CI log)",
    );
    throw error;
  }
}

function runBootstrapServerRemoteBuild() {
  // bootstrap:with-remote They will be locally connected install, remote assets, workspace build.
  // There is no reuse here orvlet-server.cjs: when developing package version It is always old, old bundle The lack of new RPC of
  // Server deployed to SSH remote. Retains the low-memory optimization of running tsx with the current Node process without altering remote CI builds.
  runCommand(
    process.execPath,
    [join(rootDir, "node_modules/tsx/dist/cli.mjs"), "build-remote.ts"],
    {
      cwd: join(rootDir, "packages/server"),
      env: process.env,
    },
  );
}

function copyServerBundle() {
  const serverDir = join(releaseDir, "server");
  mkdirSync(serverDir, { recursive: true });
  copyFileSync(
    join(rootDir, "packages/server/dist/remote/orvlet-server.cjs"),
    join(serverDir, "orvlet-server.cjs"),
  );
  console.log("  [ok] remote-assets server/orvlet-server.cjs");
}

function copyNodePtyPrebuilds() {
  console.log("==> Copying node-pty prebuilds from @lydell/node-pty");

  for (const platformKey of remotePlatforms) {
    const ptyDir = join(releaseDir, "node-pty", platformKey);
    const targetBinaryPath = join(ptyDir, "pty.node");
    const targetSpawnHelperPath = join(ptyDir, "spawn-helper");
    const requiresSpawnHelper = platformKey.startsWith("darwin-");

    if (
      existsSync(targetBinaryPath) &&
      (!requiresSpawnHelper || existsSync(targetSpawnHelperPath))
    ) {
      console.log(`  [skip] remote-assets node-pty/${platformKey} already exists`);
      continue;
    }

    mkdirSync(ptyDir, { recursive: true });

    const packageName = resolveNodePtyPackageName(platformKey);
    let packageRoot;
    try {
      packageRoot = resolveDedicatedPackageRoot(packageName, join(rootDir, "packages/server"));
    } catch {
      console.log(`  [warn] ${packageName} not found, run: pnpm install`);
      continue;
    }

    const sourcePrebuildDir = join(packageRoot, "prebuilds", platformKey);
    const sourceBinaryPath = join(sourcePrebuildDir, "pty.node");
    if (!existsSync(sourceBinaryPath)) {
      console.log(`  [warn] binary not found at ${sourceBinaryPath}`);
      continue;
    }

    // Darwin Platform node-pty Except for pty.node They depend spawn-helper.
    // beforehand remote-assets Only copied pty.node, After the remote installation terminal.create The stage report posix_spawn ENOENT.
    // here to take spawn-helper Copy in remote Asset directory, avoiding the lack of key binary when the remote terminal starts.
    copyFileSync(sourceBinaryPath, targetBinaryPath);
    if (requiresSpawnHelper) {
      const sourceSpawnHelperPath = join(sourcePrebuildDir, "spawn-helper");
      if (!existsSync(sourceSpawnHelperPath)) {
        console.log(`  [warn] spawn-helper not found at ${sourceSpawnHelperPath}`);
        continue;
      }
      copyFileSync(sourceSpawnHelperPath, targetSpawnHelperPath);
      chmodSync(targetSpawnHelperPath, 0o755);
    }
    console.log(`  [ok] remote-assets node-pty/${platformKey} (copied from ${packageName})`);
  }
}

function buildRemoteOfficialPluginRuntimes() {
  for (const plugin of remoteOfficialPluginPackages) {
    if (!plugin.requiresRuntime) continue;
    console.log(`==> Building remote official plugin runtime: ${plugin.packageName}`);
    if (isBootstrapWithRemote) {
      buildRemoteOfficialPluginRuntimeForBootstrap(plugin);
      assertRemoteOfficialPluginRuntime(plugin);
      continue;
    }

    runCommand(
      pnpmCommand,
      ["--dir", join(rootDir, "apps/orvlet-cli"), "--filter", plugin.packageName, "build"],
      {
        cwd: rootDir,
        env: process.env,
      },
    );
    assertRemoteOfficialPluginRuntime(plugin);
  }
}

function buildRemoteOfficialPluginRuntimeForBootstrap(plugin) {
  const pluginRoot = join(rootDir, plugin.relativePath);
  const hasCompleteRuntime = plugin.requiredRuntimePaths.every((relativePath) =>
    existsSync(join(pluginRoot, ...relativePath.split("/"))),
  );
  if (plugin.packageName !== BROWSER_USE_PLUGIN_PACKAGE_NAME && hasCompleteRuntime) {
    console.log(`  [skip] reuse existing remote official plugin runtime: ${plugin.packageName}`);
    return;
  }

  // bootstrap:with-remote It’s a series of remote resources and workspace constructions.
  // Official Plugins runtime only when stage The resources are needed, and the current Node Implement the equal price building, avoid reinsertion pnpm/tsc shim.
  // browser-use of MCP server and browser-client It must come from the same building; only by the old server.js judgment of reuse
  // It will make the remote resources mixed into old or missing client, Therefore bootstrap In the mode, the plugin is unconditionally rebuilt.
  runCommand(process.execPath, ["../../node_modules/typescript/bin/tsc"], {
    cwd: pluginRoot,
    env: process.env,
  });
  runCommand(process.execPath, [plugin.runtimeBuildScript], {
    cwd: pluginRoot,
    env: process.env,
  });
}

function assertRemoteOfficialPluginRuntime(plugin) {
  const pluginRoot = join(rootDir, plugin.relativePath);
  for (const relativePath of plugin.requiredRuntimePaths) {
    const runtimePath = join(pluginRoot, ...relativePath.split("/"));
    if (!existsSync(runtimePath)) {
      throw new Error(`[prepare-prebuilds] missing remote official plugin runtime: ${runtimePath}`);
    }
  }
}

function stageRemoteOfficialPlugins(orvletDir) {
  for (const plugin of remoteOfficialPluginPackages) {
    const sourceRoot = join(rootDir, plugin.relativePath);
    const manifestPath = join(sourceRoot, ".orvlet-plugin", "plugin.json");
    if (!existsSync(manifestPath)) {
      throw new Error(
        `[prepare-prebuilds] missing remote official plugin manifest: ${manifestPath}`,
      );
    }

    const targetRoot = join(orvletDir, ...plugin.stagedPath.split("/"));
    mkdirSync(targetRoot, { recursive: true });
    for (const entryName of remoteOfficialPluginTopLevelPaths) {
      const sourcePath = join(sourceRoot, entryName);
      if (!existsSync(sourcePath)) continue;
      cpSync(sourcePath, join(targetRoot, entryName), {
        recursive: true,
        filter: shouldCopyOfficialPluginAsset,
      });
    }
    for (const relativePath of remoteOfficialPluginRequiredPaths) {
      if (!relativePath.startsWith(`${plugin.stagedPath}/`)) continue;
      const stagedAssetPath = join(orvletDir, ...relativePath.split("/"));
      if (!existsSync(stagedAssetPath)) {
        throw new Error(
          `[prepare-prebuilds] missing staged remote official plugin seed asset: ${stagedAssetPath}`,
        );
      }
    }
    console.log(`  [ok] remote-assets orvlet official plugin ${plugin.stagedPath}`);
  }
}

// The remote agent runs the built orvlet.cjs instead of a per-platform native binary: the remote host already has its own
// node (which runs orvlet-server.cjs), and the agent reuses it to execute orvlet.cjs, so no per-platform node SEA binary
// is built. orvlet.cjs and its official plugins are platform-independent, so they are staged ONCE under `orvlet/`
// (matching `server/`) instead of duplicating four 38 MiB copies per platform.
function stageRemoteAgentBundles() {
  console.log("==> Building orvlet-cli bundle for remote agents");
  // Repeat the desktop setup of the script ( turbo build:desktop-agent --filter=@orvlet/cli), The fate is almost instantly.
  runCommand(process.execPath, [join(rootDir, "scripts/build-desktop-agent-cli.mjs")], {
    cwd: rootDir,
    env: process.env,
  });
  // browser-use runtime of tsc Dependency @orvlet/core/dist. Remote assets must be built first
  // agent CLI Dependency and avoidance CI Clean detection is covered by the developer TS2307.
  buildRemoteOfficialPluginRuntimes();
  const cliBundlePath = join(rootDir, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
  if (!existsSync(cliBundlePath)) {
    throw new Error(`[prepare-prebuilds] expected cli bundle missing: ${cliBundlePath}`);
  }

  const orvletDir = join(releaseDir, "orvlet");
  // Clean rebuild: keep one shared platform-independent copy (removing any legacy per-platform subdirectories).
  rmSync(orvletDir, { recursive: true, force: true });
  mkdirSync(orvletDir, { recursive: true });
  copyFileSync(cliBundlePath, join(orvletDir, "orvlet.cjs"));
  stageRemoteOfficialPlugins(orvletDir);
  console.log("  [ok] remote-assets orvlet/orvlet.cjs");
}

export async function prepareRemoteNativeSearchTools({
  platforms = remotePlatforms,
  outputDir = join(releaseDir, "tools"),
} = {}) {
  console.log("==> Preparing local native search binaries for remote platforms");
  for (const platformKey of platforms) {
    const [targetOs, targetArch] = platformKey.split("-");
    if (!targetOs || !targetArch) {
      throw new Error(`Invalid remote platform key: ${platformKey}`);
    }

    await prepareNativeSearchTools({
      prebuiltPlan: resolveRemoteNativeSearchPrebuiltPlan({
        platform: targetOs,
        arch: targetArch,
        outputDir: join(outputDir, platformKey),
      }),
    });
    if (platformKey === "darwin-arm64") {
      // Old staging trees can retain tools dropped from the macOS remote release.
      for (const tool of ["bfs", "ugrep"]) {
        rmSync(join(outputDir, platformKey, tool), { recursive: true, force: true });
      }
    }
  }
}

function joinPosix(...segments) {
  return segments.join("/").replace(/\/+/g, "/");
}

function normalizeSemanticPrefix(rawPrefix, fallback = "v1") {
  const prefix = String(rawPrefix ?? "").trim();
  if (!prefix) {
    return fallback;
  }

  const normalized = prefix.replace(/\+/g, "-");
  if (!normalized) {
    return fallback;
  }
  return normalized.startsWith("v") ? normalized : `v${normalized}`;
}

function computeFileSha256(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function isSha256(value) {
  return /^[a-f0-9]{64}$/u.test(
    String(value ?? "")
      .trim()
      .toLowerCase(),
  );
}

function buildComponentVersion(semanticPrefix) {
  return normalizeSemanticPrefix(semanticPrefix);
}

export function buildContentAddressedComponentVersion(semanticPrefix, sha256) {
  const normalizedSha = String(sha256 ?? "")
    .trim()
    .toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedSha)) {
    throw new Error(`Invalid component sha256: ${sha256}`);
  }
  return `${buildComponentVersion(semanticPrefix)}+${normalizedSha.slice(0, 12)}`;
}

export function buildComponentArtifactRelativePath(platformKey, componentId, componentVersion) {
  return joinPosix("components", platformKey, componentId, `${componentVersion}.tar.gz`);
}

function resolveComponentSemanticVersion(componentVersion) {
  const version = String(componentVersion ?? "").trim();
  const plusIndex = version.lastIndexOf("+");
  if (plusIndex < 0 || plusIndex === version.length - 1) {
    return version;
  }

  const suffix = version.slice(plusIndex + 1).toLowerCase();
  return /^[a-f0-9]{12,64}$/.test(suffix) ? version.slice(0, plusIndex) : version;
}

// The agent component carries the orvlet-cli app-server protocol schema. Even when the runtime version is unchanged,
// orvlet.cjs may contain app code changes; reusing an older agent across releases would make the remote agent reject new protocol fields.
const nonReusableReleaseAssetIds = new Set(["server-bundle", "orvlet"]);

function readJsonFile(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function compareVersionSegments(left, right) {
  const leftParts = String(left).split(/[.-]/);
  const rightParts = String(right).split(/[.-]/);
  const length = Math.max(leftParts.length, rightParts.length);

  for (let index = 0; index < length; index += 1) {
    const leftPart = leftParts[index] ?? "0";
    const rightPart = rightParts[index] ?? "0";
    const leftNumber = /^\d+$/.test(leftPart) ? Number(leftPart) : null;
    const rightNumber = /^\d+$/.test(rightPart) ? Number(rightPart) : null;

    if (leftNumber !== null && rightNumber !== null) {
      if (leftNumber !== rightNumber) {
        return leftNumber - rightNumber;
      }
      continue;
    }

    const compared = leftPart.localeCompare(rightPart, undefined, {
      numeric: true,
    });
    if (compared !== 0) {
      return compared;
    }
  }

  return 0;
}

function findReusableReleaseDirs({ remoteAssetsDir, currentVersion }) {
  const releasesDir = join(remoteAssetsDir, "releases");
  if (!existsSync(releasesDir)) {
    return [];
  }

  return readdirSync(releasesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== currentVersion)
    .map((entry) => entry.name)
    .filter((candidate) => compareVersionSegments(candidate, currentVersion) < 0)
    .sort((left, right) => compareVersionSegments(right, left))
    .map((candidate) => join(releasesDir, candidate));
}

function normalizeManifestComponents(manifest) {
  if (!manifest || !Array.isArray(manifest.components)) {
    return new Map();
  }

  return new Map(
    manifest.components
      .filter((component) => typeof component?.id === "string")
      .map((component) => [component.id, component]),
  );
}

export function restoreReusableReleaseAssets({
  remoteAssetsDir,
  currentVersion,
  releaseDir,
  componentDefinitionsByPlatform,
}) {
  const previousReleaseDirs = findReusableReleaseDirs({
    remoteAssetsDir,
    currentVersion,
  });
  if (previousReleaseDirs.length === 0) {
    return;
  }

  for (const [platformKey, componentDefinitions] of componentDefinitionsByPlatform.entries()) {
    for (const componentDefinition of componentDefinitions) {
      if (nonReusableReleaseAssetIds.has(componentDefinition.id)) {
        continue;
      }

      for (const previousReleaseDir of previousReleaseDirs) {
        const previousManifest = readJsonFile(
          join(previousReleaseDir, `manifest-${platformKey}.json`),
        );
        const previousComponents = normalizeManifestComponents(previousManifest);
        const previousComponent = previousComponents.get(componentDefinition.id);
        if (
          resolveComponentSemanticVersion(previousComponent?.version) !==
          resolveComponentSemanticVersion(componentDefinition.version)
        ) {
          continue;
        }

        const sourcePath = join(previousReleaseDir, ...componentDefinition.mount.split("/"));
        const targetPath = join(releaseDir, ...componentDefinition.mount.split("/"));
        if (!existsSync(sourcePath)) {
          continue;
        }

        const requiredPaths = componentDefinition.requiredPaths ?? [];
        const hasTargetRequiredPaths =
          existsSync(targetPath) &&
          requiredPaths.every((relativePath) =>
            existsSync(join(targetPath, ...relativePath.split("/"))),
          );
        if (hasTargetRequiredPaths) {
          continue;
        }

        const hasRequiredPaths = requiredPaths.every((relativePath) =>
          existsSync(join(sourcePath, ...relativePath.split("/"))),
        );
        if (!hasRequiredPaths) {
          continue;
        }

        // app version Changes will create new ones releases/<version> The catalogue, remote-assets cache The fate cannot depend on the path.
        // Here only copy history when the component’s own version is consistent and the key file is complete release, Avoid Stability runtime Repeat the download.
        mkdirSync(dirname(targetPath), { recursive: true });
        if (existsSync(targetPath)) {
          // Last time bootstrap Interruption may only remain .part The failure target directory of the document.
          // The target directory exists but the key file is incomplete and cannot be reused, first delete it and then use history release Complete resource repair.
          rmSync(targetPath, { force: true, recursive: true });
        }
        cpSync(sourcePath, targetPath, { recursive: true });
        console.log(
          `  [reuse] ${componentDefinition.id} ${platformKey} from ${basename(previousReleaseDir)}`,
        );
        break;
      }
    }
  }
}

function buildReusableComponentDefinitionsByPlatform() {
  return new Map(
    remotePlatforms.map((platformKey) => [
      platformKey,
      buildRemoteComponentDefinitions(platformKey)
        .filter((component) => !(skipNodeRuntimes && component.id === "node-runtime"))
        .map((component) => ({
        id: component.id,
        version: buildComponentVersion(component.semanticPrefix),
        mount: component.mount,
        requiredPaths: buildReusableComponentRequiredPaths(component.id, platformKey),
      })),
    ]),
  );
}

function buildReusableComponentRequiredPaths(componentId, platformKey) {
  switch (componentId) {
    case "node-runtime":
      return ["node"];
    case "node-pty":
      return platformKey.startsWith("darwin-") ? ["pty.node", "spawn-helper"] : ["pty.node"];
    case "orvlet":
      // The agent component is the built orvlet.cjs (platform-independent; the remote's deployed node executes it).
      // The official plugin seed resources must be complete too, or an old release keeps producing a remote package with no built-in plugins.
      return ["orvlet.cjs", ...remoteOfficialPluginRequiredPaths];
    case "bfs":
      return ["bfs"];
    case "ripgrep":
      return ["rg"];
    case "ugrep":
      return ["ugrep"];
    default:
      return [];
  }
}

export function buildRemoteComponentDefinitions(platformKey) {
  const baseComponents = [
    {
      id: "server-bundle",
      semanticPrefix: version,
      mount: "server",
      sourcePath: join(releaseDir, "server"),
    },
    {
      id: "node-runtime",
      semanticPrefix: nodeVersion,
      mount: joinPosix("node", platformKey),
      sourcePath: join(releaseDir, "node", platformKey),
    },
    {
      id: "node-pty",
      // node-pty Components are fixed before v1, If the platform package is upgraded, client will still be hit cache.
      // Here you use the actual copy version of the source package, to @lydell/node-pty-<platform> Upgrade components cache Automatic failure.
      semanticPrefix: resolveNodePtyPackageVersion(platformKey),
      mount: joinPosix("node-pty", platformKey),
      sourcePath: join(releaseDir, "node-pty", platformKey),
    },
    {
      id: "orvlet",
      // The component version was once pinned to v1, so upgrading the agent did not invalidate the component cache.
      // Reusing ORVLET_AGENT_RUNTIME.orvlet.version keeps the manifest version consistent with the runtime descriptor.
      semanticPrefix: ORVLET_AGENT_RUNTIME.orvlet.version,
      mount: "orvlet",
      sourcePath: join(releaseDir, "orvlet"),
    },
  ];

  const [platform, arch] = platformKey.split("-");
  const nativeSearchPlan = resolveRemoteNativeSearchPrebuiltPlan({
    platform,
    arch,
    outputDir: join(releaseDir, "tools", platformKey),
  });

  return [
    ...baseComponents,
    ...nativeSearchPlan.artifacts
      .toSorted((left, right) => left.toolId.localeCompare(right.toolId))
      .map((artifact) => ({
        id: artifact.toolId,
        semanticPrefix: artifact.release,
        mount: joinPosix("tools", platformKey, artifact.toolId),
        sourcePath: dirname(artifact.binaryPath),
      })),
  ];
}

function tryReuseRemoteComponentArtifact({
  remoteAssetsDir,
  component,
  previousComponent,
  sourceSha256,
}) {
  if (!previousComponent) {
    return null;
  }

  if (previousComponent.id !== component.id || previousComponent.mount !== component.mount) {
    return null;
  }

  if (
    resolveComponentSemanticVersion(previousComponent.version) !==
    buildComponentVersion(component.semanticPrefix)
  ) {
    return null;
  }

  if (previousComponent.sourceSha256 !== sourceSha256) {
    return null;
  }

  if (
    typeof previousComponent.artifactPath !== "string" ||
    typeof previousComponent.sha256 !== "string" ||
    !isSha256(previousComponent.sha256)
  ) {
    return null;
  }

  const artifactPath = join(remoteAssetsDir, ...previousComponent.artifactPath.split("/"));
  if (!existsSync(artifactPath)) {
    return null;
  }

  if (computeFileSha256(artifactPath) !== previousComponent.sha256) {
    return null;
  }

  return previousComponent;
}

export function prepareRemoteComponentArtifact({
  remoteAssetsDir,
  platformKey,
  component,
  previousComponents = new Map(),
}) {
  if (!existsSync(component.sourcePath)) {
    throw new Error(
      `Missing component source for ${component.id} (${platformKey}): ${component.sourcePath}`,
    );
  }

  const sourceSha256 = computeComponentSourceSha256(component.sourcePath);
  const previousComponent = previousComponents.get(component.id);
  const reusedComponent = tryReuseRemoteComponentArtifact({
    remoteAssetsDir,
    component,
    previousComponent,
    sourceSha256,
  });
  if (reusedComponent) {
    // remote remote-assets The component source content cannot be repeated every time it does not change tar.gz.
    // The source directory of the fingerprint has already existed manifest and artifact, avoid bootstrap:with-remote Repeat the compression of large components.
    console.log(`  [skip] component ${component.id} ${platformKey} unchanged`);
    return reusedComponent;
  }

  const semanticComponentVersion = buildComponentVersion(component.semanticPrefix);
  const stagingArtifactRelativePath = joinPosix(
    "components",
    platformKey,
    component.id,
    `${semanticComponentVersion}.tmp-${process.pid}-${Date.now()}.tar.gz`,
  );
  const stagingArtifactPath = join(remoteAssetsDir, ...stagingArtifactRelativePath.split("/"));
  mkdirSync(dirname(stagingArtifactPath), { recursive: true });

  // The same version continues to be re-worked while running local tar will give manifest sha256 Refer to the old content.
  // Pack first, then name the artifact by its content hash, so a rebuilt component never reuses a stale manifest SHA.
  packComponentSourceAsArchive(component.sourcePath, stagingArtifactPath);
  const artifactSha256 = computeFileSha256(stagingArtifactPath);
  const componentVersion = buildContentAddressedComponentVersion(
    component.semanticPrefix,
    artifactSha256,
  );
  const artifactRelativePath = buildComponentArtifactRelativePath(
    platformKey,
    component.id,
    componentVersion,
  );
  const artifactPath = join(remoteAssetsDir, ...artifactRelativePath.split("/"));
  if (artifactPath !== stagingArtifactPath) {
    rmSync(artifactPath, { force: true });
    mkdirSync(dirname(artifactPath), { recursive: true });
    renameSync(stagingArtifactPath, artifactPath);
  }
  console.log(`  [component] ${component.id} ${platformKey} -> ${artifactRelativePath}`);

  return {
    id: component.id,
    version: componentVersion,
    sha256: artifactSha256,
    sourceSha256,
    artifactPath: artifactRelativePath,
    mount: component.mount,
  };
}

function prepareRemoteComponentArtifacts() {
  console.log("==> Packaging component artifacts and manifests");

  const componentRootDir = join(remoteAssetsDir, "components");
  mkdirSync(componentRootDir, { recursive: true });

  for (const platformKey of remotePlatforms) {
    const componentManifestEntries = [];
    const componentDefinitions = buildRemoteComponentDefinitions(platformKey);
    const previousComponents = normalizeManifestComponents(
      readJsonFile(join(releaseDir, `manifest-${platformKey}.json`)),
    );

    for (const component of componentDefinitions) {
      if (!existsSync(component.sourcePath)) {
        console.warn(`  [skip] component ${component.id} (${platformKey}): source missing`);
        continue;
      }
      // Standalone archives must carry their own notices. Use a temporary hard link to the release
      // copy so these files enter the component hash and archive without duplicating staged bytes.
      const notice = ["server-bundle", "node-pty", "orvlet"].includes(component.id)
        ? join(component.sourcePath, noticesFileName)
        : null;
      if (notice) linkSync(join(releaseDir, noticesFileName), notice);
      try {
        componentManifestEntries.push(
          prepareRemoteComponentArtifact({ remoteAssetsDir, platformKey, component, previousComponents }),
        );
      } finally {
        if (notice) rmSync(notice, { force: true });
      }
    }

    const manifestPath = join(releaseDir, `manifest-${platformKey}.json`);
    writeFileSync(
      manifestPath,
      `${JSON.stringify(
        {
          schemaVersion: componentSchemaVersion,
          appVersion: version,
          platformArch: platformKey,
          components: componentManifestEntries,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    console.log(`  [ok] remote-assets releases/${version}/manifest-${platformKey}.json`);
  }
}

async function main() {
  console.log(`==> Preparing local remote asset release in ${releaseDir}`);

  mkdirSync(releaseDir, { recursive: true });
  restoreReusableReleaseAssets({
    remoteAssetsDir,
    currentVersion: version,
    releaseDir,
    componentDefinitionsByPlatform: buildReusableComponentDefinitionsByPlatform(),
  });

  if (skipNodeRuntimes) {
    console.log(`  [skip] Node.js runtimes (${SKIP_NODE_RUNTIMES_ENV}=1): downloaded on demand by the app`);
  } else {
    await prepareNodeBinaries();
  }
  buildServerBundle();
  copyServerBundle();
  copyNodePtyPrebuilds();
  stageRemoteAgentBundles();
  await prepareRemoteNativeSearchTools();
  await stageThirdPartyNotices(releaseDir, rootDir);
  rmSync(join(releaseDir, "server", noticesFileName), { force: true });
  for (const platformKey of [...remotePlatforms, "darwin-x64"]) {
    rmSync(join(releaseDir, "node-pty", platformKey, noticesFileName), { force: true });
  }
  prepareRemoteComponentArtifacts();

  console.log(`==> Done! Local remote asset release ready at ${releaseDir}`);
}

const entryHref = process.argv[1] ? pathToFileURL(process.argv[1]).href : null;
if (entryHref === import.meta.url) {
  await main();
}
