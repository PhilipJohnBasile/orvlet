#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run a long local test or acceptance command under one macOS idle-sleep assertion
// (row 2251, specs/acceptance-pipeline.md), owning the child's whole process tree
// (row 2203). Usage:
//   node scripts/run-awake.mjs -- <command> [args...]
// On macOS the wrapper starts `caffeinate -i -w <wrapper pid>` (idle sleep only; the display
// may sleep) and refuses to run the command when the assertion cannot start. A nested
// invocation (ORVLET_RUN_AWAKE already set) reuses the outer assertion. Off macOS the
// command runs unchanged. The child's exit code or signal is the wrapper's. The child runs
// in its own process group; the wrapper records every descendant process group and, on
// SIGINT/SIGTERM or when the child exits, signals each recorded group once (SIGTERM), waits
// a bounded grace period, then SIGKILLs the same targets — even if the root child is gone.

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { promisify } from "node:util";

export const RUN_AWAKE_ENV = "ORVLET_RUN_AWAKE";
export const CAFFEINATE_PATH_ENV = "ORVLET_CAFFEINATE_PATH";
export const REAP_GRACE_ENV = "ORVLET_RUN_AWAKE_GRACE_MS";
export const REAP_POLL_ENV = "ORVLET_RUN_AWAKE_POLL_MS";
const DEFAULT_CAFFEINATE_PATH = "/usr/bin/caffeinate";
const ASSERTION_START_WINDOW_MS = 250;
const DEFAULT_REAP_GRACE_MS = 3000;
const DEFAULT_REAP_POLL_MS = 250;
const execFileAsync = promisify(execFile);

/** Decide what the wrapper does, from platform, inherited marker and binary presence. */
export function resolveRunAwakePlan({ platform, env, caffeinateExists }) {
  if (env[RUN_AWAKE_ENV]) {
    return { kind: "reuse" };
  }
  if (platform !== "darwin") {
    return { kind: "passthrough" };
  }
  if (!caffeinateExists) {
    return { kind: "fail", reason: "caffeinate is not available on this Mac" };
  }
  return { kind: "assert" };
}

/** The caffeinate arguments: idle-sleep assertion bound to the wrapper's pid (-w). */
export function caffeinateArgs(wrapperPid) {
  return ["-i", "-w", String(wrapperPid)];
}

export function resolveCaffeinatePath(env) {
  return env[CAFFEINATE_PATH_ENV] || DEFAULT_CAFFEINATE_PATH;
}

/**
 * Start the assertion and confirm it is actually up: a caffeinate that cannot start exits (or
 * errors) inside the start window; one still alive after it is holding the assertion.
 */
export async function startAssertion({ caffeinatePath, wrapperPid, spawnFn = spawn }) {
  const child = spawnFn(caffeinatePath, caffeinateArgs(wrapperPid), { stdio: "ignore" });
  const outcome = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve("alive"), ASSERTION_START_WINDOW_MS);
    child.once("error", () => {
      clearTimeout(timer);
      resolve("error");
    });
    child.once("exit", () => {
      clearTimeout(timer);
      resolve("exited");
    });
  });
  if (outcome !== "alive") {
    return { ok: false, reason: `caffeinate ${outcome} before holding the assertion` };
  }
  return { ok: true, child };
}

/** Parse `ps -axo pid=,ppid=,pgid=` output into {pid, ppid, pgid} rows. */
export function parseProcessTable(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 3) continue;
    const [pid, ppid, pgid] = parts.map(Number);
    if (Number.isInteger(pid) && Number.isInteger(ppid) && Number.isInteger(pgid)) {
      rows.push({ pid, ppid, pgid });
    }
  }
  return rows;
}

/** Every descendant pid of the root pids (the roots themselves excluded). */
export function descendantPids(rows, rootPids) {
  const childrenByParent = new Map();
  for (const row of rows) {
    const siblings = childrenByParent.get(row.ppid) ?? [];
    siblings.push(row.pid);
    childrenByParent.set(row.ppid, siblings);
  }
  const found = new Set();
  const queue = [...rootPids];
  while (queue.length > 0) {
    const parent = queue.pop();
    for (const childPid of childrenByParent.get(parent) ?? []) {
      if (!found.has(childPid)) {
        found.add(childPid);
        queue.push(childPid);
      }
    }
  }
  return found;
}

/** Distinct process-group ids among the given pids. */
export function processGroupsOf(rows, pids) {
  const wanted = new Set(pids);
  const groups = new Set();
  for (const row of rows) {
    if (wanted.has(row.pid)) groups.add(row.pgid);
  }
  return groups;
}

/** One ps snapshot; returns the parsed rows (empty when ps is unavailable). */
export async function snapshotProcessTable(execFileFn = execFileAsync) {
  try {
    const { stdout } = await execFileFn("/bin/ps", ["-axo", "pid=,ppid=,pgid="], {
      maxBuffer: 16 * 1024 * 1024,
    });
    return parseProcessTable(stdout);
  } catch {
    return [];
  }
}

/** Signal one process group; false when the group is already gone. */
export function signalProcessGroup(pgid, signal, killFn = process.kill) {
  try {
    killFn(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Whether any process in the group is still alive (EPERM counts as alive). */
export function isProcessGroupAlive(pgid, killFn = process.kill) {
  try {
    killFn(-pgid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Reap recorded groups (row 2203): SIGTERM each once, wait up to the grace period for them to
 * empty, then SIGKILL the same targets. Runs even when the root child already exited — the
 * recorded groups are the targets, not the root.
 */
export async function reapProcessGroups(pgids, { graceMs = DEFAULT_REAP_GRACE_MS } = {}) {
  const targets = [...pgids].filter((pgid) => pgid > 1);
  if (targets.length === 0) return;
  for (const pgid of targets) signalProcessGroup(pgid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (targets.every((pgid) => !isProcessGroupAlive(pgid))) return;
    await sleep(50);
  }
  for (const pgid of targets) {
    if (isProcessGroupAlive(pgid)) signalProcessGroup(pgid, "SIGKILL");
  }
}

export function resolveReapGraceMs(env) {
  const parsed = Number(env[REAP_GRACE_ENV]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_REAP_GRACE_MS;
}

export function resolveReapPollMs(env) {
  const parsed = Number(env[REAP_POLL_ENV]);
  return Number.isFinite(parsed) && parsed >= 25 ? parsed : DEFAULT_REAP_POLL_MS;
}

async function main(argv) {
  const separator = argv.indexOf("--");
  const command = separator >= 0 ? argv.slice(separator + 1) : argv;
  if (command.length === 0) {
    console.error("run-awake: usage: node scripts/run-awake.mjs -- <command> [args...]");
    return 2;
  }

  const caffeinatePath = resolveCaffeinatePath(process.env);
  const plan = resolveRunAwakePlan({
    platform: process.platform,
    env: process.env,
    caffeinateExists: process.platform === "darwin" ? existsSync(caffeinatePath) : false,
  });
  if (plan.kind === "fail") {
    console.error(`run-awake: refusing to start a long run unprotected: ${plan.reason}`);
    return 1;
  }

  let assertion = null;
  if (plan.kind === "assert") {
    const started = await startAssertion({ caffeinatePath, wrapperPid: process.pid });
    if (!started.ok) {
      console.error(`run-awake: refusing to start a long run unprotected: ${started.reason}`);
      return 1;
    }
    assertion = started.child;
  }

  const [file, ...args] = command;
  // Own the tree (row 2203): on POSIX the child leads its own process group (detached), and
  // every descendant group seen while it runs is recorded for reaping.
  const ownTree = process.platform !== "win32";
  const child = spawn(file, args, {
    stdio: "inherit",
    detached: ownTree,
    env: { ...process.env, [RUN_AWAKE_ENV]: "1" },
  });
  const recordedPids = new Set(child.pid ? [child.pid] : []);
  const recordedGroups = new Set(child.pid ? [child.pid] : []);
  const graceMs = resolveReapGraceMs(process.env);
  let reaping = false;
  const recordDescendants = async () => {
    const rows = await snapshotProcessTable();
    if (rows.length === 0) return;
    for (const pid of descendantPids(rows, recordedPids)) recordedPids.add(pid);
    for (const pgid of processGroupsOf(rows, recordedPids)) recordedGroups.add(pgid);
  };
  const pollTimer = ownTree
    ? setInterval(() => void recordDescendants(), resolveReapPollMs(process.env))
    : null;
  pollTimer?.unref();
  const reapTree = async () => {
    if (!ownTree || reaping) return;
    reaping = true;
    if (pollTimer) clearInterval(pollTimer);
    await recordDescendants();
    await reapProcessGroups(recordedGroups, { graceMs });
  };

  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });
  let terminatingSignal = null;
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      if (terminatingSignal) {
        // Second signal: stop waiting out the grace period.
        for (const pgid of recordedGroups) signalProcessGroup(pgid, "SIGKILL");
        process.exit(128 + (osConstants.signals[signal] ?? 15));
      }
      terminatingSignal = signal;
      void reapTree().then(() => resolveExit({ terminatedBy: signal }));
    });
  }
  child.once("error", (error) => {
    // A terminating signal owns the exit: the tree reap ends the child, and its signal must
    // not be mistaken for a normal child outcome (row 2203, 128 + signo exits).
    if (!terminatingSignal) resolveExit({ error });
  });
  child.once("exit", (code, signal) => {
    if (!terminatingSignal) resolveExit({ code, signal });
  });
  const result = await exitPromise;
  // No spawned process outlives the run: reap leftovers even after a clean child exit.
  await reapTree();
  if (assertion && !assertion.killed) {
    assertion.kill();
  }
  if (result.error) {
    console.error(`run-awake: could not start ${file}: ${result.error.message}`);
    return 1;
  }
  if (result.terminatedBy) {
    return 128 + (osConstants.signals[result.terminatedBy] ?? 15);
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
    return 1;
  }
  return result.code ?? 1;
}

const invokedDirectly =
  process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  process.exitCode = await main(process.argv.slice(2));
}
