#!/usr/bin/env node

// Builds the Orvlet Computer Use helper: a small native process that reads the Accessibility tree,
// captures single windows with ScreenCaptureKit and posts mouse and keyboard events for the
// built-in Computer Use tools. See specs/computer-use.md.
//
// macOS only. Without a Swift toolchain the helper is simply not built, and the desktop app
// reports Computer Use as unavailable rather than pretending it works.

import { access, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const nativeDir = join(desktopRoot, "native", "computer-use");
const sources = ["Protocol.swift", "TextRecognition.swift", "ElementActions.swift", "main.swift"].map((name) => join(nativeDir, name));
const outputDir = join(desktopRoot, "resources", "computer-use");
const outputPath = join(outputDir, "orvlet-computer-use");
/** ScreenCaptureKit's single-window screenshot API needs macOS 14. */
const minimumMacOS = "14.0";

async function isExecutable(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveSwiftc() {
  if (await isExecutable("/usr/bin/swiftc")) return "/usr/bin/swiftc";
  try {
    const result = runCommand("xcrun", ["-f", "swiftc"], { stdio: "pipe" });
    const resolved = String(result.stdout ?? "").trim();
    return resolved && (await isExecutable(resolved)) ? resolved : null;
  } catch {
    return null;
  }
}

async function main() {
  if (process.platform !== "darwin") {
    console.log("[computer-use] skipped: the Computer Use helper is macOS only");
    return;
  }
  const swiftc = await resolveSwiftc();
  if (!swiftc) {
    console.log("[computer-use] skipped: no Swift toolchain (install Xcode command line tools)");
    return;
  }
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  await mkdir(outputDir, { recursive: true });
  const started = Date.now();
  runCommand(
    swiftc,
    ["-O", "-target", `${arch}-apple-macos${minimumMacOS}`, ...sources, "-o", outputPath],
    { stdio: "inherit" },
  );
  console.log(
    `[computer-use] built ${outputPath} in ${Date.now() - started}ms (${arch}, macOS ${minimumMacOS} target)`,
  );
}

await main();
