#!/usr/bin/env node

import { constants, existsSync, rmSync } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import process from "node:process";
import {
  resolveNativeSearchBuildPlan,
  resolveNativeSearchReleasePlan,
} from "../../../scripts/native-search-tools-config.mjs";
import { verifyBuiltNativeSearchTools } from "../../../scripts/native-search-tools-verify.mjs";
import { runCommand } from "../../../scripts/spawn-command.mjs";
import { getTargetPlatform } from "./target-platform.mjs";

const desktopRoot = resolve(import.meta.dirname, "..");
const target = getTargetPlatform();
const bundledToolsRoot = join(desktopRoot, "bundled-tools", target.key);
const pnpmCommand = "pnpm";
const nativeSearchReleasePlan = resolveNativeSearchReleasePlan({
  platform: target.os,
  arch: target.arch,
});
const nativeSearchBuildPlan = nativeSearchReleasePlan.enabled
  ? resolveNativeSearchBuildPlan({
      platform: target.os,
      arch: target.arch,
      outputDir: bundledToolsRoot,
    })
  : undefined;

async function isNativeSearchReady() {
  if (!nativeSearchBuildPlan) return true;
  const requiredPaths = nativeSearchReleasePlan.runtimeToolIds.map(
    (toolId) => nativeSearchBuildPlan.binaries[toolId],
  );
  if (requiredPaths.some((binaryPath) => !binaryPath || !existsSync(binaryPath))) {
    return false;
  }

  const helper = join(bundledToolsRoot, "orvlet-search", "orvlet-search");
  try {
    const built = await lstat(helper);
    const source = await lstat(join(desktopRoot, "native", "orvlet-search", "orvlet_search.mm"));
    if (!built.isFile() || built.mtimeMs < source.mtimeMs) return false;
    await access(helper, constants.X_OK);
  } catch {
    return false;
  }

  try {
    verifyBuiltNativeSearchTools({
      bfsPath: nativeSearchBuildPlan.bfsPath,
      rgPath: nativeSearchBuildPlan.rgPath,
      ugrepPath: nativeSearchBuildPlan.ugrepPath,
      platform: nativeSearchBuildPlan.platform,
      arch: nativeSearchBuildPlan.arch,
    });
    return true;
  } catch (error) {
    // The native sidecar must not enter Git; after switching branches it may leave version, architecture or ABI artifacts stale.
    // Re-run the formal verifier to confirm readiness, so that only the old artifacts on the path are not used for continued operation.
    console.warn(
      `[ensure-local-runtime-assets] embedded search validation failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    // ABI or functional contract scalability fails to clean up the product, ensure the next time prepare Replacement from the warehouse archive.
    for (const binaryPath of requiredPaths) {
      rmSync(binaryPath, { force: true });
    }
    return false;
  }
}

const REQUIRED_LOCAL_RUNTIME_ASSETS = nativeSearchReleasePlan.enabled
  ? [
      {
        label: "embedded search",
        script: "prepare:native-search",
        isReady: isNativeSearchReady,
      },
    ]
  : [];

// Development loads these helpers from Resources. Rebuild them so branch changes cannot leave
// an older authentication protocol selected simply because an executable already exists.
if (target.os === "darwin") {
  for (const script of ["prepare:device-owner-auth", "prepare:mac-desktop-integration"]) {
    runCommand(pnpmCommand, [script], { cwd: desktopRoot, env: process.env });
  }
}

const missingAssets = [];
for (const asset of REQUIRED_LOCAL_RUNTIME_ASSETS) {
  if (!(await asset.isReady())) {
    missingAssets.push(asset);
  }
}

if (missingAssets.length === 0) {
  console.log(`[ensure-local-runtime-assets] all local runtime assets are ready for ${target.key}`);
  process.exit(0);
}

// Development needs to be Electron Located missing locations before launch sidecar/helper, Not to wait until it is actually used.
// Agent bundle by followed build-desktop-agent-cli Construction and development resolver Priority use workspace dist,
// Not within the scope of self-examination.
for (const asset of missingAssets) {
  console.log(
    `[ensure-local-runtime-assets] preparing ${asset.label} because local runtime asset is missing or incomplete`,
  );
  runCommand(pnpmCommand, [asset.script], {
    cwd: desktopRoot,
    env: process.env,
  });
}
