#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Read-only pure-CPU static deployment-floor auditor for all 8 native SwiftPM packages under
// packages/desktop/native/ against macOS 15, macOS 26, and macOS 27 (specs/council-r3-native-macos-floor-and-rust-retrieval.md, #3361).

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditMacOSFloor } from "../packages/shared/src/wave-a/cua-shield-and-macos-floor.ts";

export const AUDIT_PACKAGES = Object.freeze([
  "orvlet-engine",
  "orvlet-engine-client",
  "orvlet-engine-language-model",
  "model-vault",
  "isolated-vm-workspace",
  "ssh-secure-enclave",
  "shortcuts",
  "widgets",
]);

export const TARGET_FLOORS = Object.freeze([15, 26, 27]);

export const MACOS_27_SYMBOLS = Object.freeze([
  "variant.displayName",
  "LanguageModelExecutor",
  "LanguageModelExecutorGenerationRequest",
  "LanguageModelExecutorGenerationChannel",
  "LanguageModelCapabilities",
]);

export const MACOS_26_SYMBOLS = Object.freeze([
  "FoundationModels",
  "SystemLanguageModel",
  "LanguageModelSession",
  "SpeechAnalyzer",
  "SpeechModule",
  "SpeechTranscriber",
  "DictationTranscriber",
  "AttributeScopes.SpeechAttributes.TimeRangeAttribute",
  "MTL4CommandQueue",
  "MTL4CommandAllocator",
  "MTL4CommandBuffer",
  "MTL4ArgumentTable",
  "MTL4ArgumentTableDescriptor",
  "MTL4CommitOptions",
]);

const SKIP_DIRS = new Set([".build", "target", "node_modules", ".git"]);
const DEFAULT_AUDIT_DATE = "2026-11-30";

const toPosixRel = (repoRoot, absPath) => path.relative(repoRoot, absPath).split(path.sep).join("/");

async function collectSwiftTree(dir, repoRoot, out = { sources: [], tests: [], nestedManifests: [] }, isRoot = true) {
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectSwiftTree(full, repoRoot, out, false);
    } else if (entry.isFile() && entry.name.endsWith(".swift")) {
      const rel = toPosixRel(repoRoot, full);
      if (entry.name === "Package.swift") { if (!isRoot) out.nestedManifests.push(rel); }
      else if (rel.includes("/Tests/")) out.tests.push(rel);
      else if (!rel.includes("/Examples/")) out.sources.push(rel);
    }
  }
  return out;
}

function deduplicateSites(sites) {
  const seen = new Set();
  return sites
    .filter((s) => {
      const key = `${s.path}:${s.line}:${s.symbol}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.symbol.localeCompare(b.symbol));
}

export async function auditNativeMacOSDeploymentFloors(repoRoot = process.cwd(), options = {}) {
  const resolvedRoot = path.resolve(repoRoot);
  const auditDate = options.auditDate ?? DEFAULT_AUDIT_DATE;
  const packages = [];

  for (const packageDirName of AUDIT_PACKAGES) {
    const pkgAbsDir = path.join(resolvedRoot, "packages/desktop/native", packageDirName);
    const manifestAbsPath = path.join(pkgAbsDir, "Package.swift");
    const manifestRelPath = toPosixRel(resolvedRoot, manifestAbsPath);
    const manifestText = await readFile(manifestAbsPath, "utf8");
    const tree = await collectSwiftTree(pkgAbsDir, resolvedRoot);
    const sources = await Promise.all(
      tree.sources.map(async (relPath) => ({ path: relPath, text: await readFile(path.join(resolvedRoot, relPath), "utf8") })),
    );

    const sharedAudit = auditMacOSFloor({ path: manifestRelPath, text: manifestText }, sources, MACOS_27_SYMBOLS);
    const mac27Sites = sharedAudit.unguarded.map((hit) => ({
      path: hit.path,
      line: hit.line,
      symbol: hit.symbol,
      introducedInMacOS: "27.0",
      blocksFloors: [15, 26],
      suggestedGuard: "@available(macOS 27.0, *)",
    }));
    const mac26Scan = auditMacOSFloor({ path: manifestRelPath, text: manifestText }, sources, MACOS_26_SYMBOLS, 26);
    const mac26Sites = mac26Scan.unguarded.map((site) => ({
      ...site,
      introducedInMacOS: "26.0",
      blocksFloors: [15],
      suggestedGuard: site.symbol === "FoundationModels"
        ? "#if canImport(FoundationModels) + @available(macOS 26.0, *)"
        : "@available(macOS 26.0, *)",
    }));
    const unguardedSites = deduplicateSites([...mac26Sites, ...mac27Sites]);
    const unresolvedReviewSites = sharedAudit.review;

    const floorMatrix = {};
    for (const target of TARGET_FLOORS) {
      const belowManifestFloor = sharedAudit.targets.find((e) => e.target === target)?.belowFloor ?? true;
      const unguardedForTarget = unguardedSites.filter((s) => s.blocksFloors.includes(target));
      const blockingReasons = [];
      if (!sharedAudit.floor) blockingReasons.push("unparsed_manifest_floor");
      if (belowManifestFloor && sharedAudit.floor) blockingReasons.push(`manifest_floor_${sharedAudit.floor}_exceeds_macos_${target}`);
      if (unguardedForTarget.length > 0) blockingReasons.push(`${unguardedForTarget.length}_unguarded_api_sites_above_macos_${target}`);
      if (target < 27 && unresolvedReviewSites.length > 0) {
        blockingReasons.push(`${unresolvedReviewSites.length}_unresolved_syntax_review_sites`);
      }
      const status = belowManifestFloor || unguardedForTarget.length > 0
        ? "blocked"
        : !sharedAudit.floor || (target < 27 && unresolvedReviewSites.length > 0)
          ? "review"
          : "pass";
      floorMatrix[`macos${target}`] = { target, status, belowManifestFloor, unguardedSiteCount: unguardedForTarget.length, blockingReasons };
    }

    const toolsMatch = /^\/\/\s*swift-tools-version:\s*([0-9]+(?:\.[0-9]+)*)/mu.exec(manifestText);
    packages.push({
      packageName: packageDirName,
      manifestPath: manifestRelPath,
      swiftToolsVersion: toolsMatch ? toolsMatch[1] : null,
      declaredPlatformClause: sharedAudit.floorClause ?? null,
      declaredFloorNormalized: sharedAudit.floor ?? null,
      sourceFileCount: sources.length,
      testFileCount: tree.tests.length,
      nestedManifestPaths: tree.nestedManifests,
      guardedMacOS26SiteCount: deduplicateSites(mac26Scan.guarded).length,
      benignInterpolationReviewCount: 0,
      unresolvedReviewSites,
      unguardedSites,
      floorMatrix,
    });
  }

  const countByStatus = (key, status) => packages.filter((p) => p.floorMatrix[key].status === status).length;
  return {
    schemaVersion: 1,
    ledgerRow: 3361,
    auditDate,
    staticOnlyDisclaimer:
      "Static manifest and Swift token/availability checks do not substitute for otool -l minos binary inspection, Apple Developer ID signing/notarization, or real runtime launches and local inference on macOS 15, macOS 26, and macOS 27 hardware.",
    catalogs: { macos26Symbols: MACOS_26_SYMBOLS, macos27Symbols: MACOS_27_SYMBOLS },
    summary: {
      packageCount: packages.length,
      totalSourceFilesScanned: packages.reduce((sum, pkg) => sum + pkg.sourceFileCount, 0),
      totalUnguardedSites: packages.reduce((sum, pkg) => sum + pkg.unguardedSites.length, 0),
      passCountByFloor: { macos15: countByStatus("macos15", "pass"), macos26: countByStatus("macos26", "pass"), macos27: countByStatus("macos27", "pass") },
      blockedCountByFloor: { macos15: countByStatus("macos15", "blocked"), macos26: countByStatus("macos26", "blocked"), macos27: countByStatus("macos27", "blocked") },
    },
    packages,
  };
}

const cellLabel = (cell) => (cell.status === "pass" ? "PASS (static)" : cell.status === "review" ? "REVIEW" : `BLOCKED (${cell.blockingReasons.join(", ")})`);

export function renderMacOSDeploymentFloorMarkdown(report) {
  const allSites = report.packages.flatMap((pkg) => pkg.unguardedSites.map((site) => ({ packageName: pkg.packageName, ...site })));
  return [
    `# macOS 15 / 26 / 27 Native Swift Deployment-Floor Static Audit (${report.auditDate})`,
    "",
    `> **Qualification boundary (Ledger Row #${report.ledgerRow}):** ${report.staticOnlyDisclaimer}`,
    "",
    "## Summary",
    "",
    `- **Packages audited:** ${report.summary.packageCount}`,
    `- **Swift product/extension source files scanned:** ${report.summary.totalSourceFilesScanned}`,
    `- **Unguarded macOS 26/27 API usage sites detected:** ${report.summary.totalUnguardedSites}`,
    `- **Static floor pass counts:** macOS 15 = ${report.summary.passCountByFloor.macos15}/${report.summary.packageCount}, macOS 26 = ${report.summary.passCountByFloor.macos26}/${report.summary.packageCount}, macOS 27 = ${report.summary.passCountByFloor.macos27}/${report.summary.packageCount}`,
    "",
    "## 8-Package Deployment-Floor Matrix",
    "",
    "| Package | Manifest | Tools | Declared Floor | Sources | Guarded 26+ | Unguarded 26/27 | macOS 15 | macOS 26 | macOS 27 |",
    "| --- | --- | --- | --- | ---: | ---: | ---: | --- | --- | --- |",
    ...report.packages.map(
      (pkg) =>
        `| \`${pkg.packageName}\` | \`${pkg.manifestPath}\` | \`${pkg.swiftToolsVersion ?? "unknown"}\` | \`${pkg.declaredPlatformClause ?? "none"}\` (\`${pkg.declaredFloorNormalized ?? "?"}\`) | ${pkg.sourceFileCount} | ${pkg.guardedMacOS26SiteCount} | ${pkg.unguardedSites.length} | ${cellLabel(pkg.floorMatrix.macos15)} | ${cellLabel(pkg.floorMatrix.macos26)} | ${cellLabel(pkg.floorMatrix.macos27)} |`,
    ),
    "",
    "## Unguarded macOS 26 / 27 API Usage Sites",
    "",
    "| Package | File | Line | Symbol | Introduced | Blocks Floors | Suggested Guard |",
    "| --- | --- | ---: | --- | --- | --- | --- |",
    ...(allSites.length === 0
      ? ["| _(none)_ | - | - | - | - | - | - |"]
      : allSites.map(
          (s) =>
            `| \`${s.packageName}\` | \`${s.path}\` | ${s.line} | \`${s.symbol}\` | macOS ${s.introducedInMacOS} | ${s.blocksFloors.map((f) => `macOS ${f}`).join(", ")} | \`${s.suggestedGuard}\` |`,
        )),
    "",
    "## Remaining qualification",
    "",
    "Static results cover the scanned packages and API catalogs. Lowering a product deployment floor requires checking external SwiftPM dependencies and the `minos` load commands for every packaged binary. Signed runtime launches, entitlements, and real inference or Secure Enclave behavior require separate evidence.",
    "",
  ].join("\n");
}

async function runCli(argv) {
  let [mode, repoRoot, auditDate] = ["json", process.cwd(), DEFAULT_AUDIT_DATE];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--json") mode = "json";
    else if (argv[i] === "--markdown") mode = "markdown";
    else if (argv[i] === "--root" && argv[i + 1]) repoRoot = argv[++i];
    else if (argv[i] === "--date" && argv[i + 1]) auditDate = argv[++i];
    else throw new Error(`Unsupported argument: ${argv[i]}. Use --json or --markdown.`);
  }
  const report = await auditNativeMacOSDeploymentFloors(repoRoot, { auditDate });
  process.stdout.write(mode === "markdown" ? renderMacOSDeploymentFloorMarkdown(report) : `${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
