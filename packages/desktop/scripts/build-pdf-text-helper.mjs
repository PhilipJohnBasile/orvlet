#!/usr/bin/env node

// Builds the Orvlet PDF text helper: extracts PDF text page by page with PDFKit, and
// recognizes pages without a text layer with Vision, for knowledge collections.
// See specs/knowledge-collections.md, "PDF text extraction".
//
// macOS only. Without a Swift toolchain the helper is simply not built, and the desktop app
// skips PDFs with "PDF text extraction is not available" rather than pretending it works.

import { access, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const nativeDir = join(desktopRoot, "native", "pdf-text");
const sources = [
  join(nativeDir, "main.swift"),
  join(nativeDir, "DocumentVision.swift"),
  join(nativeDir, "CameraCapture.swift"),
  join(nativeDir, "ScanToPdf.swift"),
  join(nativeDir, "VideoFrames.swift"),
];
const outputDir = join(desktopRoot, "resources", "pdf-text");
const outputPath = join(outputDir, "orvlet-pdf-text");
/** Matches the other helpers; Vision's newer text recognition API is used from macOS 15 on. */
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
    console.log("[pdf-text] skipped: the PDF text helper is macOS only");
    return;
  }
  const swiftc = await resolveSwiftc();
  if (!swiftc) {
    console.log("[pdf-text] skipped: no Swift toolchain (install Xcode command line tools)");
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
    `[pdf-text] built ${outputPath} in ${Date.now() - started}ms (${arch}, macOS ${minimumMacOS} target)`,
  );
}

await main();
