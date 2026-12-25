#!/usr/bin/env node

// Builds the local iOS Simulator viewer helper. It uses public ScreenCaptureKit and CoreGraphics
// APIs only; it has no network, package or credential dependencies.

import { access, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import { execFileSync } from "node:child_process";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const nativeDir = join(desktopRoot, "native", "ios-simulator-viewer");
const sources = [join(nativeDir, "Protocol.swift"), join(nativeDir, "WindowMatching.swift"), join(nativeDir, "AccessibilityGeometry.swift"), join(nativeDir, "main.swift")];
const outputDir = join(desktopRoot, "resources", "ios-simulator-viewer");
const outputPath = join(outputDir, "orvlet-ios-simulator-viewer");
const minimumMacOS = "14.0";

async function executable(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveSwiftc() {
  const candidates = ["/usr/bin/swiftc"];
  if (process.env.DEVELOPER_DIR) candidates.push(join(process.env.DEVELOPER_DIR, "usr", "bin", "swiftc"));
  try {
    const selected = execFileSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8", timeout: 2_000 }).trim();
    if (selected) candidates.push(join(selected, "usr", "bin", "swiftc"));
  } catch {
    // No selected developer directory; do not run xcrun or trigger first-launch setup.
  }
  candidates.push("/Library/Developer/CommandLineTools/usr/bin/swiftc");
  for (const candidate of candidates) if (await executable(candidate)) return candidate;
  return null;
}

async function main() {
  if (process.platform !== "darwin") {
    console.log("[ios-simulator-viewer] skipped: macOS only");
    return;
  }
  const swiftc = await resolveSwiftc();
  if (!swiftc) {
    console.log("[ios-simulator-viewer] skipped: no existing Swift toolchain");
    return;
  }
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  await mkdir(outputDir, { recursive: true });
  const started = Date.now();
  runCommand(
    swiftc,
    ["-O", "-target", arch + "-apple-macos" + minimumMacOS, ...sources, "-o", outputPath],
    { stdio: "inherit" },
  );
  console.log("[ios-simulator-viewer] built " + outputPath + " in " + (Date.now() - started) + "ms (" + arch + ", macOS " + minimumMacOS + ")");
}

await main();
