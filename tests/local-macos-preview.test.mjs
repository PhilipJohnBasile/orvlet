import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { resolveMacSigningPolicy } from "../packages/desktop/scripts/mac-signing-policy.mjs";

const context = { flavor: "preview", targetOs: "darwin", hostOs: "darwin" };
const localEnv = { ORVLET_MAC_ADHOC_PREVIEW: "1" };
const certificate = "Example Developer (SYNTHETIC)";

test("local ad-hoc signing is explicit and signs nested preview resources", () => {
  assert.deepEqual(resolveMacSigningPolicy({ ...context, env: localEnv }), {
    identity: "-", hardenedRuntime: false, notarize: false, signIgnore: [], forceCodeSigning: false,
  });
  for (const env of [{}, { ORVLET_MAC_ADHOC_PREVIEW: "0" }, { APPLE_SIGNING_IDENTITY: certificate }]) {
    const policy = resolveMacSigningPolicy({ ...context, env });
    assert.equal(policy.identity, null);
    assert.equal(policy.hardenedRuntime, false);
    assert.equal(policy.notarize, false);
    assert.equal(policy.signIgnore.length, 1);
  }
});

test("local preview mode cannot weaken release signing or target another platform", () => {
  assert.throws(() => resolveMacSigningPolicy({
    ...context, env: { ...localEnv, ORVLET_ENABLE_MAC_SIGN: "1", APPLE_SIGNING_IDENTITY: certificate },
  }), /cannot be combined/);
  for (const overrides of [{ flavor: "production" }, { targetOs: "win32" }, { hostOs: "linux" }]) {
    assert.throws(() => resolveMacSigningPolicy({ ...context, ...overrides, env: localEnv }), /macOS Preview build/);
  }
  assert.throws(() => resolveMacSigningPolicy({ ...context, env: { ORVLET_MAC_ADHOC_PREVIEW: "true" } }), /must be 1 or 0/);
});

test("release signing keeps its existing certificate normalization, entitlements policy and resource exclusions", () => {
  for (const identityEnv of [{ APPLE_SIGNING_IDENTITY: `Developer ID Application: ${certificate}` }, { CSC_NAME: certificate }]) {
    const policy = resolveMacSigningPolicy({ ...context, env: { ORVLET_ENABLE_MAC_SIGN: "1", ...identityEnv } });
    assert.equal(policy.identity, certificate);
    assert.equal(policy.hardenedRuntime, true);
    assert.equal(policy.notarize, false);
    assert.equal(policy.signIgnore.length, 1);
    assert.ok(policy.signIgnore.some((pattern) => new RegExp(pattern).test("/Orvlet.app/Contents/Resources/orvlet/helper")));
    assert.equal(
      policy.signIgnore.some((pattern) => new RegExp(pattern).test("/Orvlet.app/Contents/Resources/tools/orvlet-search/orvlet-search")),
      false,
    );
    assert.equal(
      policy.signIgnore.some((pattern) => new RegExp(pattern).test("/Orvlet.app/Contents/Resources/tools/ripgrep/rg")),
      false,
      "Contents/Resources/tools binaries must be signed for Apple notarization",
    );
    assert.equal(
      policy.signIgnore.some((pattern) => new RegExp(pattern).test("/Orvlet.app/Contents/Resources/tools/bfs/bfs")),
      false,
    );
    assert.equal(
      policy.signIgnore.some((pattern) => new RegExp(pattern).test("/Orvlet.app/Contents/Resources/tools/ugrep/ugrep")),
      false,
    );
  }
  assert.throws(() => resolveMacSigningPolicy({ ...context, env: { ORVLET_ENABLE_MAC_SIGN: "1" } }), /requires APPLE_SIGNING_IDENTITY or CSC_NAME/);
});

test("the real Electron Builder configuration applies local mode without changing notarization or entitlements", { skip: process.platform !== "darwin" }, () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { default: config } = await import('./packages/desktop/electron-builder.config.js');
    console.log(JSON.stringify({ appId: config.appId, productName: config.productName, mac: config.mac, forceCodeSigning: config.forceCodeSigning }));
  `], {
    cwd: new URL("../", import.meta.url),
    env: {
      ...process.env,
      ORVLET_ENV: "production", ORVLET_PREVIEW_IDENTITY: "1",
      ORVLET_MAC_ADHOC_PREVIEW: "1", ORVLET_ENABLE_MAC_SIGN: "0",
      ORVLET_TARGET_OS: "mac", ORVLET_TARGET_ARCH: "arm64",
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  assert.equal(config.appId, "dev.orvlet.app.preview");
  assert.equal(config.productName, "Orvlet Preview");
  assert.equal(config.mac.identity, "-");
  assert.equal(config.mac.hardenedRuntime, false);
  assert.equal(config.forceCodeSigning, false);
  assert.equal(config.mac.notarize, false);
  assert.equal(config.mac.gatekeeperAssess, false);
  assert.equal(config.mac.entitlements, "build/entitlements.mac.plist");
  assert.equal(config.mac.entitlementsInherit, "build/entitlements.mac.inherit.plist");
  assert.deepEqual(config.mac.signIgnore, []);
});

test("production macOS defaults to a certificate and refuses unsigned fallback", () => {
  const production = { ...context, flavor: "production" };
  const automatic = resolveMacSigningPolicy({ ...production, env: {} });
  assert.equal(automatic.identity, undefined, "let Electron Builder discover the Developer ID certificate");
  assert.equal(automatic.hardenedRuntime, true);
  assert.equal(automatic.forceCodeSigning, true);
  const selected = resolveMacSigningPolicy({ ...production, env: { APPLE_SIGNING_IDENTITY: `Developer ID Application: ${certificate}` } });
  assert.equal(selected.identity, certificate);
  assert.equal(selected.forceCodeSigning, true);
  const unsignedFixture = resolveMacSigningPolicy({ ...production, env: { ORVLET_ENABLE_MAC_SIGN: "0" } });
  assert.equal(unsignedFixture.identity, null);
  assert.equal(unsignedFixture.forceCodeSigning, false);
  assert.equal(unsignedFixture.hardenedRuntime, false);
});

test("production signing accepts only explicit binary flags and does not sign other targets", () => {
  for (const flag of ["true", "false", "yes"]) {
    assert.throws(() => resolveMacSigningPolicy({ ...context, flavor: "production", env: { ORVLET_ENABLE_MAC_SIGN: flag } }), /must be 1 or 0/);
  }
  const otherTarget = resolveMacSigningPolicy({ ...context, flavor: "production", targetOs: "linux", env: {} });
  assert.equal(otherTarget.identity, null);
  assert.equal(otherTarget.forceCodeSigning, false);
});
