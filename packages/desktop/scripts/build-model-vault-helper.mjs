#!/usr/bin/env node

// Builds the encrypted model vault helper (specs/encrypted-model-vaults.md) from the Swift package in
// native/model-vault and copies ONLY the production `orvlet-model-vault` executable into
// resources/model-vault. The package's `orvlet-model-vault-testkit` (no user presence) is never copied.
// macOS only. Without a Swift toolchain the helper is not built and Settings says vaults are unavailable.

import { access, chmod, copyFile, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const packageDir = join(desktopRoot, "native", "model-vault");
const outputDir = join(desktopRoot, "resources", "model-vault");
const outputPath = join(outputDir, "orvlet-model-vault");

async function isExecutable(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  if (process.platform !== "darwin") {
    console.log("[model-vault] skipped: encrypted model vaults are macOS only");
    return;
  }
  if (!(await isExecutable("/usr/bin/swift"))) {
    console.log("[model-vault] skipped: no Swift toolchain (install Xcode command line tools)");
    return;
  }
  const started = Date.now();
  // Omit the linker debug map, which contains absolute paths to local object files.
  const common = ["--package-path", packageDir, "-c", "release", "-Xlinker", "-S"];
  runCommand("/usr/bin/swift", ["build", ...common, "--product", "orvlet-model-vault"], { stdio: "inherit" });
  const binDir = String(runCommand("/usr/bin/swift", ["build", ...common, "--show-bin-path"], { stdio: "pipe" }).stdout ?? "").trim();
  await mkdir(outputDir, { recursive: true });
  await copyFile(join(binDir, "orvlet-model-vault"), outputPath);
  await chmod(outputPath, 0o755);
  console.log(`[model-vault] built ${outputPath} in ${Date.now() - started}ms`);
}

await main();
