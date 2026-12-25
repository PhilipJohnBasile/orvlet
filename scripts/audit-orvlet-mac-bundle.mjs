#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// MAC-22: Pure-CPU OrvletMac.app bundle diet auditor reporting top-level resource weights,
// duplicate THIRD-PARTY-NOTICES.md files, sourcemaps, and build-only C/C++ source/header bloat.
import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BUILD_ONLY_RUNTIME_EXCLUDES = new Set([
  "nan",
  "node-addon-api",
  "buildcheck",
  "node-gyp",
]);

/**
 * Cross-OS runtime bundle diet filter (MAC-22 / #3441): prunes build-only C/C++ sources,
 * headers, debug PDB symbols (-55.3 MB on Windows node-pty), trampolines, non-target platform
 * prebuilds, tests, sourcemaps, and type declarations while preserving all target runtime code,
 * .node binaries, package manifests, and LICENSE/NOTICE files.
 */
export function shouldPruneStagedPackagePath(
  packageName,
  relativeParts,
  targetPlatform = "darwin-arm64",
) {
  if (!Array.isArray(relativeParts) || relativeParts.length === 0) return false;
  const fileName = relativeParts.at(-1) ?? "";
  if (/^(?:license|notice|copying)/iu.test(fileName)) return false;
  if (
    relativeParts.includes("node_modules") ||
    relativeParts.includes(".git") ||
    relativeParts.includes("obj.target") ||
    relativeParts.includes("__tests__") ||
    relativeParts.includes("test") ||
    relativeParts.includes("tests") ||
    relativeParts.includes("docs")
  ) {
    return true;
  }
  if (
    /\.(?:d\.[cm]?ts|map|pdb|cc|cpp|cxx|c|h|hpp|gyp|gypi|inc|o|obj|a|tsbuildinfo|mk)$/u.test(fileName) ||
    /\.(?:test|spec)\.[cm]?js$/u.test(fileName) ||
    /^(?:readme|changelog|history|contributing)\.md$/iu.test(fileName)
  ) {
    return true;
  }
  if (packageName === "playwright-core" && relativeParts[0] === "lib" && relativeParts[1] === "vite") {
    return true;
  }
  if (packageName === "node-forge" && relativeParts[0] === "dist") {
    return true;
  }
  if (packageName === "yaml" && relativeParts[0] === "browser") {
    return true;
  }
  if (
    packageName === "hono" &&
    relativeParts[0] === "dist" &&
    relativeParts[1] === "adapter" &&
    relativeParts.length > 2 &&
    new Set([
      "aws-lambda",
      "bun",
      "cloudflare-pages",
      "cloudflare-workers",
      "deno",
      "fastly",
      "lambda-edge",
      "netlify",
      "service-worker",
      "vercel",
    ]).has(relativeParts[2])
  ) {
    return true;
  }
  const koffiArch = targetPlatform === "win32-x64" ? "win32_x64" : "darwin_arm64";
  if (packageName === "koffi") {
    if (relativeParts[0] === "src" || relativeParts[0] === "vendor" || relativeParts[0] === "lib") {
      return true;
    }
    if (relativeParts[0] === "build" && relativeParts[1] === "koffi" && relativeParts.length > 2) {
      return relativeParts[2] !== koffiArch;
    }
  }
  if (packageName === "node-pty") {
    if (relativeParts[0] === "src" || relativeParts[0] === "deps" || relativeParts[0] === "bin") {
      return true;
    }
    if (!targetPlatform.startsWith("win32") && relativeParts[0] === "third_party" && relativeParts[1] === "conpty") {
      return true;
    }
    if (
      relativeParts[0] === "build" &&
      (fileName === "Makefile" || fileName === "binding.Makefile" || fileName === "gyp-mac-tool")
    ) {
      return true;
    }
    if (relativeParts[0] === "prebuilds" && relativeParts.length > 1) {
      return relativeParts[1] !== targetPlatform;
    }
  }
  if (packageName === "cpu-features" && relativeParts[0] === "deps") {
    return true;
  }
  return false;
}

export async function auditOrvletMacBundle(bundleDir) {
  const rootDir = resolve(bundleDir);
  let totalBytes = 0;
  let totalFiles = 0;
  const sections = new Map();
  const noticeFiles = [];
  const sourceMapFiles = [];
  const prunableFindings = [];

  async function walk(currentDir, relPrefix) {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(fullPath, relPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const info = await stat(fullPath);
      totalBytes += info.size;
      totalFiles += 1;

      const parts = relPath.split("/");
      const sectionKey =
        parts[0] === "Contents" && parts[1] === "Resources" && parts[2]
          ? `Contents/Resources/${parts[2]}`
          : parts.slice(0, 2).join("/");
      sections.set(sectionKey, (sections.get(sectionKey) ?? 0) + info.size);

      if (entry.name === "THIRD-PARTY-NOTICES.md") {
        noticeFiles.push({ path: relPath, bytes: info.size });
      }
      if (entry.name.endsWith(".map")) {
        sourceMapFiles.push({ path: relPath, bytes: info.size });
      }

      const nmIndex = parts.lastIndexOf("node_modules");
      if (nmIndex !== -1 && nmIndex + 1 < parts.length) {
        let pkgName = parts[nmIndex + 1];
        let relStart = nmIndex + 2;
        if (pkgName.startsWith("@") && nmIndex + 2 < parts.length) {
          pkgName = `${pkgName}/${parts[nmIndex + 2]}`;
          relStart = nmIndex + 3;
        }
        const pkgParts = parts.slice(relStart);
        if (
          BUILD_ONLY_RUNTIME_EXCLUDES.has(pkgName) ||
          shouldPruneStagedPackagePath(pkgName, pkgParts)
        ) {
          prunableFindings.push({ path: relPath, packageName: pkgName, bytes: info.size });
        }
      }
    }
  }

  await walk(rootDir, "");

  const duplicateNoticeBytes =
    noticeFiles.length > 1
      ? noticeFiles.slice(1).reduce((sum, item) => sum + item.bytes, 0)
      : 0;
  const prunableBytes = prunableFindings.reduce((sum, item) => sum + item.bytes, 0);
  const sourceMapBytes = sourceMapFiles.reduce((sum, item) => sum + item.bytes, 0);

  return {
    bundleDir: rootDir,
    totalBytes,
    totalMiB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
    totalFiles,
    sections: [...sections.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([section, bytes]) => ({
        section,
        bytes,
        miB: Number((bytes / (1024 * 1024)).toFixed(2)),
      })),
    noticeFiles,
    duplicateNoticeCount: Math.max(0, noticeFiles.length - 1),
    duplicateNoticeBytes,
    sourceMapCount: sourceMapFiles.length,
    sourceMapBytes,
    prunableCount: prunableFindings.length,
    prunableBytes,
    reclaimableBytes: duplicateNoticeBytes + prunableBytes + sourceMapBytes,
    reclaimableMiB: Number(
      ((duplicateNoticeBytes + prunableBytes + sourceMapBytes) / (1024 * 1024)).toFixed(2),
    ),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const strict = args.includes("--strict");
  const positional = args.filter((arg) => !arg.startsWith("--"));
  const target = positional[0] ?? resolve(import.meta.dirname, "../apps/orvlet-mac/dist/OrvletMac.app");
  const report = await auditOrvletMacBundle(target);
  console.log(JSON.stringify(report, null, 2));
  if (strict && (report.duplicateNoticeCount > 0 || report.sourceMapCount > 0 || report.prunableCount > 0)) {
    process.exitCode = 1;
  }
}
