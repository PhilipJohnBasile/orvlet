#!/usr/bin/env node

// Builds the Orvlet app lock helper (specs/desktop-app-lock-v153-row-1025.md, "Authentication"): it
// asks macOS LocalAuthentication for Touch ID or the Mac password before Main unlocks the app. It
// embeds an Info.plist naming the product so the macOS sheet names Orvlet. macOS only. Without a
// Swift toolchain the helper is not built and the app lock falls back to Electron's Touch ID prompt.

import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";
import { resolveDesktopProductIdentity } from "./desktop-product-identity.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const source = join(desktopRoot, "native", "app-lock", "main.swift");
const outputDir = join(desktopRoot, "resources", "app-lock");
const outputPath = join(outputDir, "orvlet-app-lock");
const minimumMacOS = "12.0";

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

function escapeXml(value) {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

async function main() {
  if (process.platform !== "darwin") {
    console.log("[app-lock] skipped: the app lock helper is macOS only");
    return;
  }
  const swiftc = await resolveSwiftc();
  if (!swiftc) {
    await rm(outputPath, { force: true });
    console.log("[app-lock] skipped: no Swift toolchain (install Xcode command line tools); Touch ID through Electron only");
    return;
  }
  const identity = resolveDesktopProductIdentity(process.env);
  await mkdir(outputDir, { recursive: true });
  const plistPath = join(outputDir, "Info.plist.embedded");
  await writeFile(
    plistPath,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${escapeXml(`${identity.appId}.app-lock`)}</string>
  <key>CFBundleName</key>
  <string>${escapeXml(identity.productName)}</string>
</dict>
</plist>
`,
  );
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  const started = Date.now();
  runCommand(
    swiftc,
    [
      "-O",
      "-target",
      `${arch}-apple-macos${minimumMacOS}`,
      source,
      join(desktopRoot, "native", "device-owner-auth", "DeviceOwnerPolicy.swift"),
      "-framework",
      "LocalAuthentication",
      "-Xlinker",
      "-sectcreate",
      "-Xlinker",
      "__TEXT",
      "-Xlinker",
      "__info_plist",
      "-Xlinker",
      plistPath,
      "-o",
      outputPath,
    ],
    { stdio: "inherit" },
  );
  console.log(`[app-lock] built ${outputPath} in ${Date.now() - started}ms (${arch}, macOS ${minimumMacOS} target)`);
}

await main();
