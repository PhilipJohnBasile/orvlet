import { resolve } from "node:path";
import process from "node:process";
import {
  NATIVE_SEARCH_DEPENDENCIES_DIR,
  resolveNativeSearchBuildPlan,
  resolveNativeSearchPrebuiltPlan,
} from "./native-search-tools-config.mjs";

export const LEGACY_REMOTE_RIPGREP_VERSION = "v13.0.0-10";

export const LEGACY_REMOTE_RIPGREP_ARCHIVE_SHA256_BY_TARGET = Object.freeze({
  "darwin-arm64": "de44338ca53677968bdd7403ddc1cf9c735e708f7b63e3b34367f9411010a7db",
  "linux-arm64": "705fc9bcd14baa18bd4dda8fe0651bff440fc0fb934fcdb8e745a85efd7b2afa",
  "linux-x64": "ef820a62c1d6fdc396646762ff0f0e47e127947073ed8b5aa4ceea8b61cb1659",
});

export function resolveRemoteNativeSearchPrebuiltPlan({
  platform = process.platform,
  arch = process.arch,
  outputDir,
  dependenciesDir = NATIVE_SEARCH_DEPENDENCIES_DIR,
} = {}) {
  const buildPlan = resolveNativeSearchBuildPlan({ platform, arch, outputDir });
  if (buildPlan.platform === "linux") {
    return resolveNativeSearchPrebuiltPlan({ platform, arch, outputDir, dependenciesDir });
  }
  if (buildPlan.platform !== "darwin" || buildPlan.arch !== "arm64") {
    throw new Error(`unsupported remote native search target ${buildPlan.platformKey}`);
  }

  // macOS remote retains rg13 (Apple Silicon arm64 only); Desktop and SEA use the default rg14 plan.
  const release = LEGACY_REMOTE_RIPGREP_VERSION;
  const archiveTarget = "aarch64-apple-darwin.tar.gz";
  const releaseFileName = `ripgrep-${release}-${archiveTarget}`;
  return {
    platform: buildPlan.platform,
    arch: buildPlan.arch,
    platformKey: buildPlan.platformKey,
    outputDir: buildPlan.outputDir,
    runtimeToolIds: ["ripgrep"],
    producerOutputIds: [],
    binaries: { ripgrep: buildPlan.rgPath },
    rgPath: buildPlan.rgPath,
    artifacts: [
      {
        toolId: "ripgrep",
        version: "13.0.0",
        release,
        releaseFileName,
        archiveExt: "tar.gz",
        archiveSha256: LEGACY_REMOTE_RIPGREP_ARCHIVE_SHA256_BY_TARGET[buildPlan.platformKey],
        binaryName: "rg",
        binaryPath: buildPlan.rgPath,
        archivePath: resolve(dependenciesDir, `ripgrep-${release}`, releaseFileName),
        source: "official",
      },
    ],
  };
}
