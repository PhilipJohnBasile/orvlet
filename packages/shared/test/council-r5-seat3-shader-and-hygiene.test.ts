// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cwd = fileURLToPath(new URL("../../../", import.meta.url));
const options = { cwd, maxBuffer: 8 * 1024 * 1024 };

async function audit(script: string, ...args: string[]) {
  const { stdout } = await exec(process.execPath, [`scripts/${script}.mjs`, "--json", ...args], options);
  return JSON.parse(stdout);
}

async function git(...args: string[]) {
  const { stdout } = await exec("git", ["--no-optional-locks", ...args], options);
  return stdout;
}

test("shader CLI inventories the checkout and reports bounded validator diagnostics", async () => {
  const checkout = await audit("audit-metal-shaders");
  assert.equal(checkout.summary.fileCount, checkout.files.length);
  assert.equal(checkout.summary.cleanFileCount + checkout.summary.flaggedFileCount, checkout.files.length);

  const root = await mkdtemp(join(tmpdir(), "orvlet-shader-audit-"));
  try {
    await writeFile(join(root, "valid.metal"), "kernel void actual() {}\n// kernel void comment() {}\n");
    await writeFile(join(root, "splice.metal"), "/* comment */\n#define EXAMPLE \\\n1\n");
    const fixture = await audit("audit-metal-shaders", root);
    assert.deepEqual(fixture.summary, {
      fileCount: 2, entrypointCount: 1, validatedKernelCount: 1, cleanFileCount: 1, flaggedFileCount: 1,
    });
    assert.deepEqual(fixture.files[0].diagnostics, [
      { line: 2, precision: "line", reason: "Unsupported line splice" },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const corpus = process.env.ORVLET_SHADER_AUDIT_ROOT;
test("shader CLI scans at least 100 real native shaders", {
  skip: corpus ? false : "Set ORVLET_SHADER_AUDIT_ROOT to an existing populated native build tree.",
}, async () => {
  assert.ok(corpus);
  const report = await audit("audit-metal-shaders", corpus);
  assert.ok(report.summary.fileCount >= 100);
  assert.equal(report.files.length, report.summary.fileCount);
  assert.ok(report.summary.entrypointCount > 0);
  assert.equal(report.summary.cleanFileCount + report.summary.flaggedFileCount, report.files.length);
});

test("engine Speech references are covered by macOS 26 availability checks", async () => {
  const report = await audit("audit-macos-deployment-floors");
  const engine = report.packages.find((entry: { packageName: string }) => entry.packageName === "orvlet-engine");
  assert.ok(engine);
  assert.deepEqual(engine.unguardedSites, []);
  assert.ok(engine.guardedMacOS26SiteCount >= 10);
});

test("worktree CLI preserves registrations, refs and the current index", async () => {
  async function snapshot() {
    const [registrations, refs, indexPath] = await Promise.all([
      git("worktree", "list", "--porcelain", "-z"),
      git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"),
      git("rev-parse", "--path-format=absolute", "--git-path", "index"),
    ]);
    return { registrations, refs, index: await readFile(indexPath.trimEnd()) };
  }

  const before = await snapshot();
  const report = await audit("audit-worktree-hygiene");
  const after = await snapshot();
  assert.deepEqual(after, before);

  const registeredPaths = before.registrations.split("\0")
    .filter((field) => field.startsWith("worktree ")).map((field) => field.slice(9));
  assert.equal(report.primary.path, registeredPaths[0]);
  assert.deepEqual(report.worktrees.map((entry: { path: string }) => entry.path), registeredPaths.slice(1));
  assert.equal(report.summary.registeredCount, registeredPaths.length);
  assert.equal(report.summary.secondaryCount, registeredPaths.length - 1);
  for (const entry of report.worktrees) {
    assert.ok(entry.trackedDirtyCount === null || Number.isSafeInteger(entry.trackedDirtyCount));
    for (const command of entry.reviewCommands) {
      assert.ok(command.includes("status") || command.includes("log"));
      assert.ok(command.includes("--no-optional-locks"));
    }
  }
});
