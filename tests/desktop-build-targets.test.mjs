// Desktop build targets (specs/standalone-desktop.md, "Platform support"): macOS on Apple Silicon
// (darwin-arm64, M1-M#) only; Intel Macs, Linux desktop packages, and Windows are refused.
// The standalone CLI keeps its Linux targets for remote SSH/Docker hosts.
import assert from "node:assert/strict";
import test from "node:test";
import { getTargetPlatform } from "../packages/desktop/scripts/target-platform.mjs";
import {
  createDesktopNativePackagePrunePatterns,
  findDesktopNativePackageViolations,
} from "../packages/desktop/scripts/desktop-native-package-policy.mjs";
import { supportedTargets } from "../apps/orvlet-cli/packages/cli/scripts/sea-targets.mjs";

function withTargetEnv(os, arch, run) {
  const previous = { os: process.env.ORVLET_TARGET_OS, arch: process.env.ORVLET_TARGET_ARCH };
  process.env.ORVLET_TARGET_OS = os;
  process.env.ORVLET_TARGET_ARCH = arch;
  try {
    return run();
  } finally {
    for (const [key, value] of [
      ["ORVLET_TARGET_OS", previous.os],
      ["ORVLET_TARGET_ARCH", previous.arch],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("desktop targets are darwin-arm64 only; Intel Macs, Linux desktop, and Windows are refused", () => {
  assert.equal(withTargetEnv("mac", "arm64", () => getTargetPlatform().key), "darwin-arm64");
  assert.equal(withTargetEnv("darwin", "aarch64", () => getTargetPlatform().key), "darwin-arm64");
  for (const arch of ["x64", "x86_64", "amd64"]) {
    assert.throws(() => withTargetEnv("mac", arch, () => getTargetPlatform()), /Apple Silicon only/);
  }
  assert.throws(() => withTargetEnv("linux", "x64", () => getTargetPlatform()), /macOS on Apple Silicon only/);
  assert.throws(() => withTargetEnv("linux", "arm64", () => getTargetPlatform()), /macOS on Apple Silicon only/);
  assert.throws(() => withTargetEnv("win32", "x64", () => getTargetPlatform()), /macOS on Apple Silicon only/);
});

test("desktop packaging refuses non-darwin-arm64 platforms and prunes every other node-pty prebuild", () => {
  for (const rejected of ["darwin-x64", "linux-x64", "linux-arm64", "win32-x64"]) {
    assert.throws(() => createDesktopNativePackagePrunePatterns(rejected), /Unsupported/);
    assert.throws(() => findDesktopNativePackageViolations([], rejected), /Unsupported/);
  }
  const patterns = createDesktopNativePackagePrunePatterns("darwin-arm64");
  for (const key of ["darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]) {
    assert.ok(patterns.includes(`!node_modules/node-pty/prebuilds/${key}/**`), key);
  }
  assert.ok(!patterns.includes("!node_modules/node-pty/prebuilds/darwin-arm64/**"));
  assert.deepEqual(
    findDesktopNativePackageViolations(
      [{ packState: "unpack", path: "/node_modules/node-pty/prebuilds/darwin-x64/pty.node" }],
      "darwin-arm64",
    ).length,
    1,
  );
});

test("the desktop keeps only its own @ast-grep/napi prebuild, unpacked", () => {
  const patterns = createDesktopNativePackagePrunePatterns("darwin-arm64");
  for (const key of ["darwin-x64", "linux-arm64-gnu", "linux-arm64-musl", "linux-x64-gnu", "linux-x64-musl"]) {
    assert.ok(patterns.includes(`!node_modules/@ast-grep/napi-${key}/**`), key);
  }
  assert.ok(!patterns.includes("!node_modules/@ast-grep/napi-darwin-arm64/**"));
  const own = "/node_modules/@ast-grep/napi-darwin-arm64/ast-grep-napi.darwin-arm64.node";
  assert.deepEqual(findDesktopNativePackageViolations([{ packState: "unpack", path: own }], "darwin-arm64"), []);
  assert.equal(findDesktopNativePackageViolations([{ packState: "pack", path: own }], "darwin-arm64").length, 1);
  assert.equal(
    findDesktopNativePackageViolations(
      [{ packState: "unpack", path: "/node_modules/@ast-grep/napi-linux-x64-gnu/ast-grep-napi.linux-x64-gnu.node" }],
      "darwin-arm64",
    ).length,
    1,
  );
});

test("the file editor's Tree-sitter grammar packages stay out of app.asar", () => {
  const patterns = createDesktopNativePackagePrunePatterns("darwin-arm64");
  assert.ok(patterns.includes("!node_modules/tree-sitter-*/**"));
  const binding = "/node_modules/tree-sitter-javascript/prebuilds/darwin-arm64/tree-sitter-javascript.node";
  assert.equal(findDesktopNativePackageViolations([{ packState: "unpack", path: binding }], "darwin-arm64").length, 1);
  assert.deepEqual(
    findDesktopNativePackageViolations([{ packState: "pack", path: "/node_modules/web-tree-sitter/package.json" }], "darwin-arm64"),
    [],
  );
});

test("the standalone CLI builds for Apple Silicon and keeps its Linux remote-host targets", () => {
  assert.deepEqual([...supportedTargets], ["darwin-arm64", "linux-arm64", "linux-x64"]);
});
