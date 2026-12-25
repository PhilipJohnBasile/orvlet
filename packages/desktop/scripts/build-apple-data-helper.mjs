#!/usr/bin/env node

// Builds the Orvlet Apple data helper: a local stdio MCP server that reads Calendar events,
// Reminders and Contacts through EventKit and the Contacts framework, plus the `status` and
// `request` commands Main uses for macOS privacy prompts. See specs/apple-connectors.md.
//
// macOS only. Without a Swift toolchain the helper is simply not built, and the desktop app
// reports the connectors as unavailable rather than pretending they work.

import { access, copyFile, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const nativeDir = join(desktopRoot, "native", "apple-data");
const decoderLicense = join(nativeDir, "MessagesAttributedBodyDecoder-LICENSE.txt");
const sources = ["Protocol.swift", "AppleApps.swift", "MessagesStore.swift", "MessagesAttributedBodyDecoder.swift", "MeetingCalendars.swift", "main.swift"]
  .map((file) => join(nativeDir, file));
const outputDir = join(desktopRoot, "resources", "apple-data");
const outputPath = join(outputDir, "orvlet-apple-data");
const outputLicense = join(outputDir, "MessagesAttributedBodyDecoder-LICENSE.txt");
/** EventKit's full-access request APIs need macOS 14. */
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
    console.log("[apple-data] skipped: the Apple data helper is macOS only");
    return;
  }
  const swiftc = await resolveSwiftc();
  if (!swiftc) {
    console.log("[apple-data] skipped: no Swift toolchain (install Xcode command line tools)");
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
  await copyFile(decoderLicense, outputLicense);
  console.log(
    `[apple-data] built ${outputPath} in ${Date.now() - started}ms (${arch}, macOS ${minimumMacOS} target)`,
  );
}

await main();
