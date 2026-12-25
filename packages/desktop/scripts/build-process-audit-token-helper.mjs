#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The release has no koffi binding. A missing helper would silently disable recovery after a crash.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { getTargetPlatform } from "./target-platform.mjs";

const exec = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const resource = join("process-audit-token", "orvlet-process-audit-token");
const staged = join(root, "resources", resource);

async function readExecutable(path) {
  if (!(await lstat(path)).isFile()) throw new Error("The process audit-token helper must be a regular file.");
  await access(path, constants.X_OK);
  return readFile(path);
}

/** Called after copying resources and before code signing changes the Mach-O bytes. */
export async function assertPackagedProcessAuditTokenHelper(resourcesDir, source = staged) {
  const [expected, actual] = await Promise.all([
    readExecutable(source),
    readExecutable(join(resourcesDir, resource)),
  ]);
  if (!expected.length || !expected.equals(actual)) {
    throw new Error("The packaged process audit-token helper differs from the staged executable.");
  }
}

if (import.meta.main) {
  const { arch } = getTargetPlatform();
  const source = join(root, "native", "process-audit-token", "main.c");
  await mkdir(dirname(staged), { recursive: true });
  const temp = staged + "." + randomUUID();
  try {
    await exec("/usr/bin/xcrun", [
      "--sdk", "macosx", "clang", "-O2", "-Wall", "-Wextra", "-Werror",
      "-target", arch + "-apple-macos12.0", source, "-o", temp,
    ], { timeout: 60_000 });
    await rename(temp, staged);
    console.log("[process-audit-token] built " + resource + " for " + arch);
  } finally {
    await rm(temp, { force: true });
  }
}
