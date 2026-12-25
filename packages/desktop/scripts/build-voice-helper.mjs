#!/usr/bin/env node

// Builds the Orvlet voice helper: a small native process that captures the microphone and runs
// Apple's on-device speech recognition for dictation in the composer and Quick Entry. See
// specs/voice-input.md.
//
// macOS only. Without a Swift toolchain the helper is simply not built, and the desktop app
// reports voice input as unavailable rather than pretending it works.

import { access, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const nativeDir = join(desktopRoot, "native", "voice");
const sources = [join(nativeDir, "Protocol.swift"), join(nativeDir, "MeetingCapture.swift"), join(nativeDir, "main.swift")];
const outputDir = join(desktopRoot, "resources", "voice");
const outputPath = join(outputDir, "orvlet-voice");
/** SFSpeechRecognizer on-device dictation with punctuation needs macOS 14; SpeechAnalyzer is used from macOS 26 at runtime. */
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
    console.log("[voice] skipped: the voice helper is macOS only");
    return;
  }
  const swiftc = await resolveSwiftc();
  if (!swiftc) {
    console.log("[voice] skipped: no Swift toolchain (install Xcode command line tools)");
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
    `[voice] built ${outputPath} in ${Date.now() - started}ms (${arch}, macOS ${minimumMacOS} target)`,
  );
}

await main();
