#!/usr/bin/env node
// Build the first-party search helper outside the signing exclusion for the JavaScript agent.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { getTargetPlatform } from "./target-platform.mjs";

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const target = getTargetPlatform();
const source = join(root, "native", "orvlet-search", "orvlet_search.mm");
const directory = join(root, "bundled-tools", target.key, "orvlet-search");
const output = join(directory, "orvlet-search");
const temporary = output + "." + randomUUID();

await mkdir(directory, { recursive: true });
try {
  await run("/usr/bin/xcrun", [
    "--sdk", "macosx", "clang++", "-target", target.arch + "-apple-macos27.0",
    "-O3", "-std=c++20", "-fobjc-arc", "-Wall", "-Wextra", "-framework", "Foundation",
    source, "-o", temporary,
  ], { timeout: 120_000 });
  const { stdout } = await run("/usr/bin/otool", ["-L", temporary], { timeout: 10_000 });
  const libraries = stdout.trimEnd().split("\n").slice(1).map((line) => line.trim());
  if (!libraries.length || libraries.some((line) => !line.startsWith("/System/Library/") && !line.startsWith("/usr/lib/"))) {
    throw new Error("orvlet-search must link only to macOS system libraries");
  }
  await rename(temporary, output);
  console.log("Built " + output);
} finally {
  await rm(temporary, { force: true });
}
