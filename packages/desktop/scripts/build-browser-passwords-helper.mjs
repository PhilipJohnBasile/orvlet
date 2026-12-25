#!/usr/bin/env node

// Compiles the saved-password source of the browser credential fill
// (specs/browser-credential-fill-v153-row1376.md, "Saved passwords"). Copied into the app bundle by
// electron-builder; when it is absent Main reports saved passwords unavailable.
import { access, mkdir, rm } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const source = join(desktopRoot, "native", "browser-passwords", "main.swift");
const outputDir = join(desktopRoot, "resources", "browser-passwords");
const outputPath = join(outputDir, "orvlet-browser-passwords");
const minimumMacOS = "12.0";

async function executable(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function swiftCompiler() {
  if (await executable("/usr/bin/swiftc")) return "/usr/bin/swiftc";
  try {
    const resolved = String(runCommand("xcrun", ["-f", "swiftc"], { stdio: "pipe" }).stdout ?? "").trim();
    return resolved && (await executable(resolved)) ? resolved : null;
  } catch {
    return null;
  }
}

async function main() {
  await mkdir(outputDir, { recursive: true });
  if (process.platform !== "darwin") {
    await rm(outputPath, { force: true });
    console.log("[browser-passwords] skipped: the Keychain helper is macOS only");
    return;
  }
  const swiftc = await swiftCompiler();
  if (!swiftc) {
    await rm(outputPath, { force: true });
    console.log("[browser-passwords] skipped: no Swift toolchain (install Xcode command line tools)");
    return;
  }
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  const started = Date.now();
  runCommand(
    swiftc,
    ["-O", "-target", `${arch}-apple-macos${minimumMacOS}`, source, "-framework", "Security", "-framework", "LocalAuthentication", "-o", outputPath],
    { stdio: "inherit" },
  );
  console.log(`[browser-passwords] built ${outputPath} in ${Date.now() - started}ms (${arch}, macOS ${minimumMacOS} target)`);
}

await main();
