// Run with: pnpm exec tsx --test tests/ios-simulator-viewer-window-matching.test.ts
// specs/ios-simulator-stream.md, "Simulator hosts": the native viewer selects the one window that
// shows the requested device in Simulator.app or Xcode 27's DeviceHub, and DeviceHub's guest content
// group is accepted as the simulated display. Compiles and runs the Swift protocol tests and builds
// the helper from its real source list; no window is captured and no input is posted.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const repoRoot = resolve(import.meta.dirname, "..");
const native = join(repoRoot, "packages", "desktop", "native", "ios-simulator-viewer");
const swiftAvailable = process.platform === "darwin" && spawnSync("/usr/bin/xcrun", ["-f", "swiftc"], { encoding: "utf8" }).status === 0;

test("viewer protocol and window-matching tests pass (Swift)", { skip: !swiftAvailable && "no Swift toolchain", timeout: 600_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-ios-viewer-tests-"));
  try {
    // Top-level test code must live in a file named main.swift when several files are compiled.
    copyFileSync(join(native, "protocol-tests.swift"), join(dir, "main.swift"));
    const binary = join(dir, "viewer-tests");
    const build = spawnSync(
      "/usr/bin/xcrun",
      ["swiftc", "-O", "-target", "arm64-apple-macos14.0", join(native, "Protocol.swift"), join(native, "WindowMatching.swift"), join(dir, "main.swift"), "-o", binary],
      { encoding: "utf8", timeout: 300_000 },
    );
    assert.equal(build.status, 0, build.stderr);
    const run = spawnSync(binary, [], { encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /\[ios-simulator-viewer\] protocol tests passed/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the viewer helper compiles from the build script's source list", { skip: !swiftAvailable && "no Swift toolchain", timeout: 600_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-ios-viewer-build-"));
  try {
    const script = readFileSync(join(repoRoot, "packages", "desktop", "scripts", "build-ios-simulator-viewer.mjs"), "utf8");
    const listed = [...(script.match(/const sources = \[(.*)\];/u)?.[1] ?? "").matchAll(/"([A-Za-z]+\.swift)"/gu)].map((match) => match[1]);
    assert.deepEqual(listed, ["Protocol.swift", "WindowMatching.swift", "AccessibilityGeometry.swift", "main.swift"]);
    const sources = listed.map((file) => join(native, file));
    const build = spawnSync(
      "/usr/bin/xcrun",
      ["swiftc", "-O", "-target", "arm64-apple-macos14.0", ...sources, "-o", join(dir, "orvlet-ios-simulator-viewer")],
      { encoding: "utf8", timeout: 300_000 },
    );
    assert.equal(build.status, 0, build.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
