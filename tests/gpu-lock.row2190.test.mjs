// Row 2190: two GPU runs started together never overlap — the second waits, reports, or
// gives up; a dead owner's lock is broken; a live holder is never preempted.
// Run with: node --test tests/gpu-lock.row2190.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  acquireGpuLock,
  isPidAlive,
  readLockRecord,
  releaseGpuLock,
  tryCreateLock,
} from "../scripts/gpu-lock.mjs";

const exec = promisify(execFile);
const CLI = fileURLToPath(new URL("../scripts/gpu-lock.mjs", import.meta.url));
const DEAD_PID = 2_147_483_646;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-gpu-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, lockPath: join(dir, "gpu.lock") };
}

function lockEnv(lockPath) {
  return { ...process.env, ORVLET_GPU_LOCK: lockPath };
}

test("a held lock makes the second acquisition wait, then succeed after release", async (t) => {
  const { lockPath } = await fixture(t);
  const first = await acquireGpuLock({ lockPath, label: "first", waitMs: 0 });
  assert.equal(first.acquired, true);
  const waits = [];
  const secondPromise = acquireGpuLock({
    lockPath,
    label: "second",
    waitMs: 5_000,
    onWait: (holder) => waits.push(holder?.label),
  });
  await sleep(350);
  assert.deepEqual(waits, ["first"], "the wait reports the holder");
  releaseGpuLock(lockPath, first.record);
  const second = await secondPromise;
  assert.equal(second.acquired, true);
  releaseGpuLock(lockPath, second.record);
});

test("the wait budget gives up and names the holder", async (t) => {
  const { lockPath } = await fixture(t);
  const first = await acquireGpuLock({ lockPath, label: "holder-run", waitMs: 0 });
  const started = Date.now();
  const second = await acquireGpuLock({ lockPath, label: "waiter", waitMs: 300 });
  assert.equal(second.acquired, false);
  assert.equal(second.holder?.label, "holder-run");
  assert.ok(Date.now() - started >= 300);
  releaseGpuLock(lockPath, first.record);
});

test("a dead owner's lock is broken immediately", async (t) => {
  const { lockPath } = await fixture(t);
  await writeFile(
    lockPath,
    `${JSON.stringify({ pid: DEAD_PID, label: "crashed", token: "stale", acquiredAt: new Date().toISOString() })}\n`,
  );
  const started = Date.now();
  const got = await acquireGpuLock({ lockPath, label: "next", waitMs: 5_000 });
  assert.equal(got.acquired, true);
  assert.ok(Date.now() - started < 1_000);
  assert.equal(readLockRecord(lockPath)?.label, "next");
  releaseGpuLock(lockPath, got.record);
});

test("release never deletes a successor's lock (token check)", async (t) => {
  const { lockPath } = await fixture(t);
  const first = await acquireGpuLock({ lockPath, label: "first", waitMs: 0 });
  // Simulate a stale-break: the file now belongs to a successor.
  const successor = { pid: process.pid, label: "successor", token: "other-token", acquiredAt: new Date().toISOString() };
  await writeFile(lockPath, `${JSON.stringify(successor)}\n`);
  assert.equal(releaseGpuLock(lockPath, first.record), false);
  assert.equal(existsSync(lockPath), true);
  assert.equal(readLockRecord(lockPath)?.label, "successor");
});

test("tryCreateLock is exclusive and pid liveness is honest", async (t) => {
  const { lockPath } = await fixture(t);
  assert.equal(tryCreateLock(lockPath, { pid: 1 }), true);
  assert.equal(tryCreateLock(lockPath, { pid: 2 }), false);
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(DEAD_PID), false);
});

test("two CLI runs never overlap: starts and ends interleave strictly", async (t) => {
  const { dir, lockPath } = await fixture(t);
  const orderFile = join(dir, "order.txt");
  await writeFile(orderFile, "");
  const segment = (name, seconds) =>
    `echo ${name}-start >> ${orderFile}; sleep ${seconds}; echo ${name}-end >> ${orderFile}`;
  const run = (name, seconds) =>
    exec(process.execPath, [CLI, "--label", name, "--", "/bin/sh", "-c", segment(name, seconds)], {
      env: lockEnv(lockPath),
    }).then(() => appendFile(orderFile, ""));
  const [firstDone, secondDone] = await Promise.all([run("A", 1), run("B", 0)]);
  void firstDone;
  void secondDone;
  const order = (await readFile(orderFile, "utf8")).trim().split("\n");
  // Either run may win the lock; what must never happen is interleaving.
  assert.ok(
    JSON.stringify(order) === JSON.stringify(["A-start", "A-end", "B-start", "B-end"]) ||
      JSON.stringify(order) === JSON.stringify(["B-start", "B-end", "A-start", "A-end"]),
    `runs interleaved: ${order.join(", ")}`,
  );
});

test("CLI give-up: the command never starts and the holder is named", async (t) => {
  const { dir, lockPath } = await fixture(t);
  const marker = join(dir, "ran.txt");
  const first = await acquireGpuLock({ lockPath, label: "benchmark-1", waitMs: 0 });
  const error = await exec(
    process.execPath,
    [CLI, "--wait-ms", "250", "--label", "benchmark-2", "--", "/bin/sh", "-c", `echo ran > ${marker}`],
    { env: lockEnv(lockPath) },
  ).catch((caught) => caught);
  assert.equal(error.code, 1);
  assert.match(error.stderr ?? "", /giving up after 0s; the GPU is still held by pid \d+ \(benchmark-1\)/);
  assert.match(error.stderr ?? "", /waiting for the GPU lock held by pid \d+ \(benchmark-1\)/);
  assert.equal(existsSync(marker), false, "the second command never ran");
  releaseGpuLock(lockPath, first.record);
});

test("status reports the holder, then free after the run", async (t) => {
  const { lockPath } = await fixture(t);
  const held = await acquireGpuLock({ lockPath, label: "verify-run", waitMs: 0 });
  const { stdout } = await exec(process.execPath, [CLI, "status"], { env: lockEnv(lockPath) });
  assert.match(stdout, /held by pid \d+ \(verify-run\)/);
  releaseGpuLock(lockPath, held.record);
  const { stdout: free } = await exec(process.execPath, [CLI, "status"], { env: lockEnv(lockPath) });
  assert.match(free, /gpu lock is free/);
});
