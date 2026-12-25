#!/usr/bin/env node

import process from "node:process";
import { access } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { runCommand } from "./spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(scriptDir, "..");
const withRemoteAssets = process.argv.includes("--with-remote");

function prependPathEntries(pathValue, entries) {
  const currentEntries = pathValue ? pathValue.split(delimiter) : [];
  return [...entries, ...currentEntries].join(delimiter);
}

function resolvePinnedNodeBin() {
  const miseConfigPath = resolve(rootDir, "mise.toml");
  if (!existsSync(miseConfigPath)) {
    return undefined;
  }

  const miseConfig = readFileSync(miseConfigPath, "utf8");
  const match = miseConfig.match(/^\s*node\s*=\s*"([^"]+)"/m);
  const version = match?.[1]?.trim();
  if (!version) {
    return undefined;
  }

  const nvmNodeBin = join(homedir(), ".nvm", "versions", "node", `v${version}`, "bin");
  return existsSync(nvmNodeBin) ? nvmNodeBin : undefined;
}

function resolveUserPnpmBin() {
  const pnpmBin = join(homedir(), "Library", "pnpm");
  return existsSync(join(pnpmBin, "pnpm")) ? pnpmBin : undefined;
}

function resolvePnpmCommand() {
  if (!withRemoteAssets) {
    return "pnpm";
  }

  const userPnpmBin = resolveUserPnpmBin();
  if (userPnpmBin) {
    return join(userPnpmBin, "pnpm");
  }

  return "pnpm";
}

function resolveBootstrapWithRemoteEnv(baseEnv = process.env) {
  if (!withRemoteAssets) {
    return {};
  }

  const pathEntries = [resolvePinnedNodeBin(), resolveUserPnpmBin()].filter(Boolean);

  return {
    // bootstrap:with-remote It is manual remote resource initialization entrance, automation etc TTY in the environment
    // pnpm install It may be required to confirm cleaning node_modules. Only in that entrance is prohibited confirmation, no change CI/Construction of production.
    HUSKY: "0",
    PNPM_CONFIG_CONFIRM_MODULES_PURGE: "false",
    npm_config_confirm_modules_purge: "false",
    // remote assets and bootstrap build In the same round, there will be a lot of workspace to build.
    // This is the limitation of the downtime bootstrap:with-remote Child process, not modified build/build:bootstrap the general language.
    PNPM_CONFIG_WORKSPACE_CONCURRENCY: "1",
    ORVLET_BOOTSTRAP_WITH_REMOTE: "1",
    ...(pathEntries.length > 0
      ? {
          PATH: prependPathEntries(baseEnv.PATH, pathEntries),
        }
      : {}),
  };
}

const bootstrapWithRemoteEnv = resolveBootstrapWithRemoteEnv();
const pnpmCommand = resolvePnpmCommand();

function runPnpm(args, options = {}) {
  runCommand(pnpmCommand, args, {
    cwd: rootDir,
    env: {
      ...process.env,
      ...bootstrapWithRemoteEnv,
      ...options.env,
    },
  });
}

function runBootstrapServerBuild() {
  const serverDir = resolve(rootDir, "packages/server");

  // bootstrap:with-remote The final reconstruction of the past build:bootstrap, causes @orvlet/server build
  // Inside again pnpm run build:remote; In a local low memory environment tsx/esbuild The subprocesses are easy to stop or stop.
  // At the same time, it cannot dist The file exists over building: when developing version It is often unchanged, old entry-http or remote bundle
  // It will be local/Remote continues to run the old protocol. here only retain low memory optimization for direct execution of equal entries, CI and production build The script remains the same.
  runCommand(process.execPath, [resolve(rootDir, "node_modules/tsup/dist/cli-default.js")], {
    cwd: serverDir,
    env: {
      ...process.env,
      ...bootstrapWithRemoteEnv,
    },
  });
  runCommand(
    process.execPath,
    [resolve(rootDir, "node_modules/tsx/dist/cli.mjs"), "build-remote.ts"],
    {
      cwd: serverDir,
      env: {
        ...process.env,
        ...bootstrapWithRemoteEnv,
      },
    },
  );
}

function runBootstrapDesktopBuild() {
  const desktopDir = resolve(rootDir, "packages/desktop");
  // bootstrap:with-remote The goal is to complete remote resources and local runtime to initiate.
  // Continue to trigger desktop app bundle It will enter the production building script tsup/vite Route, in a local low memory environment SIGKILL.
  // Only here bootstrap runner The reserve build meta, Production/CI of build:no-runtime-assets It remains original.
  runCommand(process.execPath, ["scripts/build-metadata.mjs"], {
    cwd: desktopDir,
    env: {
      ...process.env,
      ...bootstrapWithRemoteEnv,
    },
  });
  console.log("[bootstrap:with-remote] skip desktop app bundle build; runtime assets are prepared");
}

function runBootstrapWithRemoteBuild() {
  for (const filter of ["@orvlet/rpc", "@orvlet/web", "@orvlet/formal-proof"]) {
    // pnpm -r will be bootstrap:with-remote The final stage of construction and the start of several Vite/esbuild/tsup.
    // remote assets It has already occupied the peak of memory, and here the display series package is built and not changed build:bootstrap/CI the order.
    runPnpm(["--filter", filter, "build"]);
  }
  runBootstrapServerBuild();
  runBootstrapDesktopBuild();
}

// The CLI is part of this source tree. An extracted archive has no Git metadata.
try {
  await access(join(rootDir, "apps/orvlet-cli/package.json"));
} catch (cause) {
  throw new Error("Incomplete Orvlet sources. Check that apps/orvlet-cli/package.json is present and readable.", { cause });
}

runPnpm(withRemoteAssets ? ["install", "--config.confirmModulesPurge=false"] : ["install"]);

// A cached dependency installation can report success with an incomplete Electron bundle.
if (!process.env.ELECTRON_SKIP_BINARY_DOWNLOAD && !process.env.ELECTRON_OVERRIDE_DIST_PATH) {
  runCommand(process.execPath, [join(scriptDir, "ensure-electron-binary.mjs")], {
    cwd: rootDir,
    env: process.env,
  });
}

runPnpm(["prepare:desktop-runtime"], {
  env: withRemoteAssets
    ? {}
    : {
        // Preparing the remote asset release repacks every platform component and makes a normal
        // bootstrap slow, so it is skipped by default; use bootstrap:with-remote for remote workspaces.
        ORVLET_SKIP_REMOTE_ASSETS: "1",
      },
});

if (withRemoteAssets) {
  runBootstrapWithRemoteBuild();
} else {
  runPnpm(["run", "build:bootstrap"]);
}
