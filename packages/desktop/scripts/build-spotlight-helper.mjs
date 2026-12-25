#!/usr/bin/env node

// Builds the Orvlet Spotlight helper (specs/shortcuts-and-spotlight.md): one request per run that
// indexes or removes recent task titles in Core Spotlight. It embeds an Info.plist whose bundle
// identifier is the app's, so Spotlight files the items under Orvlet and opening one continues in
// the app. macOS only. Without a Swift toolchain the helper is not built and Settings says Spotlight
// is not available in this installation.

import { access, mkdir, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";
import { resolveDesktopProductIdentity } from "./desktop-product-identity.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const nativeDir = join(desktopRoot, "native", "spotlight");
const sources = [join(nativeDir, "Protocol.swift"), join(nativeDir, "main.swift")];
const outputDir = join(desktopRoot, "resources", "spotlight");
const outputPath = join(outputDir, "orvlet-spotlight");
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

function escapeXml(value) {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

async function main() {
  if (process.platform !== "darwin") {
    console.log("[spotlight] skipped: the Spotlight helper is macOS only");
    return;
  }
  const swiftc = await resolveSwiftc();
  if (!swiftc) {
    console.log("[spotlight] skipped: no Swift toolchain (install Xcode command line tools)");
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
  <string>${escapeXml(identity.appId)}</string>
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
      ...sources,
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
  console.log(`[spotlight] built ${outputPath} in ${Date.now() - started}ms (${identity.appId})`);
}

await main();
