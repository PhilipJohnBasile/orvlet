#!/usr/bin/env node

// Builds the Orvlet cosine top-k helper (specs/native-cosine-topk-row2836.md): a persistent stdio process that scores
// stored vectors with Accelerate or a Metal compute kernel. macOS only. Without a Swift toolchain the helper is not built
// and callers use the JavaScript loop.

import { access, mkdir } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand } from "../../../scripts/spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const nativeDir = join(desktopRoot, "native", "cosine-topk");
const sources = ["Protocol.swift", "Compute.swift", "main.swift"].map((name) => join(nativeDir, name));
const outputDir = join(desktopRoot, "resources", "cosine-topk");
const outputPath = join(outputDir, "orvlet-cosine-topk");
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
    console.log("[cosine-topk] skipped: the helper is macOS only");
    return;
  }
  const swiftc = await resolveSwiftc();
  if (!swiftc) {
    console.log("[cosine-topk] skipped: no Swift toolchain (install Xcode command line tools)");
    return;
  }
  await mkdir(outputDir, { recursive: true });
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  const started = Date.now();
  runCommand(swiftc, ["-O", "-target", `${arch}-apple-macos${minimumMacOS}`, ...sources, "-o", outputPath], { stdio: "inherit" });
  console.log(`[cosine-topk] built ${outputPath} in ${Date.now() - started}ms`);
}

await main();
