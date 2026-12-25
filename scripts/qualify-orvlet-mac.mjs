#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// MAC-18: Pure-CPU, zero-GUI qualification and benchmark-schema CLI for OrvletMac.
// Supports `--dry-run` (repository contract audit) and `--bundle <path>` (packaged .app audit).
// Never launches Electron, OrvletMac, or GPU/Metal workloads, and never fabricates benchmark numbers.
import { execFile } from "node:child_process";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const execFileAsync = promisify(execFile);

export const ORVLET_MAC_BUNDLE_ID = "tools.orvlet.native-mac";
export const ORVLET_MAC_MINIMUM_MACOS = "15.0";
export const NOTIFICATION_SOUND_RESOURCE_FILES = Object.freeze(["task-notification-pop.mp3", "classic-chime.wav"]);
export const REQUIRED_INFO_PLIST_KEYS = Object.freeze([
  "CFBundleIdentifier", "LSMinimumSystemVersion", "CFBundleURLTypes",
  "CFBundleDocumentTypes", "NSServices", "NSUserActivityTypes",
]);
export const LIVE_BENCHMARK_REQUIRED_FIELDS = Object.freeze([
  "idleRssBytes", "coldLaunchMs", "firstThemedPaintMs", "hostReadyMs", "sameMacHardware", "sameWorkspaceKey",
]);

const FORBIDDEN_HOST_ENTITLEMENTS = Object.freeze([
  "com.apple.security.cs.allow-jit",
  "com.apple.security.cs.allow-unsigned-executable-memory",
  "com.apple.security.cs.allow-dyld-environment-variables",
  "com.apple.security.cs.disable-library-validation",
]);
const GLOBALLY_FORBIDDEN_ENTITLEMENTS = Object.freeze([
  "com.apple.security.cs.allow-dyld-environment-variables",
  "com.apple.security.cs.disable-library-validation",
]);
const BENCHMARK_METRIC_KEYS = Object.freeze([
  "idleRssBytes", "coldLaunchMs", "firstThemedPaintMs", "hostReadyMs",
]);

export function buildInfoPlist(version) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    "  <key>CFBundleDisplayName</key><string>OrvletMac</string>",
    "  <key>CFBundleDocumentTypes</key><array><dict>",
    "    <key>CFBundleTypeName</key><string>Any file or folder</string>",
    "    <key>CFBundleTypeRole</key><string>Viewer</string>",
    "    <key>LSHandlerRank</key><string>Alternate</string>",
    "    <key>LSItemContentTypes</key><array><string>public.item</string><string>public.folder</string></array>",
    "  </dict></array>",
    "  <key>CFBundleExecutable</key><string>OrvletMac</string>",
    "  <key>CFBundleIconFile</key><string>icon</string>",
    `  <key>CFBundleIdentifier</key><string>${ORVLET_MAC_BUNDLE_ID}</string>`,
    "  <key>CFBundleName</key><string>Orvlet</string>",
    "  <key>CFBundlePackageType</key><string>APPL</string>",
    `  <key>CFBundleShortVersionString</key><string>${version}</string>`,
    `  <key>CFBundleURLTypes</key><array><dict><key>CFBundleURLName</key><string>${ORVLET_MAC_BUNDLE_ID}.link</string><key>CFBundleURLSchemes</key><array><string>orvlet</string></array></dict></array>`,
    `  <key>CFBundleVersion</key><string>${version}</string>`,
    `  <key>LSMinimumSystemVersion</key><string>${ORVLET_MAC_MINIMUM_MACOS}</string>`,
    "  <key>NSHighResolutionCapable</key><true/>",
    "  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>",
    "  <key>NSServices</key><array>",
    "    <dict><key>NSMenuItem</key><dict><key>default</key><string>Send Text to Orvlet</string></dict><key>NSMessage</key><string>sendTextToOrvlet</string><key>NSPortName</key><string>OrvletMac</string><key>NSSendTypes</key><array><string>public.utf8-plain-text</string></array></dict>",
    "    <dict><key>NSMenuItem</key><dict><key>default</key><string>Send Files to Orvlet</string></dict><key>NSMessage</key><string>sendFilesToOrvlet</string><key>NSPortName</key><string>OrvletMac</string><key>NSSendFileTypes</key><array><string>public.item</string></array><key>NSSendTypes</key><array><string>public.file-url</string></array></dict>",
    "  </array>",
    "  <key>NSUserActivityTypes</key><array><string>app.orvlet.task</string></array>",
    "</dict></plist>",
    "",
  ].join("\n");
}

async function fileExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function readElectronMinimumMacOS(repoRoot = REPO_ROOT) {
  const source = await readFile(join(repoRoot, "packages/desktop/electron-builder.config.js"), "utf8").catch(() => null);
  if (!source) return null;
  return source.match(/\bmac\s*:\s*\{[\s\S]*?\bminimumSystemVersion\s*:\s*["']([^"']+)["']/u)?.[1] ?? null;
}

export async function readSwiftPackageMinimumMacOS(repoRoot = REPO_ROOT) {
  const source = await readFile(join(repoRoot, "apps/orvlet-mac/Package.swift"), "utf8").catch(() => null);
  if (!source) return null;
  const match = source.match(/\.macOS\(\.v(\d+)(?:_(\d+))?\)/u);
  return match ? `${match[1]}.${match[2] ?? "0"}` : null;
}

export function buildDeploymentFloorComparison(orvletMacFloor, electronFloor) {
  return {
    orvletMacMinimumSystemVersion: orvletMacFloor,
    electronMinimumSystemVersion: electronFloor,
    electronConfigPath: "packages/desktop/electron-builder.config.js",
    aligned: Boolean(orvletMacFloor && electronFloor && orvletMacFloor === electronFloor),
    note: !electronFloor
      ? "Electron minimumSystemVersion could not be read from packages/desktop/electron-builder.config.js."
      : orvletMacFloor === electronFloor
        ? `OrvletMac and packaged Electron both target macOS ${orvletMacFloor}.`
        : `OrvletMac targets macOS ${orvletMacFloor} while packaged Electron requires macOS ${electronFloor} (electron-builder.config.js).`,
  };
}

export function createUnmeasuredBenchmarkComparison() {
  return {
    schema: 1,
    status: "unmeasured",
    note: "Live side-by-side Electron vs OrvletMac measurements require real macOS hardware execution and are never fabricated by pure-CPU qualification.",
    sameMacHardware: null,
    sameWorkspaceKey: null,
    hardwareSummary: null,
    measuredAt: null,
    targets: {
      electron: { idleRssBytes: null, coldLaunchMs: null, firstThemedPaintMs: null, hostReadyMs: null },
      orvletMac: { idleRssBytes: null, coldLaunchMs: null, firstThemedPaintMs: null, hostReadyMs: null },
    },
  };
}

export function validateBenchmarkComparisonRecord(record) {
  const errors = [];
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return { valid: false, errors: ["benchmark record must be a JSON object"], deltas: null };
  }
  if (record.schema !== 1) errors.push("schema must equal 1");
  if (record.status !== "unmeasured" && record.status !== "measured") {
    errors.push('status must be "unmeasured" or "measured"');
  }
  const targets = record.targets;
  if (!targets || typeof targets !== "object" || !targets.electron || !targets.orvletMac) {
    return { valid: false, errors: [...errors, "targets.electron and targets.orvletMac are required"], deltas: null };
  }
  if (record.status === "unmeasured") {
    if (record.sameMacHardware !== null) errors.push("unmeasured record must keep sameMacHardware=null");
    if (record.sameWorkspaceKey !== null) errors.push("unmeasured record must keep sameWorkspaceKey=null");
    for (const targetName of ["electron", "orvletMac"]) {
      for (const metric of BENCHMARK_METRIC_KEYS) {
        if (targets[targetName][metric] !== null) {
          errors.push(`unmeasured ${targetName}.${metric} must be null (never fabricate numbers)`);
        }
      }
    }
    return { valid: errors.length === 0, errors, deltas: null };
  }
  if (record.sameMacHardware !== true) errors.push("measured comparison requires sameMacHardware=true");
  if (typeof record.sameWorkspaceKey !== "string" || !record.sameWorkspaceKey.trim()) {
    errors.push("measured comparison requires a non-empty sameWorkspaceKey");
  }
  for (const targetName of ["electron", "orvletMac"]) {
    for (const metric of BENCHMARK_METRIC_KEYS) {
      const value = targets[targetName][metric];
      const min = metric === "idleRssBytes" ? 1 : 0;
      if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
        errors.push(`measured ${targetName}.${metric} must be a finite number >= ${min}`);
      }
    }
  }
  const deltas = errors.length === 0
    ? Object.fromEntries(BENCHMARK_METRIC_KEYS.map((key) => [key, targets.orvletMac[key] - targets.electron[key]]))
    : null;
  return { valid: errors.length === 0, errors, deltas };
}

async function defaultReadBinaryEntitlements(binaryPath) {
  if (process.platform !== "darwin") throw new Error("Signature inspection requires macOS.");
  await execFileAsync("/usr/bin/codesign", ["--verify", "--strict", binaryPath]);
  const { stdout } = await execFileAsync("/usr/bin/codesign", ["--display", "--entitlements", "-", "--xml", binaryPath]);
  return stdout;
}

const findEntitlementMatches = (plistXml, keys) => keys.filter((key) => plistXml.includes(`<key>${key}</key>`));

function auditInfoPlistXml(plistXml) {
  const issues = [];
  const missingKeys = REQUIRED_INFO_PLIST_KEYS.filter((key) => !plistXml.includes(`<key>${key}</key>`));
  if (missingKeys.length) issues.push(`Missing Info.plist key(s): ${missingKeys.join(", ")}`);
  const bundleIdentifier = plistXml.match(/<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/u)?.[1] ?? null;
  const lsMinimumSystemVersion = plistXml.match(/<key>LSMinimumSystemVersion<\/key>\s*<string>([^<]+)<\/string>/u)?.[1] ?? null;
  if (bundleIdentifier !== ORVLET_MAC_BUNDLE_ID) issues.push(`Expected CFBundleIdentifier ${ORVLET_MAC_BUNDLE_ID}, got ${bundleIdentifier ?? "missing"}`);
  if (!plistXml.includes("<string>orvlet</string>")) issues.push("CFBundleURLTypes must register the orvlet URL scheme");
  if (!plistXml.includes("<string>public.item</string>") || !plistXml.includes("<string>public.folder</string>")) {
    issues.push("CFBundleDocumentTypes must declare public.item and public.folder");
  }
  if (plistXml.includes("<string>public.data</string>")) issues.push("CFBundleDocumentTypes must not claim wildcard public.data");
  if (!plistXml.includes("<string>sendTextToOrvlet</string>") || !plistXml.includes("<string>sendFilesToOrvlet</string>")) {
    issues.push("NSServices must declare sendTextToOrvlet and sendFilesToOrvlet");
  }
  if (!plistXml.includes("<string>app.orvlet.task</string>")) issues.push("NSUserActivityTypes must declare app.orvlet.task");
  return { issues, missingKeys, bundleIdentifier, lsMinimumSystemVersion };
}

async function auditBundleAndPlist({ mode, bundleDir, repoRoot }) {
  const issues = [];
  let plistXml = "";
  let runtimeStaged = false;
  let stagedHelpers = [];
  if (mode === "dry-run") {
    const pkg = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
    plistXml = buildInfoPlist(pkg.version);
    for (const file of NOTIFICATION_SOUND_RESOURCE_FILES) {
      const sourcePath = join(repoRoot, "packages/ui/src/assets/notification-sounds", file);
      if (!(await fileExists(sourcePath))) issues.push(`Missing source notification sound asset: ${sourcePath}`);
    }
  } else {
    const plistPath = join(bundleDir, "Contents/Info.plist");
    if (!(await fileExists(join(bundleDir, "Contents/MacOS/OrvletMac")))) issues.push("Missing Contents/MacOS/OrvletMac executable");
    if (!(await fileExists(join(bundleDir, "Contents/Resources/icon.icns")))) issues.push("Missing Contents/Resources/icon.icns");
    if (await fileExists(plistPath)) plistXml = await readFile(plistPath, "utf8");
    else issues.push("Missing Contents/Info.plist");
    const resourcesDir = join(bundleDir, "Contents/Resources");
    for (const file of NOTIFICATION_SOUND_RESOURCE_FILES) {
      if (!(await fileExists(join(resourcesDir, file)))) issues.push(`Missing top-level notification sound Contents/Resources/${file}`);
      if (await fileExists(join(resourcesDir, "Sounds", file))) issues.push(`Misplaced sound under Contents/Resources/Sounds/${file}`);
    }
    runtimeStaged = await fileExists(join(resourcesDir, "bin/node"));
    const helpersDir = join(resourcesDir, "helpers");
    if (await fileExists(helpersDir)) {
      stagedHelpers = (await readdir(helpersDir, { withFileTypes: true }))
        .filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
    }
  }
  const plistAudit = plistXml
    ? auditInfoPlistXml(plistXml)
    : { issues: [], missingKeys: [...REQUIRED_INFO_PLIST_KEYS], bundleIdentifier: null, lsMinimumSystemVersion: null };
  issues.push(...plistAudit.issues);
  return {
    status: issues.length === 0 ? "pass" : "fail",
    issues,
    bundleIdentifier: plistAudit.bundleIdentifier,
    lsMinimumSystemVersion: plistAudit.lsMinimumSystemVersion,
    requiredKeysPresent: plistAudit.missingKeys.length === 0,
    soundResourcePlacement: "Contents/Resources/",
    runtimeStaged,
    stagedHelpers,
    plistXml,
  };
}

async function auditEntitlements({ mode, bundleDir, runtimeStaged, stagedHelpers, repoRoot, readBinaryEntitlements }) {
  const issues = [];
  const hostPlist = await readFile(join(repoRoot, "packages/desktop/build/entitlements.native-helper.plist"), "utf8");
  const voicePlist = await readFile(join(repoRoot, "packages/desktop/build/entitlements.voice.plist"), "utf8");
  const nodePlist = await readFile(join(repoRoot, "packages/desktop/build/entitlements.mac.inherit.plist"), "utf8");
  for (const key of findEntitlementMatches(hostPlist, FORBIDDEN_HOST_ENTITLEMENTS)) issues.push(`Host entitlement plist forbids ${key}`);
  for (const key of findEntitlementMatches(voicePlist, FORBIDDEN_HOST_ENTITLEMENTS)) issues.push(`Voice helper entitlement plist forbids ${key}`);
  if (!nodePlist.includes("<key>com.apple.security.cs.allow-jit</key>")) {
    issues.push("Node runtime entitlement plist must retain com.apple.security.cs.allow-jit");
  }
  for (const key of findEntitlementMatches(nodePlist, GLOBALLY_FORBIDDEN_ENTITLEMENTS)) issues.push(`Node runtime entitlement plist forbids ${key}`);
  const inspectedBinaries = [];
  if (mode === "bundle") {
    const targets = [
      { rel: "Contents/MacOS/OrvletMac", jitAllowed: false, forbidden: FORBIDDEN_HOST_ENTITLEMENTS },
      ...stagedHelpers.map((name) => ({ rel: `Contents/Resources/helpers/${name}`, jitAllowed: false, forbidden: FORBIDDEN_HOST_ENTITLEMENTS })),
      ...(runtimeStaged ? [{ rel: "Contents/Resources/bin/node", jitAllowed: true, forbidden: GLOBALLY_FORBIDDEN_ENTITLEMENTS }] : []),
    ];
    for (const target of targets) {
      let xml;
      try {
        xml = await readBinaryEntitlements(join(bundleDir, target.rel));
      } catch {
        issues.push(`Could not verify the signature and read entitlements for ${target.rel}`);
        continue;
      }
      if (typeof xml !== "string") {
        issues.push(`Missing entitlement inspection result for ${target.rel}`);
        continue;
      }
      const found = findEntitlementMatches(xml, target.forbidden);
      if (found.length) issues.push(`${target.rel} contains forbidden entitlement(s): ${found.join(", ")}`);
      inspectedBinaries.push({ path: target.rel, jitAllowed: target.jitAllowed, forbiddenFound: found });
    }
  }
  return {
    status: issues.length === 0 ? "pass" : "fail",
    issues,
    swiftHostJitAllowed: false,
    helpersJitAllowed: false,
    nodeRuntimeJitAllowedWhenStaged: true,
    nodeRuntimeStaged: runtimeStaged,
    inspectedBinaries,
  };
}

async function auditOfflineAndProfilePolicy({ plistXml, repoRoot }) {
  const issues = [];
  if (plistXml.includes("<key>NSAllowsArbitraryLoads</key>")) issues.push("Info.plist must not enable NSAllowsArbitraryLoads");
  if (!plistXml.includes("<key>NSAllowsLocalNetworking</key>")) issues.push("Info.plist must scope NSAppTransportSecurity to NSAllowsLocalNetworking");
  const supervisor = await readFile(join(repoRoot, "apps/orvlet-mac/Sources/OrvletMacCore/HostProcessSupervisor.swift"), "utf8").catch(() => "");
  const navPolicy = await readFile(join(repoRoot, "apps/orvlet-mac/Sources/OrvletMacCore/NavigationPolicy.swift"), "utf8").catch(() => "");
  const appSource = await readFile(join(repoRoot, "apps/orvlet-mac/Sources/OrvletMac/OrvletMacApp.swift"), "utf8").catch(() => "");
  const profileSource = await readFile(join(repoRoot, "apps/orvlet-mac/Sources/OrvletMacCore/ProfileMigration.swift"), "utf8").catch(() => "");
  const loopbackPinned = supervisor.includes('child["ORVLET_SERVER_HOST"] = "127.0.0.1"')
    && supervisor.includes('child["ORVLET_SERVER_AUTH_TOKEN_STDIN"] = "1"')
    && navPolicy.includes('host == "127.0.0.1"');
  if (!loopbackPinned) issues.push("OrvletMac supervisor and NavigationPolicy must pin loopback 127.0.0.1 and stdin auth token");
  const usesProfilePathsRoot = appSource.includes("ProfilePaths.defaultMacRoot(")
    && profileSource.includes('macProfileDirectoryName = "OrvletMac"');
  const separateProfileRoot = (appSource.includes('support.appending(path: "OrvletMac"') || usesProfilePathsRoot)
    && appSource.includes('root.appending(path: "data"');
  if (!separateProfileRoot) issues.push("OrvletMac must default to its separate Application Support/OrvletMac profile root");
  return {
    status: issues.length === 0 ? "pass" : "fail",
    issues,
    loopbackPinned,
    separateProfileRoot,
    defaultProfileRoot: "~/Library/Application Support/OrvletMac",
    electronProfileUntouchedByDefault: separateProfileRoot,
  };
}

export async function qualifyOrvletMac({
  dryRun = false, bundlePath = null, benchmarkRecord = null, repoRoot = REPO_ROOT,
  readBinaryEntitlements = defaultReadBinaryEntitlements,
} = {}) {
  const mode = bundlePath ? "bundle" : dryRun ? "dry-run" : "dry-run";
  const resolvedBundle = bundlePath ? resolve(bundlePath) : null;
  const structure = await auditBundleAndPlist({ mode, bundleDir: resolvedBundle, repoRoot });
  const swiftFloor = await readSwiftPackageMinimumMacOS(repoRoot);
  const electronFloor = await readElectronMinimumMacOS(repoRoot);
  const orvletMacFloor = structure.lsMinimumSystemVersion ?? swiftFloor ?? ORVLET_MAC_MINIMUM_MACOS;
  const floorIssues = [];
  if (!electronFloor) floorIssues.push("Could not read Electron mac.minimumSystemVersion");
  if (!swiftFloor) floorIssues.push("Could not read OrvletMac Package.swift minimum macOS");
  if (swiftFloor && structure.lsMinimumSystemVersion && swiftFloor !== structure.lsMinimumSystemVersion) {
    floorIssues.push(`Info.plist LSMinimumSystemVersion (${structure.lsMinimumSystemVersion}) differs from Package.swift (${swiftFloor})`);
  }
  const deploymentFloor = {
    status: floorIssues.length === 0 ? "pass" : "fail",
    issues: floorIssues,
    swiftPackageMinimumMacOS: swiftFloor,
    ...buildDeploymentFloorComparison(orvletMacFloor, electronFloor),
  };
  const entitlements = await auditEntitlements({
    mode, bundleDir: resolvedBundle, runtimeStaged: structure.runtimeStaged,
    stagedHelpers: structure.stagedHelpers, repoRoot, readBinaryEntitlements,
  });
  const offlineAndProfile = await auditOfflineAndProfilePolicy({ plistXml: structure.plistXml, repoRoot });
  const benchmark = benchmarkRecord ?? createUnmeasuredBenchmarkComparison();
  const benchmarkValidation = validateBenchmarkComparisonRecord(benchmark);
  const { plistXml: _ignoredPlist, ...bundleStructureReport } = structure;
  const checks = {
    bundleStructure: bundleStructureReport,
    deploymentFloor,
    hardenedEntitlements: entitlements,
    offlineAndProfileContinuity: offlineAndProfile,
    liveBenchmarkSchema: {
      status: benchmarkValidation.valid ? "pass" : "fail",
      issues: benchmarkValidation.errors,
      requiredFields: LIVE_BENCHMARK_REQUIRED_FIELDS,
      record: benchmark,
      deltas: benchmarkValidation.deltas,
    },
  };
  const ok = Object.values(checks).every((check) => check.status === "pass");
  return { schema: 1, mode, ok, bundlePath: resolvedBundle, checks };
}

export function parseQualifyArgs(argv = process.argv.slice(2)) {
  const parsed = { help: false, dryRun: false, bundlePath: null, benchmarkPath: null, writeReportPath: null, json: false };
  const valueFlags = new Map([["--bundle", "bundlePath"], ["--benchmark", "benchmarkPath"], ["--write-report", "writeReportPath"]]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help") parsed.help = true;
    else if (arg === "--dry-run") parsed.dryRun = true;
    else if (arg === "--json") parsed.json = true;
    else {
      const eqIndex = arg.indexOf("=");
      const flag = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
      const field = valueFlags.get(flag);
      if (!field) throw new Error(`Unknown option: ${arg}`);
      const val = eqIndex === -1 ? argv[++i] : arg.slice(eqIndex + 1);
      if (!val || val.startsWith("--")) throw new Error(`${flag} requires a value.`);
      parsed[field] = val;
    }
  }
  if (!parsed.help && !parsed.dryRun && !parsed.bundlePath) {
    throw new Error("Specify --dry-run or --bundle <path/to/OrvletMac.app>.");
  }
  return parsed;
}

async function main() {
  const args = parseQualifyArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node scripts/qualify-orvlet-mac.mjs (--dry-run | --bundle <path>) [--benchmark <json>] [--write-report <path>] [--json]");
    return;
  }
  const benchmarkRecord = args.benchmarkPath ? JSON.parse(await readFile(resolve(args.benchmarkPath), "utf8")) : null;
  const report = await qualifyOrvletMac({ dryRun: args.dryRun, bundlePath: args.bundlePath, benchmarkRecord });
  if (args.writeReportPath) {
    const target = resolve(args.writeReportPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else {
    const floor = report.checks.deploymentFloor;
    console.log(`OrvletMac qualification (${report.mode}): ${report.ok ? "PASS" : "FAIL"}`);
    console.log(`- Bundle structure & Info.plist: ${report.checks.bundleStructure.status} (${report.checks.bundleStructure.bundleIdentifier ?? "unknown"})`);
    console.log(`- Deployment floor: OrvletMac ${floor.orvletMacMinimumSystemVersion} vs Electron ${floor.electronMinimumSystemVersion} (aligned=${floor.aligned})`);
    console.log(`- Hardened entitlements: ${report.checks.hardenedEntitlements.status} (swiftHostJitAllowed=false, nodeRuntimeStaged=${report.checks.hardenedEntitlements.nodeRuntimeStaged})`);
    console.log(`- Offline & profile continuity: ${report.checks.offlineAndProfileContinuity.status} (root=${report.checks.offlineAndProfileContinuity.defaultProfileRoot})`);
    console.log(`- Live benchmark schema: ${report.checks.liveBenchmarkSchema.status} (measurementStatus=${report.checks.liveBenchmarkSchema.record.status})`);
    for (const [name, check] of Object.entries(report.checks)) {
      for (const issue of check.issues) console.error(`  [${name}] ${issue}`);
    }
  }
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
