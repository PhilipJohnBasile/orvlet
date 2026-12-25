// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Verifies OrvletMac packaging policy (MAC-18): top-level Contents/Resources/ notification sound staging,
// minimal hardened-runtime entitlements for the Swift host and native helpers, V8 JIT entitlements scoped
// exclusively to the staged Node binary, --with-helpers, --stage-release manifest determinism, and
// scripts/qualify-orvlet-mac.mjs pure-CPU qualification.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  HOST_ENTITLEMENTS_PATH,
  NODE_RUNTIME_ENTITLEMENTS_PATH,
  NOTIFICATION_SOUND_RESOURCE_FILES,
  ORVLET_MAC_BUNDLE_ID,
  ORVLET_MAC_MINIMUM_MACOS,
  RELEASE_MANIFEST_FILENAME,
  VOICE_ENTITLEMENTS_PATH,
  buildCodesignArgs,
  buildInfoPlist,
  parseBuildArgs,
  planNativeHelperStaging,
  planNotificationSoundStaging,
  stageMacAgentBundle,
  stageNativeHelpers,
  stageReleaseQualification,
} from "../scripts/build-orvlet-mac-app.mjs";
import {
  LIVE_BENCHMARK_REQUIRED_FIELDS,
  createUnmeasuredBenchmarkComparison,
  qualifyOrvletMac,
  validateBenchmarkComparisonRecord,
} from "../scripts/qualify-orvlet-mac.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const run = promisify(execFile);

async function createFixtureBundle(baseDir, { withRuntime = false, withHelpers = false, plistOverride = null, misplacedSound = false } = {}) {
  const bundleDir = join(baseDir, "OrvletMac.app");
  const contents = join(bundleDir, "Contents");
  const resources = join(contents, "Resources");
  await mkdir(join(contents, "MacOS"), { recursive: true });
  await mkdir(resources, { recursive: true });
  await writeFile(join(contents, "MacOS/OrvletMac"), "mach-o-fixture-swift-host");
  await writeFile(join(resources, "icon.icns"), "icns-fixture");
  for (const file of NOTIFICATION_SOUND_RESOURCE_FILES) {
    await writeFile(join(resources, file), `sound-${file}`);
  }
  if (misplacedSound) {
    await mkdir(join(resources, "Sounds"), { recursive: true });
    await writeFile(join(resources, "Sounds", NOTIFICATION_SOUND_RESOURCE_FILES[0]), "wrong-location");
  }
  if (withRuntime) {
    await mkdir(join(resources, "bin"), { recursive: true });
    await writeFile(join(resources, "bin/node"), "mach-o-fixture-node");
  }
  if (withHelpers) {
    await mkdir(join(resources, "helpers"), { recursive: true });
    await writeFile(join(resources, "helpers/orvlet-mac-kit"), "mach-o-fixture-mac-kit");
    await writeFile(join(resources, "helpers/orvlet-voice"), "mach-o-fixture-voice");
  }
  await writeFile(join(contents, "Info.plist"), plistOverride ?? buildInfoPlist("2026.11.18"));
  return bundleDir;
}

test("OrvletMac stages the guide and skill creator alongside the agent and rejects an incomplete seed", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "orvlet-mac-guide-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const cliRoot = join(workDir, "cli");
  const guidePath = "packages/orvlet-guide-plugin";
  const source = join(cliRoot, guidePath);
  const dist = join(cliRoot, "packages/cli/dist");
  await mkdir(join(dist, "provider"), { recursive: true });
  for (const name of ["orvlet.cjs", "provider/orvlet-builtin.json", "THIRD-PARTY-NOTICES.md"]) {
    await writeFile(join(dist, name), name);
  }
  await cp(join(REPO_ROOT, "apps/orvlet-cli", guidePath), source, { recursive: true });
  await writeFile(join(source, "local-build.log"), "build output");
  const resources = join(workDir, "OrvletMac.app/Contents/Resources");
  await stageMacAgentBundle(resources, cliRoot);
  const agent = join(resources, "agent");
  const staged = join(agent, guidePath);
  const creatorPath = "skills/skill-creator/SKILL.md";
  const notices = (await readdir(join(source, "skills"), { recursive: true }))
    .filter((file) => file.endsWith("/NOTICE.md")).map((file) => join("skills", file));
  for (const asset of [".orvlet-plugin/plugin.json", "commands/workflow.md", creatorPath,
    "skills/careful-engineer/LICENSE-MIT.txt", ...notices]) {
    assert.deepEqual(await readFile(join(staged, asset)), await readFile(join(source, asset)), asset);
  }
  assert.equal(await readFile(join(agent, "orvlet.cjs"), "utf8"), "orvlet.cjs");
  assert.equal(existsSync(join(staged, "local-build.log")), false);

  await rm(join(source, creatorPath));
  await symlink(join(source, "local-build.log"), join(source, creatorPath));
  await assert.rejects(stageMacAgentBundle(join(workDir, "incomplete"), cliRoot), {
    message: "Missing orvlet-guide required seed asset at " + join(source, creatorPath),
  });
});

test("OrvletMac stages bundled notification sounds directly in Contents/Resources/ (not Resources/Sounds/)", () => {
  const resourcesDir = "/tmp/OrvletMac.app/Contents/Resources";
  const plan = planNotificationSoundStaging(resourcesDir, REPO_ROOT);
  assert.deepEqual(plan.map((item) => item.file), NOTIFICATION_SOUND_RESOURCE_FILES);
  assert.deepEqual(plan.map((item) => item.destination), [
    join(resourcesDir, "task-notification-pop.mp3"),
    join(resourcesDir, "classic-chime.wav"),
  ]);
  for (const item of plan) {
    assert.equal(item.destination.includes("/Sounds/"), false, `must not stage under Sounds/: ${item.destination}`);
    assert.equal(existsSync(item.source), true, `missing bundled sound asset: ${item.source}`);
  }
});

test("OrvletMac signs pure-Swift host and helpers with minimal entitlements and scopes V8 JIT strictly to Runtime Node", () => {
  const hostPlist = readFileSync(HOST_ENTITLEMENTS_PATH, "utf8");
  assert.equal(hostPlist.includes("com.apple.security.cs.allow-jit"), false);
  assert.equal(hostPlist.includes("com.apple.security.cs.allow-unsigned-executable-memory"), false);

  const voicePlist = readFileSync(VOICE_ENTITLEMENTS_PATH, "utf8");
  assert.equal(voicePlist.includes("com.apple.security.device.audio-input"), true);
  assert.equal(voicePlist.includes("com.apple.security.cs.allow-jit"), false);
  assert.equal(voicePlist.includes("com.apple.security.cs.allow-unsigned-executable-memory"), false);

  const nodePlist = readFileSync(NODE_RUNTIME_ENTITLEMENTS_PATH, "utf8");
  assert.equal(nodePlist.includes("com.apple.security.cs.allow-jit"), true);
  assert.equal(nodePlist.includes("com.apple.security.cs.allow-unsigned-executable-memory"), true);

  const identity = "Developer ID Application: Example (TEAM123456)";
  assert.deepEqual(buildCodesignArgs("/tmp/OrvletMac.app", { signIdentity: identity, entitlementKind: "host" }), [
    "--force", "--sign", identity, "--options", "runtime", "--timestamp", "--entitlements", HOST_ENTITLEMENTS_PATH, "/tmp/OrvletMac.app",
  ]);
  assert.deepEqual(buildCodesignArgs("/tmp/OrvletMac.app/Contents/Resources/helpers/orvlet-voice", { signIdentity: identity, entitlementKind: "voice" }), [
    "--force", "--sign", identity, "--options", "runtime", "--timestamp", "--entitlements", VOICE_ENTITLEMENTS_PATH,
    "/tmp/OrvletMac.app/Contents/Resources/helpers/orvlet-voice",
  ]);
  assert.deepEqual(buildCodesignArgs("/tmp/OrvletMac.app/Contents/Resources/bin/node", { signIdentity: identity, entitlementKind: "node-runtime" }), [
    "--force", "--sign", identity, "--options", "runtime", "--timestamp", "--entitlements", NODE_RUNTIME_ENTITLEMENTS_PATH,
    "/tmp/OrvletMac.app/Contents/Resources/bin/node",
  ]);
  assert.deepEqual(buildCodesignArgs("/tmp/OrvletMac.app", { signIdentity: "-", entitlementKind: "host" }), [
    "--force", "--sign", "-", "/tmp/OrvletMac.app",
  ]);
});

test("OrvletMacApp menu preserves AppKit Edit & Help search, aligns Command Palette & Find, and binds dynamic shortcuts", () => {
  const source = readFileSync(join(REPO_ROOT, "apps/orvlet-mac/Sources/OrvletMac/OrvletMacApp.swift"), "utf8");
  const viewMenuMatch = source.match(/CommandMenu\("View"\)\s*\{([\s\S]*?)\n\s*\}/u);
  assert.ok(viewMenuMatch, "expected View menu definition");
  const viewMenuBody = viewMenuMatch[1];
  assert.match(
    viewMenuBody,
    /Button\("Command Palette…"\)\s*\{\s*manager\.activeMainCoordinator\?\.emitShortcut\(\.openCommandCenter\)\s*\}\s*\.optionalKeyboardShortcut\(manager\.keyboardShortcut\(for:\s*\.openCommandCenter\)\)/u,
  );
  assert.equal(viewMenuBody.includes(".findInTask"), false, "Find in Task must not live in View menu");
  assert.equal(source.includes("CommandGroup(replacing: .textEditing)"), false, "must not replace AppKit Edit menu");
  assert.equal(source.includes("CommandGroup(replacing: .help)"), false, "must not replace AppKit Help search");
  assert.match(
    source,
    /CommandGroup\(after:\s*\.textEditing\)\s*\{[\s\S]*?Button\("Find in Task…"\)\s*\{\s*manager\.activeMainCoordinator\?\.emitShortcut\(\.findInTask\)\s*\}\s*\.optionalKeyboardShortcut\(manager\.keyboardShortcut\(for:\s*\.findInTask\)\)/u,
  );
  assert.match(
    source,
    /CommandGroup\(before:\s*\.help\)\s*\{[\s\S]*?Button\("Keyboard Shortcuts"\)\s*\{\s*manager\.activeMainCoordinator\?\.emitShortcut\(\.showKeyboardShortcuts\)\s*\}\s*\.optionalKeyboardShortcut\(manager\.keyboardShortcut\(for:\s*\.showKeyboardShortcuts\)\)/u,
  );
});

test("OrvletMac Info.plist declares Finder document types, Services, and task-only Handoff activity", () => {
  const plist = buildInfoPlist("2026.11.18");
  assert.equal(plist.includes("<string>app.orvlet.task</string>"), true);
  assert.equal(plist.includes("<string>sendTextToOrvlet</string>"), true);
  assert.equal(plist.includes("<string>sendFilesToOrvlet</string>"), true);
  assert.equal(plist.includes("<string>public.item</string>"), true);
  assert.equal(plist.includes("<string>public.folder</string>"), true);
  assert.equal(plist.includes("<string>public.data</string>"), false, "must never claim wildcard public.data");
});

test("MAC-18: parseBuildArgs stays backwards-compatible by default and parses --with-helpers & --stage-release", () => {
  assert.deepEqual(parseBuildArgs([]), { help: false, withRuntime: false, withHelpers: false, stageReleaseDir: null });
  assert.deepEqual(parseBuildArgs(["--with-runtime", "--with-helpers", "--stage-release", "/tmp/stage"]), {
    help: false, withRuntime: true, withHelpers: true, stageReleaseDir: "/tmp/stage",
  });
  assert.deepEqual(parseBuildArgs(["--stage-release=/tmp/stage2"]), {
    help: false, withRuntime: false, withHelpers: false, stageReleaseDir: "/tmp/stage2",
  });
  assert.throws(() => parseBuildArgs(["--stage-release"]), /requires a destination directory/);
  assert.throws(() => parseBuildArgs(["--unknown-flag"]), /Unknown build option/);
});

test("MAC-18: --with-helpers stages available helpers into Contents/Resources/helpers/ with zero JIT and nested verification", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "orvlet-mac-helpers-"));
  try {
    const fakeRepo = join(workDir, "repo");
    const resourcesDir = join(workDir, "OrvletMac.app/Contents/Resources");
    await mkdir(resourcesDir, { recursive: true });
    for (const rel of [
      "packages/desktop/resources/voice/orvlet-voice",
      "packages/desktop/resources/mac-kit/orvlet-mac-kit",
      "packages/desktop/resources/pdf-text/orvlet-pdf-text",
    ]) {
      await mkdir(join(fakeRepo, rel, ".."), { recursive: true });
      await writeFile(join(fakeRepo, rel), `binary:${rel}`);
    }

    const plan = planNativeHelperStaging(resourcesDir, fakeRepo);
    assert.deepEqual(plan.map((item) => item.name), [
      "orvlet-device-owner-auth", "orvlet-mac-kit", "orvlet-pdf-text", "orvlet-spotlight", "orvlet-voice",
    ]);
    assert.equal(plan.every((item) => item.jitAllowed === false), true);
    assert.equal(plan.every((item) => item.destination.startsWith(join(resourcesDir, "helpers"))), true);

    const signed = [];
    const verified = [];
    const checked = [];
    const inventory = await stageNativeHelpers(resourcesDir, {
      repoRoot: fakeRepo,
      checkLibraries: (target) => checked.push(target),
      sign: (target, opts) => signed.push({ target, entitlementKind: opts.entitlementKind }),
      verify: (target) => verified.push(target),
    });

    const byName = new Map(inventory.map((item) => [item.name, item]));
    assert.equal(byName.get("orvlet-voice")?.status, "staged");
    assert.equal(byName.get("orvlet-voice")?.entitlementKind, "voice");
    assert.equal(byName.get("orvlet-mac-kit")?.status, "staged");
    assert.equal(byName.get("orvlet-mac-kit")?.entitlementKind, "host");
    assert.equal(byName.get("orvlet-pdf-text")?.status, "staged");
    assert.equal(byName.get("orvlet-spotlight")?.status, "absent");
    assert.equal(byName.get("orvlet-device-owner-auth")?.status, "absent");
    assert.equal(inventory.every((item) => item.jitAllowed === false), true);
    assert.equal(signed.length, 3);
    assert.equal(signed.every((entry) => entry.entitlementKind !== "node-runtime"), true);
    assert.equal(verified.length, 3);
    assert.equal(checked.length, 3);
    assert.equal(existsSync(join(resourcesDir, "helpers/orvlet-voice")), true);
    assert.equal(existsSync(join(resourcesDir, "helpers/orvlet-spotlight")), false);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("MAC-18: --stage-release writes a deterministic qualification manifest with SHA-256 digests and Electron floor comparison", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "orvlet-mac-stage-"));
  try {
    const bundleDir = await createFixtureBundle(workDir, { withRuntime: true, withHelpers: true });
    const stageA = join(workDir, "stage-a");
    const stageB = join(workDir, "stage-b");
    const helpers = [
      { name: "orvlet-voice", status: "staged", relativePath: "Contents/Resources/helpers/orvlet-voice", entitlementKind: "voice", jitAllowed: false, sha256: "abc", sizeBytes: 12 },
      { name: "orvlet-mac-kit", status: "staged", relativePath: "Contents/Resources/helpers/orvlet-mac-kit", entitlementKind: "host", jitAllowed: false, sha256: "def", sizeBytes: 14 },
    ];
    const opts = {
      bundleDir, version: "2026.11.18", signIdentity: "Developer ID Application: Example (TEAM123456)",
      withRuntime: true, withHelpers: true, helpers, repoRoot: REPO_ROOT,
    };
    const first = await stageReleaseQualification(stageA, opts);
    const second = await stageReleaseQualification(stageB, opts);
    assert.equal(first.manifestPath, join(stageA, RELEASE_MANIFEST_FILENAME));

    const textA = await readFile(first.manifestPath, "utf8");
    const textB = await readFile(second.manifestPath, "utf8");
    assert.equal(textA, textB, "release qualification manifest must be byte-for-byte deterministic");

    const parsed = JSON.parse(textA);
    assert.equal(parsed.bundleIdentifier, ORVLET_MAC_BUNDLE_ID);
    assert.equal(parsed.lsMinimumSystemVersion, ORVLET_MAC_MINIMUM_MACOS);
    assert.equal(parsed.signing.mode, "developer-id-hardened-runtime");
    assert.equal(parsed.signing.hostJitAllowed, false);
    assert.equal(parsed.signing.nodeRuntimeStaged, true);
    assert.equal(parsed.deploymentFloorComparison.orvletMacMinimumSystemVersion, "15.0");
    assert.equal(parsed.deploymentFloorComparison.electronMinimumSystemVersion, "27.0");
    assert.equal(parsed.deploymentFloorComparison.aligned, false);
    assert.deepEqual(parsed.helpers.map((item) => item.name), ["orvlet-mac-kit", "orvlet-voice"]);
    assert.match(parsed.digests.bundleTreeSha256, /^[0-9a-f]{64}$/u);
    assert.equal(parsed.digests.files.some((entry) => entry.path === "Contents/Info.plist"), true);
    assert.equal(parsed.digests.files.some((entry) => entry.path === "Contents/MacOS/OrvletMac"), true);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("MAC-18: qualify-orvlet-mac.mjs --dry-run runs pure-CPU, reports 15.0 vs 27.0 floor, and never fabricates benchmark metrics", () => {
  const stdout = execFileSync(
    process.execPath,
    [join(REPO_ROOT, "scripts/qualify-orvlet-mac.mjs"), "--dry-run", "--json"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  const report = JSON.parse(stdout);
  assert.equal(report.ok, true);
  assert.equal(report.mode, "dry-run");
  assert.equal(report.checks.bundleStructure.status, "pass");
  assert.equal(report.checks.bundleStructure.requiredKeysPresent, true);
  assert.equal(report.checks.deploymentFloor.orvletMacMinimumSystemVersion, "15.0");
  assert.equal(report.checks.deploymentFloor.electronMinimumSystemVersion, "27.0");
  assert.equal(report.checks.deploymentFloor.aligned, false);
  assert.equal(report.checks.hardenedEntitlements.status, "pass");
  assert.equal(report.checks.hardenedEntitlements.swiftHostJitAllowed, false);
  assert.equal(report.checks.offlineAndProfileContinuity.status, "pass");
  assert.equal(report.checks.offlineAndProfileContinuity.separateProfileRoot, true);
  assert.deepEqual(report.checks.liveBenchmarkSchema.requiredFields, [...LIVE_BENCHMARK_REQUIRED_FIELDS]);
  assert.equal(report.checks.liveBenchmarkSchema.record.status, "unmeasured");
  assert.equal(report.checks.liveBenchmarkSchema.record.sameMacHardware, null);
  assert.equal(report.checks.liveBenchmarkSchema.record.targets.orvletMac.idleRssBytes, null);
});

test("MAC-18: qualify-orvlet-mac.mjs --bundle audits valid bundles and rejects entitlement, sound, or offline violations", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "orvlet-mac-qualify-"));
  try {
    const goodBundle = await createFixtureBundle(workDir, { withRuntime: true, withHelpers: true });
    const passReport = await qualifyOrvletMac({
      bundlePath: goodBundle,
      repoRoot: REPO_ROOT,
      readBinaryEntitlements: (target) => (target.endsWith("/bin/node")
        ? "<dict><key>com.apple.security.cs.allow-jit</key><true/></dict>"
        : "<dict/>"),
    });
    assert.equal(passReport.ok, true);
    assert.equal(passReport.checks.bundleStructure.runtimeStaged, true);
    assert.deepEqual(passReport.checks.bundleStructure.stagedHelpers, ["orvlet-mac-kit", "orvlet-voice"]);

    // Swift host with JIT entitlement MUST fail hardenedEntitlements.
    const jitHostReport = await qualifyOrvletMac({
      bundlePath: goodBundle,
      repoRoot: REPO_ROOT,
      readBinaryEntitlements: (target) => (target.endsWith("/MacOS/OrvletMac")
        ? "<dict><key>com.apple.security.cs.allow-jit</key><true/></dict>"
        : "<dict/>"),
    });
    assert.equal(jitHostReport.ok, false);
    assert.equal(jitHostReport.checks.hardenedEntitlements.status, "fail");

    // Helper with JIT entitlement MUST fail hardenedEntitlements.
    const jitHelperReport = await qualifyOrvletMac({
      bundlePath: goodBundle,
      repoRoot: REPO_ROOT,
      readBinaryEntitlements: (target) => (target.endsWith("/helpers/orvlet-mac-kit")
        ? "<dict><key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/></dict>"
        : "<dict/>"),
    });
    assert.equal(jitHelperReport.ok, false);
    assert.equal(jitHelperReport.checks.hardenedEntitlements.status, "fail");

    // Misplaced sound under Resources/Sounds/ and NSAllowsArbitraryLoads MUST fail.
    const badDir = join(workDir, "bad");
    await mkdir(badDir, { recursive: true });
    const badPlist = buildInfoPlist("2026.11.18").replace(
      "<key>NSAllowsLocalNetworking</key><true/>",
      "<key>NSAllowsArbitraryLoads</key><true/>",
    );
    const badBundle = await createFixtureBundle(badDir, { plistOverride: badPlist, misplacedSound: true });
    const badReport = await qualifyOrvletMac({ bundlePath: badBundle, repoRoot: REPO_ROOT, readBinaryEntitlements: () => "<dict/>" });
    assert.equal(badReport.ok, false);
    assert.equal(badReport.checks.bundleStructure.status, "fail");
    assert.equal(badReport.checks.offlineAndProfileContinuity.status, "fail");
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("MAC-18: the bundle CLI reports each binary whose signature cannot be inspected", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "orvlet-mac-unsigned-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const bundle = await createFixtureBundle(workDir, { withRuntime: true, withHelpers: true });
  const result = await run(process.execPath, [join(REPO_ROOT, "scripts/qualify-orvlet-mac.mjs"), "--bundle", bundle, "--json"])
    .catch((error) => error);
  assert.equal(result.code, 1);
  const report = JSON.parse(result.stdout);
  const check = report.checks.hardenedEntitlements;
  assert.equal(report.ok, false);
  assert.equal(check.status, "fail");
  assert.deepEqual(check.inspectedBinaries, []);
  for (const path of ["Contents/MacOS/OrvletMac", "Contents/Resources/helpers/orvlet-mac-kit",
    "Contents/Resources/helpers/orvlet-voice", "Contents/Resources/bin/node"]) {
    assert.ok(check.issues.some((issue) => issue.includes(path)), path);
  }
});

test("MAC-18: macOS accepts an entitlement-free signature and detects a changed signed plist", { skip: process.platform !== "darwin" }, async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "orvlet-mac-signed-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const bundle = await createFixtureBundle(workDir);
  const host = "Contents/MacOS/OrvletMac";
  await copyFile("/usr/bin/true", join(bundle, host));
  await run("/usr/bin/codesign", ["--force", "--sign", "-", bundle]);
  const report = await qualifyOrvletMac({ bundlePath: bundle });
  assert.equal(report.ok, true, JSON.stringify(report.checks.hardenedEntitlements.issues));
  assert.deepEqual(report.checks.hardenedEntitlements.inspectedBinaries, [
    { path: host, jitAllowed: false, forbiddenFound: [] },
  ]);
  await writeFile(join(bundle, "Contents/Info.plist"), buildInfoPlist("2026.11.19"));
  const changed = await qualifyOrvletMac({ bundlePath: bundle });
  assert.equal(changed.checks.bundleStructure.status, "pass");
  assert.equal(changed.checks.hardenedEntitlements.status, "fail");
  assert.equal(changed.ok, false);
});

test("MAC-18: live benchmark comparison schema validates honest side-by-side records and rejects fabricated numbers", () => {
  const empty = createUnmeasuredBenchmarkComparison();
  assert.equal(validateBenchmarkComparisonRecord(empty).valid, true);

  const fabricatedUnmeasured = structuredClone(empty);
  fabricatedUnmeasured.targets.orvletMac.idleRssBytes = 123_456;
  assert.equal(validateBenchmarkComparisonRecord(fabricatedUnmeasured).valid, false);

  const missingHardwareMatch = {
    schema: 1, status: "measured", sameMacHardware: false, sameWorkspaceKey: "/tmp/ws",
    targets: {
      electron: { idleRssBytes: 400_000_000, coldLaunchMs: 1200, firstThemedPaintMs: 650, hostReadyMs: 900 },
      orvletMac: { idleRssBytes: 180_000_000, coldLaunchMs: 420, firstThemedPaintMs: 260, hostReadyMs: 510 },
    },
  };
  assert.equal(validateBenchmarkComparisonRecord(missingHardwareMatch).valid, false);

  const validMeasured = { ...missingHardwareMatch, sameMacHardware: true };
  const result = validateBenchmarkComparisonRecord(validMeasured);
  assert.equal(result.valid, true);
  assert.deepEqual(result.deltas, {
    idleRssBytes: -220_000_000, coldLaunchMs: -780, firstThemedPaintMs: -390, hostReadyMs: -390,
  });
});
