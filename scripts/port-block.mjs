#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Per-worktree port-block registry for parallel local runs (row 2224,
// specs/acceptance-pipeline.md). Each worktree claims a distinct, sticky block of ports from
// a lock-protected registry file; a claim whose worktree path is gone or whose holder pid is
// dead is reclaimed, and a live holder is never usurped.
//   node scripts/port-block.mjs claim [--worktree <path>] [--size N] [--pid N] [--json]
//   node scripts/port-block.mjs release [--worktree <path>]
//   node scripts/port-block.mjs list [--json]
// claim prints `ORVLET_PORT_BASE=<base>` (the block is base..base+size-1). The holder pid
// defaults to the caller's parent pid (the shell/run that will use the ports); long-lived
// runners should pass their own --pid.

import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const REGISTRY_ENV = "ORVLET_PORT_REGISTRY";
export const DEFAULT_BLOCK_SIZE = 16;
export const DEFAULT_FIRST_BASE = 41000;
const LAST_PORT = 65535;
const LOCK_RETRIES = 200;
const LOCK_RETRY_MS = 10;
/** A lock file that exists without a readable owner pid is broken only after this age. */
const LOCK_UNREADABLE_STALE_MS = 1_000;

export function defaultRegistryPath(env = process.env) {
  return env[REGISTRY_ENV] || join(homedir(), ".orvlet", "port-blocks.json");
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

/** Normalize a worktree path for identity (realpath when it exists). */
export function worktreeKey(worktreePath) {
  const absolute = resolve(worktreePath);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/**
 * Which entries survive a claim pass: an entry is reclaimable when its worktree path no
 * longer exists or its holder pid is dead. Everything else is a live claim that must never
 * be usurped.
 */
export function partitionClaims(entries, { pathExists, pidAlive }) {
  const live = [];
  const reclaimable = [];
  for (const entry of entries) {
    if (pathExists(entry.worktree) && pidAlive(entry.pid)) live.push(entry);
    else reclaimable.push(entry);
  }
  return { live, reclaimable };
}

/** The lowest block base whose [base, base+size) range overlaps no live claim. */
export function chooseBlockBase(liveEntries, { size, firstBase = DEFAULT_FIRST_BASE }) {
  for (let base = firstBase; base + size - 1 <= LAST_PORT; base += size) {
    const end = base + size;
    const overlaps = liveEntries.some((entry) => base < entry.base + entry.size && entry.base < end);
    if (!overlaps) return base;
  }
  return null;
}

export function readRegistry(registryPath) {
  try {
    const parsed = JSON.parse(readFileSync(registryPath, "utf8"));
    return Array.isArray(parsed?.claims) ? parsed.claims : [];
  } catch {
    return [];
  }
}

export function writeRegistry(registryPath, claims) {
  mkdirSync(dirname(registryPath), { recursive: true });
  const temporary = `${registryPath}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify({ claims }, null, 2)}\n`);
  // Same-directory rename is atomic, so a concurrent reader never sees a torn file.
  renameSync(temporary, registryPath);
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Exclusive registry lock. The lock file carries the owner pid and is published with a hard
 * link, so no contender can ever observe a half-written lock: a lock exists either complete
 * (with its pid) or not at all. A lock whose owner pid is dead is broken; an unreadable lock
 * is broken only once it is clearly abandoned. A lock whose owner is alive is never broken,
 * even when it is old — a live holder is never usurped.
 */
export function acquireRegistryLock(registryPath, { retries = LOCK_RETRIES } = {}) {
  const lockPath = `${registryPath}.lock`;
  mkdirSync(dirname(registryPath), { recursive: true });
  // Staging file lives beside the lock so the hard link stays on one filesystem.
  const staging = `${lockPath}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  writeFileSync(staging, `${process.pid}\n`);
  try {
    for (let attempt = 0; attempt < retries; attempt += 1) {
      try {
        linkSync(staging, lockPath);
        return lockPath;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        const ownerPid = readLockOwnerPid(lockPath);
        const ageMs = lockAgeMs(lockPath);
        const stale =
          ownerPid === null ? ageMs > LOCK_UNREADABLE_STALE_MS : !isPidAlive(ownerPid);
        if (stale) {
          try {
            unlinkSync(lockPath);
          } catch {
            // Another contender broke it first; retry.
          }
          continue;
        }
        sleepSync(LOCK_RETRY_MS);
      }
    }
  } finally {
    try {
      unlinkSync(staging);
    } catch {
      // Already gone.
    }
  }
  throw new Error(`could not acquire the port registry lock at ${lockPath}`);
}

function readLockOwnerPid(lockPath) {
  try {
    const raw = readFileSync(lockPath, "utf8").trim();
    return /^\d+$/.test(raw) ? Number(raw) : null;
  } catch {
    return null;
  }
}

function lockAgeMs(lockPath) {
  try {
    return Date.now() - statSync(lockPath).mtimeMs;
  } catch {
    return 0;
  }
}

/** Remove the lock only when this process still owns it; never unlink a successor's lock. */
export function releaseRegistryLock(lockPath, pid = process.pid) {
  try {
    if (readLockOwnerPid(lockPath) === pid) unlinkSync(lockPath);
  } catch {
    // Already gone.
  }
}

/** Run fn under the registry lock and return its result. */
export function withRegistryLock(registryPath, fn) {
  const lockPath = acquireRegistryLock(registryPath);
  try {
    return fn();
  } finally {
    releaseRegistryLock(lockPath);
  }
}

/**
 * Claim this worktree's block: sticky when already claimed (holder pid refreshed), otherwise
 * the lowest non-overlapping base after reclaiming gone-worktree/dead-holder entries.
 */
export function claimBlock({ registryPath, worktree, size, pid, firstBase = DEFAULT_FIRST_BASE }) {
  return withRegistryLock(registryPath, () => {
    const key = worktreeKey(worktree);
    const { live } = partitionClaims(readRegistry(registryPath), {
      pathExists: existsSync,
      pidAlive: (holder) => isPidAlive(holder),
    });
    const existing = live.find((entry) => entry.worktree === key);
    if (existing) {
      existing.pid = pid;
      writeRegistry(registryPath, live);
      return { entry: existing, reused: true };
    }
    const base = chooseBlockBase(live, { size, firstBase });
    if (base === null) throw new Error("no free port block remains in the registry range");
    const entry = { worktree: key, base, size, pid, claimedAt: new Date().toISOString() };
    writeRegistry(registryPath, [...live, entry]);
    return { entry, reused: false };
  });
}

/** Release this worktree's claim. Returns true when an entry was removed. */
export function releaseBlock({ registryPath, worktree }) {
  return withRegistryLock(registryPath, () => {
    const key = worktreeKey(worktree);
    const claims = readRegistry(registryPath);
    const next = claims.filter((entry) => entry.worktree !== key);
    if (next.length === claims.length) return false;
    writeRegistry(registryPath, next);
    return true;
  });
}

/** Current claims with liveness annotated. */
export function listBlocks({ registryPath }) {
  return readRegistry(registryPath).map((entry) => ({
    ...entry,
    worktreeExists: existsSync(entry.worktree),
    pidAlive: isPidAlive(entry.pid),
  }));
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { json: false };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--worktree") options.worktree = rest[++i];
    else if (arg === "--size") options.size = Number(rest[++i]);
    else if (arg === "--pid") options.pid = Number(rest[++i]);
    else if (arg === "--registry") options.registry = rest[++i];
    else throw new Error(`unknown argument: ${arg}`);
  }
  return { command, options };
}

function main(argv) {
  const { command, options } = parseArgs(argv);
  const registryPath = options.registry || defaultRegistryPath();
  const worktree = options.worktree || process.cwd();
  if (command === "claim") {
    const size = options.size ?? DEFAULT_BLOCK_SIZE;
    if (!Number.isInteger(size) || size < 1 || size > 1024) throw new Error("--size must be an integer in 1..1024");
    const { entry, reused } = claimBlock({
      registryPath,
      worktree,
      size,
      pid: options.pid ?? process.ppid,
    });
    if (options.json) console.log(JSON.stringify({ ...entry, reused }));
    else console.log(`ORVLET_PORT_BASE=${entry.base}`);
    return 0;
  }
  if (command === "release") {
    const released = releaseBlock({ registryPath, worktree });
    console.log(released ? `released ${worktreeKey(worktree)}` : "no claim for this worktree");
    return 0;
  }
  if (command === "list") {
    const blocks = listBlocks({ registryPath });
    if (options.json) console.log(JSON.stringify(blocks));
    else {
      for (const block of blocks) {
        console.log(
          `${block.base}+${block.size} pid=${block.pid}${block.pidAlive ? "" : " (dead)"}${block.worktreeExists ? "" : " (worktree gone)"} ${block.worktree}`,
        );
      }
    }
    return 0;
  }
  console.error("port-block: usage: claim | release | list [--worktree <path>] [--size N] [--pid N] [--json]");
  return 2;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`port-block: ${error.message}`);
    process.exitCode = 1;
  }
}
