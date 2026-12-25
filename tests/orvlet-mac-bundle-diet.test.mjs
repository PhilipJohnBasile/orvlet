// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Verifies MAC-22 OrvletMac.app bundle diet pruning, canonical notice deduplication, and auditor checks.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BUILD_ONLY_RUNTIME_EXCLUDES,
  auditOrvletMacBundle,
  shouldPruneStagedPackagePath,
} from "../scripts/audit-orvlet-mac-bundle.mjs";

test("MAC-22: bundle diet prunes build-only C++ sources/headers while preserving runtime binaries and licenses", async (t) => {
  assert.equal(BUILD_ONLY_RUNTIME_EXCLUDES.has("nan"), true);
  assert.equal(BUILD_ONLY_RUNTIME_EXCLUDES.has("node-addon-api"), true);
  assert.equal(BUILD_ONLY_RUNTIME_EXCLUDES.has("buildcheck"), true);
  assert.equal(BUILD_ONLY_RUNTIME_EXCLUDES.has("node-gyp"), true);

  assert.equal(shouldPruneStagedPackagePath("koffi", ["src", "koffi", "trampolines", "masm64.inc"]), true);
  assert.equal(shouldPruneStagedPackagePath("koffi", ["vendor", "node-addon-api", "napi-inl.h"]), true);
  assert.equal(shouldPruneStagedPackagePath("koffi", ["build", "koffi", "win32_x64", "koffi.node"]), true);
  assert.equal(shouldPruneStagedPackagePath("koffi", ["build", "koffi", "darwin_arm64", "koffi.node"]), false);
  assert.equal(shouldPruneStagedPackagePath("koffi", ["index.js"]), false);
  assert.equal(shouldPruneStagedPackagePath("koffi", ["LICENSE.txt"]), false);
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["src", "unix", "pty.cc"]), true);
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["build", "Release", "obj.target", "pty.o"]), true);
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["prebuilds", "darwin-arm64", "pty.node"]), false);
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["prebuilds", "win32-x64", "conpty.node"]), true);
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["LICENSE"]), false);

  // Cross-OS win32-x64 diet (#3441): prunes 55.3 MB of .pdb debug symbols and darwin prebuilds while keeping win32-x64 binaries.
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["prebuilds", "win32-x64", "conpty.pdb"], "win32-x64"), true);
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["prebuilds", "win32-x64", "conpty.node"], "win32-x64"), false);
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["prebuilds", "darwin-arm64", "pty.node"], "win32-x64"), true);
  assert.equal(shouldPruneStagedPackagePath("koffi", ["build", "koffi", "win32_x64", "koffi.node"], "win32-x64"), false);
  assert.equal(shouldPruneStagedPackagePath("koffi", ["build", "koffi", "darwin_arm64", "koffi.node"], "win32-x64"), true);

  // MAC-25 deep runtime diet: prune Windows ConPTY on macOS, browser UMD bundles, tsbuildinfo, and non-Node edge adapters while keeping ABI binaries & licenses.
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["third_party", "conpty", "1.23.251008001", "win10-x64", "OpenConsole.exe"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["third_party", "conpty", "1.23.251008001", "win10-x64", "OpenConsole.exe"], "win32-x64"), false);
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["build", "Release", "pty.node"], "darwin-arm64"), false);
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["build", "Makefile"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["lib", "unixTerminal.test.js"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("node-forge", ["dist", "forge.all.min.js"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("node-forge", ["lib", "index.js"], "darwin-arm64"), false);
  assert.equal(shouldPruneStagedPackagePath("yaml", ["browser", "dist", "index.js"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("yaml", ["dist", "index.js"], "darwin-arm64"), false);
  assert.equal(shouldPruneStagedPackagePath("hono", ["dist", "tsconfig.build.tsbuildinfo"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("hono", ["dist", "adapter", "aws-lambda", "handler.js"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("ssh2", ["README.md"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("ssh2", ["LICENSE"], "darwin-arm64"), false);

  // MAC-25 deep runtime diet: prune Windows ConPTY on macOS, browser UMD bundles, tsbuildinfo, and non-Node edge adapters while keeping ABI binaries & licenses.
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["third_party", "conpty", "1.23.251008001", "win10-x64", "OpenConsole.exe"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["third_party", "conpty", "1.23.251008001", "win10-x64", "OpenConsole.exe"], "win32-x64"), false);
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["build", "Release", "pty.node"], "darwin-arm64"), false);
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["build", "Makefile"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("node-pty", ["lib", "unixTerminal.test.js"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("node-forge", ["dist", "forge.all.min.js"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("node-forge", ["lib", "index.js"], "darwin-arm64"), false);
  assert.equal(shouldPruneStagedPackagePath("yaml", ["browser", "dist", "index.js"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("yaml", ["dist", "index.js"], "darwin-arm64"), false);
  assert.equal(shouldPruneStagedPackagePath("hono", ["dist", "tsconfig.build.tsbuildinfo"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("hono", ["dist", "adapter", "aws-lambda", "handler.js"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("ssh2", ["README.md"], "darwin-arm64"), true);
  assert.equal(shouldPruneStagedPackagePath("ssh2", ["LICENSE"], "darwin-arm64"), false);

  const workDir = await mkdtemp(join(tmpdir(), "orvlet-mac-diet-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const bundle = join(workDir, "OrvletMac.app");
  const resources = join(bundle, "Contents/Resources");
  await mkdir(join(bundle, "Contents/MacOS"), { recursive: true });
  await mkdir(resources, { recursive: true });
  await writeFile(join(bundle, "Contents/MacOS/OrvletMac"), "mach-o");
  await writeFile(join(resources, "THIRD-PARTY-NOTICES.md"), "canonical-notices");

  const cleanReport = await auditOrvletMacBundle(bundle);
  assert.equal(cleanReport.duplicateNoticeCount, 0);
  assert.equal(cleanReport.prunableCount, 0);
  assert.equal(cleanReport.reclaimableBytes, 0);

  await mkdir(join(resources, "web"), { recursive: true });
  await writeFile(join(resources, "web/THIRD-PARTY-NOTICES.md"), "duplicate-notices");
  await mkdir(join(resources, "node_modules/nan"), { recursive: true });
  await writeFile(join(resources, "node_modules/nan/nan.h"), "// header");
  const bloatedReport = await auditOrvletMacBundle(bundle);
  assert.equal(bloatedReport.duplicateNoticeCount, 1);
  assert.equal(bloatedReport.prunableCount, 1);
  assert.ok(bloatedReport.reclaimableBytes > 0);
});
