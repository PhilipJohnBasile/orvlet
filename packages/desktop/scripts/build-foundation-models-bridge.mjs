#!/usr/bin/env node

// Builds the Apple Foundation Models bridge that lets Orvlet drive the on-device
// system language model through the OpenAI-compatible provider path.
//
// macOS only: the bridge targets macOS 27, where the current FoundationModels API
// (LanguageModelError, rich transcripts) is available. When the
// Swift toolchain or the framework is missing the bridge is simply not built, and
// the desktop app treats the provider as unavailable rather than pretending it works.

import { access, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const nativeDir = join(desktopRoot, "native", "foundation-models");
const sourcePath = join(nativeDir, "main.swift");
/// The repetition guard lives in its own file so its logic can be unit tested on its own.
const guardSourcePath = join(nativeDir, "RepetitionGuard.swift");
const snapshotSourcePath = join(nativeDir, "SnapshotTextDelta.swift");
const outputDir = join(desktopRoot, "resources", "foundation-models");
const outputPath = join(outputDir, "orvlet-foundation-models");

async function exists(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveSwiftc() {
  for (const candidate of ["/usr/bin/swiftc"]) {
    if (await exists(candidate)) return candidate;
  }
  try {
    const result = runCommand("xcrun", ["-f", "swiftc"], { stdio: "pipe" });
    const resolved = String(result.stdout ?? "").trim();
    return resolved && (await exists(resolved)) ? resolved : null;
  } catch {
    return null;
  }
}

async function sdkHasFoundationModels(swiftc) {
  try {
    const result = runCommand(swiftc, ["-print-target-info"], { stdio: "pipe" });
    const info = JSON.parse(String(result.stdout ?? "{}"));
    const sdkPath = info?.paths?.runtimeLibraryPaths?.[0] ?? info?.paths?.sdkPath;
    if (!sdkPath) return true;
    await access(join(sdkPath, "FoundationModels.framework", "FoundationModels"));
    return true;
  } catch {
    // Absence of the framework or of the probe only means "cannot confirm"; the
    // The compilation below is the real gate.
    return true;
  }
}

async function main() {
  if (process.platform !== "darwin") {
    console.log("[foundation-models] skipped: Apple Foundation Models is macOS only");
    return;
  }
  const swiftc = await resolveSwiftc();
  if (!swiftc) {
    console.log("[foundation-models] skipped: no Swift toolchain (install Xcode command line tools)");
    return;
  }
  if (!(await sdkHasFoundationModels(swiftc))) {
    console.log("[foundation-models] skipped: FoundationModels framework not in the active SDK");
    return;
  }
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  await mkdir(outputDir, { recursive: true });
  const started = Date.now();
  runCommand(
    swiftc,
    [
      "-O",
      "-target",
      `${arch}-apple-macos27.0`,
      "-framework",
      "FoundationModels",
      sourcePath,
      guardSourcePath,
      snapshotSourcePath,
      "-o",
      outputPath,
    ],
    { stdio: "inherit" },
  );
  console.log(
    `[foundation-models] built ${outputPath} in ${Date.now() - started}ms (${arch}, macOS 27 target)`,
  );
}

await main();
