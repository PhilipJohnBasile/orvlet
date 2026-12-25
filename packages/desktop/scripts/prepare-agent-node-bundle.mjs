#!/usr/bin/env node

// Prepares the packaged desktop agent resources: the agent JS bundle (orvlet.cjs) is placed in bundled-agents/<platform>/orvlet
// and executed by the app's built-in Electron Node runtime (ELECTRON_RUN_AS_NODE), replacing the previously bundled standalone Node binary.
//
// Why do this:
// - The agent runs on Electron's Node. Native search executables are separate, signed tools.
// - Electron 41 bundles Node 24.14.0; the packaged app-server runs in that embedded runtime, while
//   standalone CLI and remote host runtimes use Node 26.12.0 or later;
// - The per-platform size drops from ~180MB to ~16MB, and the same JS portion is generally reusable across platforms;
// - app-server command paths do not pull in @orvlet/tui, so there is no need to package the TUI.
//
// Remote targets (SSH/WSL/Docker) have no Electron and still use prepare:remote-assets; the original binaries are unaffected.

import { cpSync, existsSync, mkdirSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";
import { stageAgentBundle } from "./stage-agent-bundle.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const repoRoot = resolve(desktopRoot, "..", "..");
const cliBundlePath = resolve(repoRoot, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const pnpmRunEnv = {
  ...process.env,
  // pnpm 11 triggers install before running in the apps/orvlet-cli child workspace;
  // The child workspace cannot resolve @orvlet/shared from the root workspace, so the Docker/web app package gets stuck building the plugins runtime.
  PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
};
const BROWSER_USE_PLUGIN_PACKAGE_NAME = "@orvlet/browser-use-plugin";

// Platform key: darwin + x64/arm64 (the desktop app is macOS-only).
// Supports overriding ORVLET_TARGET_OS / ORVLET_TARGET_ARCH (for cross-arch packaging).
function normalizePlatform(raw) {
  switch (raw) {
    case "mac":
    case "macos":
    case "darwin":
    case "osx":
      return "darwin";
    default:
      return raw;
  }
}

function normalizeArch(raw) {
  switch (raw) {
    case "x86_64":
    case "x64":
    case "amd64":
      return "x64";
    case "aarch64":
    case "arm64":
      return "arm64";
    default:
      return raw;
  }
}

const platform = normalizePlatform(process.env.ORVLET_TARGET_OS || "") || process.platform;
const arch = normalizeArch(process.env.ORVLET_TARGET_ARCH || "") || process.arch;
const platformKey = `${platform}-${arch}`;

const orvletDir = resolve(desktopRoot, "bundled-agents", platformKey, "orvlet");
// orvlet.cjs / .node-bundle-meta.json are staged by stage-agent-bundle.mjs (same source).
// The node_repl hosts are a separate package (@orvlet/node-repl-host); browser-use no
// longer produces dist/mcp/server.js. The list changed at that time, and the packaging
// preparation stage still went as the old browser-use three documents, directly missing
// the runtime and hanging. The dev link is requiredDevPluginRuntimeBuilds in
// scripts/build-desktop-agent-cli.mjs (that change is made); the two parallel lists
// are maintained separately, and the authority is bootstrap/official-plugin-definitions.ts.
const browserUseRequiredRuntimePaths = [
  "scripts/browser-client.mjs",
  "docs/api.json",
  "docs/documents.json",
  "docs/overview.md",
  // documents.json has been revealed recording lookup, The desktop installation package can not be reused without the original text runtime.
  "docs/recording.md",
  "docs/workflow.md",
  "skills/control-browser/SKILL.md",
  "skills/web-gui-tester/SKILL.md",
];
const officialPluginPackages = [
  {
    // browser-use Only carry your own client script and skill/docs; node_repl MCP runtime Return to
    // @orvlet/node-repl-host (See the constant note above).
    packageName: "@orvlet/browser-use-plugin",
    relativePath: "apps/orvlet-cli/packages/browser-use-plugin",
    requiresRuntime: true,
    requiredRuntimePaths: browserUseRequiredRuntimePaths,
    runtimeBuildScript: "scripts/build.mjs",
    stagedPath: "packages/browser-use-plugin",
  },

  {
    // node_repl host: the Browser Use MCP runtime, packaged separately.
    // It is not listed in the plugin marketplace, but the production package seed must include its dist runtime,
    // otherwise Browser Use cannot open node_repl.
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
    requiredSeedPaths: [
      "commands/workflow.md",
      "skills/dynamic-workflows/SKILL.md",
      "skills/skill-creator/SKILL.md",
      "skills/dynamic-workflows/examples.md",
      "skills/dynamic-workflows/patterns.md",
      "commands/teamwork.md",
      "commands/research.md",
      "skills/teamwork/SKILL.md",
      "skills/deep-research/SKILL.md",
      "commands/grill-me.md",
      "skills/orvlet-guide/SKILL.md",
      "skills/orvlet-guide/docs/settings-reference.md",
    ],
    stagedPath: "packages/orvlet-guide-plugin",
  },
];
const includedOfficialPluginTopLevelPaths = new Set([
  ".mcp.json",
  ".orvlet-plugin",
  "README.md",
  // Electron Reproduction of production resources has independent white list, missed agents It will start filesystem seed Permanent absence of subsidiaries.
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
const isBootstrapWithRemote = process.env.ORVLET_BOOTSTRAP_WITH_REMOTE === "1";

function buildCliBundle() {
  console.log("[prepare:agent-bundle] building orvlet-cli app-server bundle ...");
  // Repeated Storage Screenshots ( turbo build:desktop-agent --filter=@orvlet/cli), The fate is almost instantly.
  runCommand(process.execPath, [resolve(repoRoot, "scripts/build-desktop-agent-cli.mjs")], {
    cwd: repoRoot,
    env: pnpmRunEnv,
  });
  if (!existsSync(cliBundlePath)) {
    throw new Error(
      `[prepare:agent-bundle] expected cli bundle missing after build: ${cliBundlePath}`,
    );
  }
}

function buildOfficialPluginRuntimes() {
  for (const plugin of officialPluginPackages) {
    if (!plugin.requiresRuntime) continue;
    console.log(`[prepare:agent-bundle] building ${plugin.packageName} runtime ...`);
    if (isBootstrapWithRemote) {
      buildOfficialPluginRuntimeForBootstrap(plugin);
      assertOfficialPluginRuntime(plugin);
      continue;
    }

    runCommand(
      "pnpm",
      ["--dir", resolve(repoRoot, "apps/orvlet-cli"), "--filter", plugin.packageName, "build"],
      {
        cwd: repoRoot,
        env: pnpmRunEnv,
      },
    );
    assertOfficialPluginRuntime(plugin);
  }
}

function buildOfficialPluginRuntimeForBootstrap(plugin) {
  const pluginRoot = resolve(repoRoot, plugin.relativePath);
  const hasCompleteRuntime = plugin.requiredRuntimePaths.every((relativePath) =>
    existsSync(resolve(pluginRoot, ...relativePath.split("/"))),
  );
  if (plugin.packageName !== BROWSER_USE_PLUGIN_PACKAGE_NAME && hasCompleteRuntime) {
    console.log(
      `[prepare:agent-bundle] reuse existing official plugin runtime: ${plugin.packageName}`,
    );
    return;
  }

  // bootstrap:with-remote It will be continuously built remote assets and the table agent bundle.
  // through pnpm/filter Enter the plugins build The time, tsc shim It is easy to use in local low memory environments SIGKILL;
  // Only here bootstrap Open the current Node Directly executing the equal price tsc + build-mcp, Not changing the plugins themselves build The script.
  // browser-use of server and browser-client It is the same publication pair; even if the old server.js The existence must be rebuilt
  // Otherwise, the old server with the present client (or lack of client)Together stage Install package to the table.
  runCommand(process.execPath, ["../../node_modules/typescript/bin/tsc"], {
    cwd: pluginRoot,
    env: process.env,
  });
  runCommand(process.execPath, [plugin.runtimeBuildScript], {
    cwd: pluginRoot,
    env: process.env,
  });
}

function assertOfficialPluginRuntime(plugin) {
  const pluginRoot = resolve(repoRoot, plugin.relativePath);
  for (const relativePath of plugin.requiredRuntimePaths) {
    const runtimePath = resolve(pluginRoot, ...relativePath.split("/"));
    if (!existsSync(runtimePath)) {
      throw new Error(`[prepare:agent-bundle] missing official plugin runtime: ${runtimePath}`);
    }
  }
}

function stageBundle() {
  // The realization has been reached stage-agent-bundle.mjs: dev The Chain ( scripts/build-desktop-agent-cli.mjs)
  // It must be the same, otherwise dev We will continue to run the last package left agent.
  stageAgentBundle({ repoRoot, platformKey });
}

function stageOfficialPlugins() {
  for (const plugin of officialPluginPackages) {
    const sourceRoot = resolve(repoRoot, plugin.relativePath);
    const manifestPath = resolve(sourceRoot, ".orvlet-plugin", "plugin.json");
    if (!existsSync(manifestPath)) {
      throw new Error(`[prepare:agent-bundle] missing official plugin manifest: ${manifestPath}`);
    }

    const targetRoot = resolve(orvletDir, plugin.stagedPath);
    mkdirSync(targetRoot, { recursive: true });
    for (const entryName of includedOfficialPluginTopLevelPaths) {
      const sourcePath = resolve(sourceRoot, entryName);
      if (!existsSync(sourcePath)) continue;
      cpSync(sourcePath, resolve(targetRoot, entryName), {
        recursive: true,
        filter: shouldCopyOfficialPluginAsset,
      });
    }
    for (const relativePath of plugin.requiredSeedPaths ?? []) {
      const stagedAssetPath = resolve(targetRoot, ...relativePath.split("/"));
      if (!existsSync(stagedAssetPath)) {
        throw new Error(
          `[prepare:agent-bundle] missing staged official plugin seed asset: ${stagedAssetPath}`,
        );
      }
    }
    console.log(`[prepare:agent-bundle] staged official plugin ${plugin.stagedPath}`);
  }
}

// Electron Production package only resources/orvlet/orvlet.cjs The time, app-server The process
// __dirname There is no official plug-in directory nearby, when it starts seed not found source, The user side will not automatically receive the built-in plugins.
// Click the official plugin here bootstrap of rootCandidates Expectations are placed orvlet/packages/*-plugin,
// let Electron Node Operating orvlet.cjs Repeat the same set filesystem seed The logic.
// browser-use runtime Declaration is dependent @orvlet/core/dist. CI Clear detection without the product,
// It must be built first CLI Depending on, rebuilding official plugins; the developer remains dist I have hidden this issue of order.
buildCliBundle();
buildOfficialPluginRuntimes();
stageBundle();
stageOfficialPlugins();
