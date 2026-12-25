#!/usr/bin/env node

// Builds the device-owner authentication helper for the app lock
// (specs/desktop-app-lock-v153-row-1025.md): LocalAuthentication's deviceOwnerAuthentication policy,
// so Orvlet unlocks with Touch ID or the Mac login password. macOS only. Without a Swift toolchain
// the helper is not built and the app lock falls back to Electron's Touch ID prompt.

import { access, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const sourceDir = join(desktopRoot, "native", "device-owner-auth");
const outputDir = join(desktopRoot, "resources", "device-owner-auth");
const outputPath = join(outputDir, "orvlet-device-owner-auth");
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
    console.log("[device-owner-auth] skipped: the LocalAuthentication helper is macOS only");
    return;
  }
  const swiftc = await resolveSwiftc();
  if (!swiftc) {
    console.log("[device-owner-auth] skipped: no Swift toolchain (install Xcode command line tools)");
    return;
  }
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  await mkdir(outputDir, { recursive: true });
  const started = Date.now();
  runCommand(
    swiftc,
    ["-O", "-target", `${arch}-apple-macos${minimumMacOS}`, "-framework", "LocalAuthentication", ...["main.swift", "DeviceOwnerPolicy.swift", "SecureEnclaveOperations.swift"].map((file) => join(sourceDir, file)), "-o", outputPath],
    { stdio: "inherit" },
  );
  console.log(`[device-owner-auth] built ${outputPath} in ${Date.now() - started}ms (${arch})`);
}

await main();
