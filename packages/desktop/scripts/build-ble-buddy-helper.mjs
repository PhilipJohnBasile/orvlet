#!/usr/bin/env node

// Builds the Orvlet hardware buddy helper: a CoreBluetooth central that connects to one Orvlet
// Buddy device the user picked, writes the agent status and forwards its button presses. See
// specs/ble-hardware-buddy.md. macOS only; without a Swift toolchain the helper is not built and
// Settings says the buddy is unavailable.

import { access, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const nativeDir = join(desktopRoot, "native", "ble-buddy");
const sources = ["BuddyProtocol.swift", "main.swift"].map((file) => join(nativeDir, file));
const outputDir = join(desktopRoot, "resources", "ble-buddy");
const outputPath = join(outputDir, "orvlet-ble-buddy");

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
    console.log("[ble-buddy] skipped: the hardware buddy helper is macOS only");
    return;
  }
  if (!(await isExecutable("/usr/bin/swiftc"))) {
    console.log("[ble-buddy] skipped: no Swift toolchain (install Xcode command line tools)");
    return;
  }
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  await mkdir(outputDir, { recursive: true });
  runCommand("/usr/bin/swiftc", ["-O", "-target", `${arch}-apple-macos14.0`, ...sources, "-o", outputPath], {
    stdio: "inherit",
  });
  console.log(`[ble-buddy] built ${outputPath}`);
}

await main();
