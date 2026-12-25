#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Machine-wide GPU lock for benchmark and verification runs (row 2190,
// specs/acceptance-pipeline.md): two runs started together never overlap — the second waits
// on one lock file, reports the wait (holder label and pid), and gives up after its wait
// budget. A lock whose owner pid is proven dead is broken at once; a live holder is never
// preempted.
//   node scripts/gpu-lock.mjs [--wait-ms N] [--label text] -- <command> [args...]
//   node scripts/gpu-lock.mjs status [--json]

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const GPU_LOCK_ENV = "ORVLET_GPU_LOCK";
export const DEFAULT_WAIT_MS = 600_000;
const POLL_MS = 100;
const WAIT_REPORT_MS = 5_000;

export function defaultLockPath(env = process.env) {
  return env[GPU_LOCK_ENV] || join(homedir(), ".orvlet", "gpu.lock");
}

export function isPidAlive(pid, killFn = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killFn(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** Parse a lock owner record; null when the file is absent or unreadable. */
export function readLockRecord(lockPath) {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
    if (Number.isInteger(parsed?.pid)) return parsed;
    return null;
  } catch {
    return null;
  }
}

/** One acquisition attempt: creates the lock file exclusively with our owner record. */
export function tryCreateLock(lockPath, record) {
  try {
    const fd = openSync(lockPath, "wx");
    writeFileSync(fd, `${JSON.stringify(record)}\n`);
    closeSync(fd);
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Acquire the GPU lock, waiting up to waitMs. onWait(holder, waitedMs) is called when the
 * wait starts and every WAIT_REPORT_MS after. Returns { acquired: true, record } or
 * { acquired: false, holder } when the budget is spent.
 */
export async function acquireGpuLock({
  lockPath,
  label,
  waitMs = DEFAULT_WAIT_MS,
  pid = process.pid,
  onWait = () => {},
  now = Date.now,
}) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const record = { pid, label, token: randomUUID(), acquiredAt: new Date(now()).toISOString() };
  const started = now();
  let lastReport = -WAIT_REPORT_MS;
  for (;;) {
    if (tryCreateLock(lockPath, record)) return { acquired: true, record };
    const holder = readLockRecord(lockPath);
    if (holder && !isPidAlive(holder.pid)) {
      // Proven-dead owner: break the stale lock and retry at once.
      try {
        unlinkSync(lockPath);
      } catch {
        // Someone else broke it first; retry.
      }
      continue;
    }
    const waited = now() - started;
    if (waited >= waitMs) return { acquired: false, holder };
    if (waited - lastReport >= WAIT_REPORT_MS) {
      lastReport = waited;
      onWait(holder, waited);
    }
    await sleep(Math.min(POLL_MS, Math.max(1, waitMs - waited)));
  }
}

/** Release only our own lock: the record on disk must still carry our token. */
export function releaseGpuLock(lockPath, record) {
  const current = readLockRecord(lockPath);
  if (!current || current.token !== record.token) return false;
  try {
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  if (argv[0] === "status") return { command: "status", json: argv.includes("--json") };
  const options = { waitMs: DEFAULT_WAIT_MS, label: "gpu run" };
  let index = 0;
  while (index < argv.length && argv[index] !== "--") {
    const arg = argv[index];
    if (arg === "--wait-ms") options.waitMs = Number(argv[++index]);
    else if (arg === "--label") options.label = argv[++index];
    else throw new Error(`unknown argument: ${arg}`);
    index += 1;
  }
  return { command: "run", options, rest: argv.slice(index + 1) };
}

async function main(argv) {
  const lockPath = defaultLockPath();
  const parsed = parseArgs(argv);
  if (parsed.command === "status") {
    const holder = readLockRecord(lockPath);
    if (parsed.json) console.log(JSON.stringify(holder ? { held: true, ...holder } : { held: false }));
    else if (holder) {
      console.log(
        `gpu lock held by pid ${holder.pid} (${holder.label ?? "unlabelled"}) since ${holder.acquiredAt ?? "?"}${isPidAlive(holder.pid) ? "" : " — owner dead, reclaimable"}`,
      );
    } else console.log(existsSync(lockPath) ? "gpu lock file present but unreadable" : "gpu lock is free");
    return 0;
  }

  const { options, rest } = parsed;
  if (rest.length === 0) {
    console.error("gpu-lock: usage: node scripts/gpu-lock.mjs [--wait-ms N] [--label text] -- <command> [args...] | status");
    return 2;
  }
  if (!Number.isFinite(options.waitMs) || options.waitMs < 0) {
    console.error("gpu-lock: --wait-ms must be a non-negative number");
    return 2;
  }
  const acquisition = await acquireGpuLock({
    lockPath,
    label: options.label,
    waitMs: options.waitMs,
    onWait: (holder, waitedMs) => {
      const who = holder ? `pid ${holder.pid} (${holder.label ?? "unlabelled"})` : "an unknown holder";
      console.error(`gpu-lock: waiting for the GPU lock held by ${who} (${Math.round(waitedMs / 1000)}s)`);
    },
  });
  if (!acquisition.acquired) {
    const holder = acquisition.holder;
    console.error(
      `gpu-lock: giving up after ${Math.round(options.waitMs / 1000)}s; the GPU is still held by ${
        holder ? `pid ${holder.pid} (${holder.label ?? "unlabelled"})` : "an unknown holder"
      }; the command was not started`,
    );
    return 1;
  }

  const [file, ...args] = rest;
  try {
    const child = spawn(file, args, { stdio: "inherit", env: process.env });
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.on(signal, () => {
        if (!child.killed) child.kill(signal);
      });
    }
    const result = await new Promise((resolve) => {
      child.once("error", (error) => resolve({ error }));
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    if (result.error) {
      console.error(`gpu-lock: could not start ${file}: ${result.error.message}`);
      return 1;
    }
    if (result.signal) {
      process.kill(process.pid, result.signal);
      return 1;
    }
    return result.code ?? 1;
  } finally {
    releaseGpuLock(lockPath, acquisition.record);
  }
}

const invokedDirectly =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`gpu-lock: ${error.message}`);
    process.exitCode = 1;
  }
}
