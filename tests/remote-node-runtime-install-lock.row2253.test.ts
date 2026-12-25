// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2253: cross-process install lock for the pinned Node.js runtime (specs/model-download-locks.md).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withInstallLock } from "../packages/server/src/remote/remoteNodeRuntimeCache.ts";

test("concurrent installs of one version never overlap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-lock-"));
  try {
    let active = 0;
    let peak = 0;
    await Promise.all(
      [1, 2, 3, 4].map(() =>
        withInstallLock(dir, "v1", "darwin-arm64", undefined, async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 30));
          active -= 1;
        }, 10),
      ),
    );
    assert.equal(peak, 1);
    assert.equal(existsSync(join(dir, "node", ".lock-v1-darwin-arm64")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a lock left by a killed process is reclaimed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-lock-"));
  try {
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"]);
    const pid = child.pid as number;
    const lockDir = join(dir, "node", ".lock-v1-linux-x64");
    await mkdir(lockDir, { recursive: true });
    await writeFile(join(lockDir, "pid"), String(pid));
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    const result = await withInstallLock(dir, "v1", "linux-x64", undefined, async () => "ran", 10);
    assert.equal(result, "ran");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a live holder blocks until it releases", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-lock-"));
  try {
    const order: string[] = [];
    const first = withInstallLock(dir, "v2", "p", undefined, async () => {
      order.push("a-start");
      await new Promise((r) => setTimeout(r, 150));
      order.push("a-end");
    }, 10);
    await new Promise((r) => setTimeout(r, 30));
    const second = withInstallLock(dir, "v2", "p", undefined, async () => void order.push("b"), 10);
    await Promise.all([first, second]);
    assert.deepEqual(order, ["a-start", "a-end", "b"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
