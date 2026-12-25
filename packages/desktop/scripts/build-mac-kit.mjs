#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Builds the consolidated non-TCC macOS helper (`orvlet-mac-kit`,
// specs/macos-native-helper-consolidation.md) in release mode with dead-stripping, strips local
// symbols (`strip -x`), verifies `minos 15.0` and Apple-only system library linkage via `otool`,
// and stages the binary into `packages/desktop/resources/mac-kit/orvlet-mac-kit`.
// Compiled binaries are never committed to Git.

import { access, chmod, copyFile, mkdir, rm, stat } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand, runCommandAndReadStdout } from "../../../scripts/spawn-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(scriptDir, "..");
const packageDir = join(desktopRoot, "native", "mac-kit");
const outputDir = join(desktopRoot, "resources", "mac-kit");
const outputPath = join(outputDir, "orvlet-mac-kit");
const EXPECTED_MINOS = "15.0";

async function isExecutable(targetPath) {
  try {
    await access(targetPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function extractMinOSVersions(otoolLoadOutput) {
  const matches = [...otoolLoadOutput.matchAll(/^\s*minos\s+(\S+)\s*$/gmu)];
  return matches.map((match) => match[1]);
}

export function extractLinkedLibraries(otoolLibsOutput) {
  const lines = otoolLibsOutput.split("\n").slice(1);
  const libraries = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const pathMatch = /^(.+?)\s+\(compatibility version /u.exec(trimmed);
    libraries.push(pathMatch ? pathMatch[1] : trimmed.split(/\s+/u)[0]);
  }
  return libraries;
}

export function isAppleSystemLibrary(libraryPath) {
  return libraryPath.startsWith("/System/Library/") || libraryPath.startsWith("/usr/lib/");
}

function verifyBinaryMetadata(binaryPath) {
  const loadCommands = runCommandAndReadStdout("/usr/bin/otool", ["-l", binaryPath]);
  const minosVersions = extractMinOSVersions(loadCommands);
  if (!minosVersions.includes(EXPECTED_MINOS)) {
    throw new Error(
      `[mac-kit] expected otool -l to report minos ${EXPECTED_MINOS}, found: ${minosVersions.join(", ") || "none"}`,
    );
  }

  const libsOutput = runCommandAndReadStdout("/usr/bin/otool", ["-L", binaryPath]);
  const libraries = extractLinkedLibraries(libsOutput);
  if (libraries.length === 0) {
    throw new Error("[mac-kit] otool -L reported zero linked libraries");
  }
  const nonApple = libraries.filter((lib) => !isAppleSystemLibrary(lib));
  if (nonApple.length > 0) {
    throw new Error(`[mac-kit] refused non-Apple dynamic library linkage: ${nonApple.join(", ")}`);
  }

  return { minos: EXPECTED_MINOS, libraries };
}

async function main() {
  if (process.platform !== "darwin") {
    console.log("[mac-kit] skipped: orvlet-mac-kit is macOS only");
    return;
  }
  if (!(await isExecutable("/usr/bin/swift"))) {
    await rm(outputPath, { force: true });
    console.log("[mac-kit] skipped: no Swift toolchain (install Xcode command line tools)");
    return;
  }

  const started = Date.now();
  const buildArgs = [
    "build",
    "--package-path",
    packageDir,
    "-c",
    "release",
    "--product",
    "orvlet-mac-kit",
    "-Xlinker",
    "-dead_strip",
  ];
  runCommand("/usr/bin/swift", buildArgs, { stdio: "inherit" });

  const binDir = runCommandAndReadStdout("/usr/bin/swift", [
    "build",
    "--package-path",
    packageDir,
    "-c",
    "release",
    "--show-bin-path",
  ]).trim();
  const builtBinary = join(binDir, "orvlet-mac-kit");

  await mkdir(outputDir, { recursive: true });
  await copyFile(builtBinary, outputPath);
  await chmod(outputPath, 0o755);

  runCommand("/usr/bin/strip", ["-x", outputPath], { stdio: "inherit" });

  const metadata = verifyBinaryMetadata(outputPath);
  const info = await stat(outputPath);
  const sizeKiB = (info.size / 1024).toFixed(1);

  console.log(
    `[mac-kit] built ${outputPath} (${info.size} bytes / ${sizeKiB} KiB, minos ${metadata.minos}, ${metadata.libraries.length} Apple system libraries) in ${Date.now() - started}ms`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
