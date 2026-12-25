import { existsSync } from "node:fs";
import { access } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageAgentBundle } from "../packages/desktop/scripts/stage-agent-bundle.mjs";
import { runCommand } from "./spawn-command.mjs";

// adapters tsc in the memory limit machine OOM (exit 134), Increase the maximum boundary for the entire link building.
process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ? process.env.NODE_OPTIONS + " " : ""}--max-old-space-size=8192`;
import {
  stageBuiltinProviderConfig,
  resolveBuiltinProviderBuildEnvironment,
} from "./builtin-provider-config.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The inline worker must embed the checked-out store, not a stale generated SQLite implementation.
runCommand(process.execPath, [resolve(repoRoot, "scripts/build-lookaside-worker.mjs"), "--check"], { cwd: repoRoot });
const useTurboBuild = process.env.ORVLET_DESKTOP_AGENT_BUILD_MODE === "turbo";
const useBootstrapWithRemoteBuild = process.env.ORVLET_BOOTSTRAP_WITH_REMOTE === "1";
const pnpmRunEnv = {
  ...process.env,
  ORVLET_ENV: await resolveBuiltinProviderBuildEnvironment({ root: repoRoot }),
  // pnpm 11 of verify-deps-before-run will be apps/orvlet-cli The child workspace
  // perform each run Previously triggered pnpm install; The child workspace Depending on the root warehouse @orvlet/shared,
  // Automatic install Unable to analyze roots workspace The pack, resulting in dev:desktop:test and E2E onPrepare and failure.
  PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
};
// The table Agent Building is normal pnpm and bootstrap:with-remote running straight tsc Two routes.
// The last two routes have kept the dependence order, adding new routes workspace Updated only when dependent bootstrap and depend,
// cleaned CI It should depend on dist It does not exist, bootstrap It will fail because it is unable to analyze the type entrance.
// The two routes are united from this orderly list, to avoid further adding workspace Dependency is moving again.
const cliWorkspaceBuilds = [
  { packageName: "@orvlet/shared-types", packageDir: "shared-types" },
  { packageName: "@orvlet/contracts", packageDir: "contracts" },
  // dynamic-workflow of tsc Building Dependency gitignored of libs.generated.ts,
  // while bare-tsc The Road ( runBootstrapWithRemoteBuild)not implemented package build script,
  // So you need to run first to create a script; it must be set in @orvlet/core Before that, core Dependency dynamic-workflow.
  {
    packageName: "@orvlet/dynamic-workflow",
    packageDir: "dynamic-workflow",
    prepareScript: "scripts/generate-libs.mjs",
  },
  // dynamic-workflow-runtime The type of entrance is dist/index.d.ts, must be first bootstrap to build.
  { packageName: "@orvlet/dynamic-workflow-runtime", packageDir: "dynamic-workflow-runtime" },
  { packageName: "@orvlet/core", packageDir: "core" },
  { packageName: "@orvlet/adapters", packageDir: "adapters" },
  { packageName: "@orvlet/i18n", packageDir: "i18n" },
  { packageName: "@orvlet/bootstrap", packageDir: "bootstrap" },
];
// Official Plugins manifest can be server.js When the lack is filesystem seed, until session
// Prevents a half-started state where the MCP helper is ready but its tools are missing.
// Independence MCP runtime It must be focused on registration, and after building verify the real input file, then allow Agent bundle to start.
const requiredDevPluginRuntimeBuilds = [
  {
    // node_repl host: the Browser Use MCP runtime, built as an independent package.
    packageName: "@orvlet/node-repl-host",
    artifactPath: "node-repl-host/dist/mcp/server.js",
  },
  {
    // browser-use own runtime Only left browser-client; The hosts are no longer carrying it.
    packageName: "@orvlet/browser-use-plugin",
    artifactPath: "browser-use-plugin/scripts/browser-client.mjs",
  },
];
const defaultBuildFilters = [
  ...cliWorkspaceBuilds.map(({ packageName }) => packageName),
  ...requiredDevPluginRuntimeBuilds.map(({ packageName }) => packageName),
];

async function verifyRequiredDevPluginRuntimeArtifacts() {
  for (const runtime of requiredDevPluginRuntimeBuilds) {
    const artifactPath = resolve(repoRoot, "apps/orvlet-cli/packages", runtime.artifactPath);
    try {
      await access(artifactPath);
    } catch (error) {
      throw new Error(
        `[build-desktop-agent-cli] ${runtime.packageName} build succeeded without required MCP runtime: ${artifactPath}`,
        { cause: error },
      );
    }
  }
}

/**
 * The newly built agent bundle Stay in bundled-agents.
 *
 * must be done: dev When not packed agent The binary system desktopRuntimeEnv.ts of
 * resolveBundledOrvletAgentBinaryPath() Analysis and Candidate**only** bundled-agents/, no
 * cli/dist/. Only by packing chain will be dev The package that has been left —— Testing is old
 * Prevents silent caching where agent CLI changes fail to take effect in dev, disguising outdated builds as runtime errors.
 * Sharing with the packaging chain stage-agent-bundle.mjs, Both sides cannot move each other.
 *
 * dev The host platform, so platformKey Take directly process; Platework for packaging chain target Analyze it by itself.
 */
function stageDevAgentBundle() {
  stageAgentBundle({
    repoRoot,
    platformKey: `${process.platform}-${process.arch}`,
  });
}

async function runBootstrapWithRemoteBuild() {
  if (existsSync(resolve(repoRoot, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs"))) {
    await stageBuiltinProviderConfig({
      root: repoRoot,
      env: pnpmRunEnv,
      directory: resolve(repoRoot, "apps/orvlet-cli/packages/cli/dist/provider"),
    });
    console.log("[build-desktop-agent-cli] reuse existing orvlet-cli desktop agent bundle");
    return;
  }

  for (const { packageDir, prepareScript } of cliWorkspaceBuilds) {
    // bootstrap:with-remote will be remote assets Stage of Construction agent bundle.
    // through pnpm Execute by package tsc Time will go again shim/env node Layer, low memory local environment is easy to hold for a long time.
    // Only here bootstrap Special environmental variables enter into force, reuse directly the current Node start TypeScript CLI.
    // bare tsc surrounded package build script, So bring prepareScript the package ( dynamic-workflow)
    // You need to run manually to create a script completion gitignored of libs.generated.ts, otherwise tsc There is no error in the lack of documents.
    if (prepareScript) {
      runCommand(process.execPath, [prepareScript], {
        cwd: `apps/orvlet-cli/packages/${packageDir}`,
        env: pnpmRunEnv,
        stdio: "inherit",
      });
    }
    runCommand(process.execPath, ["../../node_modules/typescript/bin/tsc"], {
      cwd: `apps/orvlet-cli/packages/${packageDir}`,
      env: pnpmRunEnv,
      stdio: "inherit",
    });
  }

  runCommand(process.execPath, ["scripts/build.mjs", "--desktop-agent"], {
    cwd: "apps/orvlet-cli/packages/cli",
    env: pnpmRunEnv,
    stdio: "inherit",
  });
}

if (useBootstrapWithRemoteBuild) {
  await runBootstrapWithRemoteBuild();
  stageDevAgentBundle();
  process.exit(0);
}

if (!useTurboBuild) {
  // Linux container demo There is no warehouse level turbo The root,`turbo --cwd apps/orvlet-cli`
  // sets apps/orvlet-cli When the root directory, and rejected turbo.json The middle direction ../../packages/shared of inputs.
  // at the same time agent The child workspace does not include the root packages/shared, but agent Package depends @orvlet/shared.
  // Therefore, change the warehouse root workspace clearly pnpm Package order, to avoid WDIO Front building card in child workspace to analyze.
  for (const filter of defaultBuildFilters) {
    runCommand("pnpm", ["--filter", filter, "build"], {
      env: pnpmRunEnv,
      stdio: "inherit",
    });
  }

  await verifyRequiredDevPluginRuntimeArtifacts();
  runCommand("pnpm", ["--filter", "@orvlet/cli", "build:desktop-agent"], {
    env: pnpmRunEnv,
    stdio: "inherit",
  });
  stageDevAgentBundle();
  process.exit(0);
}

runCommand(
  "pnpm",
  [
    "exec",
    "turbo",
    "--skip-infer",
    "--cwd",
    "apps/orvlet-cli",
    "run",
    "build:desktop-agent",
    "--filter=@orvlet/cli",
  ],
  {
    env: pnpmRunEnv,
    stdio: "inherit",
  },
);
stageDevAgentBundle();
