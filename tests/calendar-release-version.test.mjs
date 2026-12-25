import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { resolveReleaseIdentity } from "../scripts/release-version.mjs";
import { collectBuildMetadata, getBuildMetadata } from "../packages/desktop/scripts/build-metadata.mjs";
import { readRootPackageVersion, readCliBuildVersion, resolveBuildOptions } from "../apps/orvlet-cli/packages/cli/scripts/build.mjs";

test("calendar identity keeps all four public parts with package and Apple projections", () => {
  for (const [version, daily] of [["2026.10.3.1", "1"], ["2026.10.3.2", "2"], ["2026.10.3.10", "10"]]) {
    assert.deepEqual(resolveReleaseIdentity({ version: "2026.10.3", orvletReleaseVersion: version }), {
      appVersion: version, packageVersion: "2026.10.3", bundleShortVersion: "2026.10.3", buildVersion: daily,
    });
  }
  assert.equal(resolveReleaseIdentity({ version: "2028.2.29", orvletReleaseVersion: "2028.2.29.1" }).buildVersion, "1");
  assert.equal(resolveReleaseIdentity({ version: "2026.10.4", orvletReleaseVersion: "2026.10.4.1" }).appVersion, "2026.10.4.1");
});

test("invalid calendar identities and mismatched package projections are refused", () => {
  for (const version of ["2026.2.29.1", "2026.2.30.1", "2026.13.3.1", "2026.10.0.1", "2026.10.3.0",
    "2026.10.3.01", "2026.010.3.1", "2026.10.3.10000", "2026.10.3", "2026.10.3.1-beta", null]) {
    assert.throws(() => resolveReleaseIdentity({ version: "2026.10.3", orvletReleaseVersion: version }), /valid year\.month\.day/u);
  }
  assert.throws(() => resolveReleaseIdentity({ version: "3.14.0", orvletReleaseVersion: "2026.10.3.1" }), /three-part date/u);
  assert.throws(() => resolveReleaseIdentity({ orvletReleaseVersion: "2026.10.3.1" }), /non-empty/u);
});

test("historical manifest fixtures retain their recorded semantic version", () => {
  assert.deepEqual(resolveReleaseIdentity({ version: "3.14.0" }), {
    appVersion: "3.14.0", packageVersion: "3.14.0", bundleShortVersion: "3.14.0",
  });
});

test("metadata and bundled CLI share the canonical root release instead of the package projection", async () => {
  const root = new URL("../", import.meta.url);
  const manifest = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
  const identity = resolveReleaseIdentity(manifest);
  for (const metadata of [collectBuildMetadata(), getBuildMetadata()]) {
    for (const [field, value] of Object.entries(identity)) assert.equal(metadata[field], value);
    assert.match(metadata.buildCommitId, /^[0-9a-f]{8,40}$/u);
  }
  assert.equal(await readRootPackageVersion({ root: root.pathname }), identity.appVersion);
  assert.equal(await readCliBuildVersion(resolveBuildOptions(["--desktop-agent"])), identity.appVersion);
  const cliManifest = JSON.parse(await readFile(new URL("apps/orvlet-cli/package.json", root), "utf8"));
  assert.equal(await readCliBuildVersion(resolveBuildOptions([])), cliManifest.version);
});

test("packaging preserves the calendar identity and incompatible release automation refuses it", async () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { default: config } = await import('./packages/desktop/electron-builder.config.js');
    console.log(JSON.stringify({ extra: config.extraMetadata, build: config.buildVersion, short: config.mac.bundleShortVersion,
      full: config.mac.extendInfo.OrvletReleaseVersion, info: config.mac.extendInfo.CFBundleGetInfoString,
      minimum: config.mac.minimumSystemVersion, artifact: config.mac.artifactName }));
  `], { cwd: new URL("../", import.meta.url), env: { ...process.env, ORVLET_ENV: "production",
    ORVLET_TARGET_OS: "mac", ORVLET_TARGET_ARCH: "arm64", ORVLET_PREVIEW_IDENTITY: "0",
    ORVLET_MAC_ADHOC_PREVIEW: "0", ORVLET_ENABLE_MAC_SIGN: "0" }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  const identity = resolveReleaseIdentity(JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")));
  assert.equal(config.extra.version, identity.packageVersion);
  assert.equal(config.extra.orvletReleaseVersion, identity.appVersion);
  assert.equal(config.short, identity.bundleShortVersion);
  assert.equal(config.build, identity.buildVersion);
  assert.equal(config.full, identity.appVersion);
  assert.equal(config.info, `Orvlet ${identity.appVersion}`);
  assert.equal(config.minimum, "27.0");
  assert.ok(config.artifact.includes(identity.appVersion));
  await assert.rejects(import("../.release-it.mjs"), /release-it normalizes four-part versions to semver/u);
});
