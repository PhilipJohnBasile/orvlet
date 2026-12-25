#!/usr/bin/env node

// Builds the Secure Enclave SSH key helper (specs/ssh-agent-secure-enclave-v153-row-1155.md) from the
// Swift package in native/ssh-secure-enclave and copies ONLY the production
// `orvlet-ssh-secure-enclave` executable into resources/ssh-secure-enclave, which electron-builder
// ships and signs. The package's `orvlet-ssh-secure-enclave-testkit` (no Touch ID) is never copied.
// macOS on Apple silicon only. Without a Swift toolchain the helper is not built and Settings says
// Secure Enclave keys are unavailable.

import { access, chmod, copyFile, mkdir, rm } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const packageDir = join(desktopRoot, "native", "ssh-secure-enclave");
const outputDir = join(desktopRoot, "resources", "ssh-secure-enclave");
const outputPath = join(outputDir, "orvlet-ssh-secure-enclave");

async function isExecutable(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    await rm(outputPath, { force: true });
    console.log("[ssh-secure-enclave] skipped: Secure Enclave SSH keys are built for macOS on Apple silicon only");
    return;
  }
  if (!(await isExecutable("/usr/bin/swift"))) {
    await rm(outputPath, { force: true });
    console.log("[ssh-secure-enclave] skipped: no Swift toolchain (install Xcode command line tools)");
    return;
  }
  const started = Date.now();
  // Omit the linker debug map, which contains absolute paths to local object files.
  const common = ["--package-path", packageDir, "-c", "release", "-Xlinker", "-S"];
  runCommand("/usr/bin/swift", ["build", ...common, "--product", "orvlet-ssh-secure-enclave"], { stdio: "inherit" });
  const binDir = String(runCommand("/usr/bin/swift", ["build", ...common, "--show-bin-path"], { stdio: "pipe" }).stdout ?? "").trim();
  await mkdir(outputDir, { recursive: true });
  await copyFile(join(binDir, "orvlet-ssh-secure-enclave"), outputPath);
  await chmod(outputPath, 0o755);
  console.log(`[ssh-secure-enclave] built ${outputPath} in ${Date.now() - started}ms`);
}

await main();
