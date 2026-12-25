// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3295: CPU unit and macOS kernel integration tests for processRecovery & managedOllamaListener.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ownsOllamaListener } from "../src/main/managedEngines/managedOllamaListener.js";
import {
  auditTokenPid,
  createBackendRecoveryLease,
  createMacProcessAuditTokenHelperProvider,
  decodeBackendRecoveryRecord,
  isProcessAuditToken,
  loadMacProcessAuditToken,
  loadPlatformProcessIdentity,
  readCurrentBootId,
  type ProcessIdentityProvider,
} from "../src/main/processRecovery/index.js";

const execFileAsync = promisify(execFile);

/** Synthesizes a valid 32-byte little-endian Mach audit_token_t (val[5] = pid, val[7] = pidversion). */
function fakeDarwinAuditToken(pid: number, pidVersion: number): string {
  const buf = Buffer.alloc(32);
  buf.writeUInt32LE(pid >>> 0, 5 * 4);
  buf.writeUInt32LE(pidVersion >>> 0, 7 * 4);
  return buf.toString("hex");
}

test("row3295: 32-byte Mach audit-token validation and macOS-only platform enforcement", async () => {
  const token = fakeDarwinAuditToken(4242, 1001);
  assert.equal(isProcessAuditToken(token), true);
  assert.equal(auditTokenPid(token), 4242);
  assert.equal(isProcessAuditToken("not-a-token"), false);
  assert.equal(isProcessAuditToken("A".repeat(64)), false);
  await assert.rejects(() => loadPlatformProcessIdentity("linux"), /Apple Silicon only/);
  await assert.rejects(() => readCurrentBootId("linux"), /Apple Silicon only/);
});

test("row3295: backendRecoveryLease enforces 0600 owner-only records, bootId scoping, PID-reuse safety, and SIGTERM -> SIGKILL escalation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-lease-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const appDataDirectory = join(root, "app-data");
  const stateDir = join(root, "state-home");
  const execFileStub = join(root, "orvlet-bin");
  await mkdir(appDataDirectory, { recursive: true });
  await writeFile(execFileStub, "#!/bin/sh\n", { mode: 0o700 });

  const bootA = "11111111-2222-4333-8444-555555555555";
  const bootB = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  let currentBoot = bootA;

  const procs = new Map<
    number,
    { token: string; parent: number; exe: string; resistTerm?: boolean }
  >();
  const signals: Array<{ pid: number; signal: "SIGTERM" | "SIGKILL" }> = [];
  let parentReadable = true;

  const fakeIdentity: ProcessIdentityProvider = {
    read: (pid) => procs.get(pid)?.token,
    executable: (pid) => procs.get(pid)?.exe,
    parent: (pid) => parentReadable ? procs.get(pid)?.parent : undefined,
    signal: (token, signal) => {
      const pid = auditTokenPid(token);
      const live = procs.get(pid);
      if (!live || live.token !== token) return;
      signals.push({ pid, signal });
      if (signal === "SIGKILL" || !live.resistTerm) {
        procs.delete(pid);
      }
    },
  };

  const launcherPid = 1000;
  const childPid = 2000;
  const resolvedExec = await stat(execFileStub).then(() => execFileStub);
  procs.set(launcherPid, {
    token: fakeDarwinAuditToken(launcherPid, 100),
    parent: 1,
    exe: await import("node:fs/promises").then((f) => f.realpath(resolvedExec)),
  });
  procs.set(childPid, {
    token: fakeDarwinAuditToken(childPid, 200),
    parent: launcherPid,
    exe: await import("node:fs/promises").then((f) => f.realpath(resolvedExec)),
    resistTerm: true,
  });

  const recoveredPids: number[] = [];
  const errors: string[] = [];
  const lease = createBackendRecoveryLease({
    appDataDirectory,
    stateDir,
    launcherPid,
    executablePath: execFileStub,
    platform: "darwin",
    terminateGraceMs: 40,
    killGraceMs: 40,
    pollIntervalMs: 10,
    readBootId: async () => currentBoot,
    loadIdentity: async () => fakeIdentity,
    probePidAlive: (pid) => procs.has(pid),
    onRecovery: (pid) => recoveredPids.push(pid),
    onError: (op, err) => errors.push(`${op}: ${String(err)}`),
  });

  // 1. Track creates a 0700 directory and 0600 record.
  const recordPath = await lease.track(childPid);
  assert.ok(recordPath, `expected lease record path, errors=${errors.join("; ")}`);
  const dirMode = (await stat(lease.directory)).mode & 0o777;
  const fileMode = (await stat(recordPath)).mode & 0o777;
  assert.equal(dirMode, 0o700);
  assert.equal(fileMode, 0o600);
  const decoded = decodeBackendRecoveryRecord(await readFile(recordPath, "utf8"));
  assert.ok(decoded && decoded !== "incomplete");
  assert.equal(decoded.bootId, bootA);

  // 2. While launcher is still alive, recover() must NOT signal the child or delete its lease.
  assert.equal(await lease.recover(), 0);
  assert.equal(signals.length, 0);
  assert.equal((await readdir(lease.directory)).length, 1);

  // 3. Simulate launcher crash + reparenting to init (PID 1); child resists SIGTERM so SIGKILL escalates.
  procs.delete(launcherPid);
  procs.get(childPid)!.parent = 1;
  const nextLauncherLease = createBackendRecoveryLease({
    appDataDirectory,
    stateDir,
    launcherPid: 3000,
    executablePath: execFileStub,
    platform: "darwin",
    terminateGraceMs: 40,
    killGraceMs: 40,
    pollIntervalMs: 10,
    readBootId: async () => currentBoot,
    loadIdentity: async () => fakeIdentity,
    probePidAlive: (pid) => procs.has(pid),
    onRecovery: (pid) => recoveredPids.push(pid),
  });
  // An unreadable parent is not evidence of reparenting. Preserve the lease and try later.
  parentReadable = false;
  assert.equal(await nextLauncherLease.recover(), 0);
  assert.deepEqual(signals, []);
  assert.deepEqual(recoveredPids, []);
  assert.equal((await readdir(lease.directory)).length, 1);
  parentReadable = true;
  assert.equal(await nextLauncherLease.recover(), 1);
  assert.deepEqual(recoveredPids, [childPid]);
  assert.deepEqual(signals, [
    { pid: childPid, signal: "SIGTERM" },
    { pid: childPid, signal: "SIGKILL" },
  ]);
  assert.equal((await readdir(lease.directory)).length, 0, "recovered orphan lease is unlinked");

  // 4. Stale bootId record is unlinked immediately on reboot without signaling recycled PIDs!
  const realExec = await import("node:fs/promises").then((f) => f.realpath(resolvedExec));
  procs.set(launcherPid, { token: fakeDarwinAuditToken(launcherPid, 500), parent: 1, exe: realExec });
  procs.set(childPid, { token: fakeDarwinAuditToken(childPid, 600), parent: launcherPid, exe: realExec });
  const stalePath = await lease.track(childPid);
  assert.ok(stalePath);
  signals.length = 0;
  currentBoot = bootB;
  procs.delete(launcherPid);
  procs.get(childPid)!.parent = 1;
  assert.equal(await nextLauncherLease.recover(), 0);
  assert.equal(signals.length, 0, "stale bootId must never signal a process in the new boot");
  assert.equal((await readdir(lease.directory)).length, 0);

  // 5. Same boot, recycled PID (different token at childPid): unlinked without signaling!
  currentBoot = bootA;
  procs.set(launcherPid, { token: fakeDarwinAuditToken(launcherPid, 550), parent: 1, exe: realExec });
  procs.set(childPid, { token: fakeDarwinAuditToken(childPid, 650), parent: launcherPid, exe: realExec });
  const recycledRecordPath = await lease.track(childPid);
  assert.ok(recycledRecordPath);
  procs.delete(launcherPid);
  procs.set(childPid, { token: fakeDarwinAuditToken(childPid, 99999), parent: 1, exe: "/bin/unrelated" });
  assert.equal(await nextLauncherLease.recover(), 0);
  assert.equal(signals.length, 0, "recycled PID with different token must never be signaled");
  assert.equal((await readdir(lease.directory)).length, 0);

  // 6. Group-readable directory (0755) is refused by assertPrivateDirectory.
  await chmod(lease.directory, 0o755);
  procs.set(launcherPid, { token: fakeDarwinAuditToken(launcherPid, 700), parent: 1, exe: realExec });
  procs.set(childPid, { token: fakeDarwinAuditToken(childPid, 800), parent: launcherPid, exe: realExec });
  assert.equal(await lease.track(childPid), undefined, "must refuse non-private 0755 lease directory");
});

test("row3295: macOS Mach TASK_AUDIT_TOKEN + proc_signal_with_audittoken verifies and terminates a disposable sleep child", { skip: process.platform !== "darwin" }, async (t) => {
  const bootId = await readCurrentBootId("darwin");
  assert.match(bootId, /^[0-9a-f-]{36}$/iu);

  const mac = await loadMacProcessAuditToken();
  const selfToken = await mac.read(process.pid);
  assert.ok(selfToken && isProcessAuditToken(selfToken));
  assert.equal(auditTokenPid(selfToken), process.pid);

  const child = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  });
  assert.ok(child.pid && child.pid > 1);

  const childToken = await mac.read(child.pid);
  assert.ok(childToken && isProcessAuditToken(childToken));
  assert.equal(auditTokenPid(childToken), child.pid);
  assert.equal(await mac.parent(child.pid), process.pid);
  assert.ok((await mac.executable(child.pid))?.endsWith("/sleep"));

  const exitPromise = new Promise<NodeJS.Signals | number | null>((resolve) => {
    child.once("exit", (code, sig) => resolve(sig ?? code));
  });
  await mac.signal(childToken, "SIGTERM");
  const exitOutcome = await exitPromise;
  assert.equal(exitOutcome, "SIGTERM");

  // Re-signaling an exited audit token tolerates ESRCH without throwing.
  await assert.doesNotReject(async () => await mac.signal(childToken, "SIGTERM"));
});

test("row3295: off-main-thread pure-C macOS audit-token helper reads TASK_AUDIT_TOKEN and terminates child via kernel", { skip: process.platform !== "darwin" }, async (t) => {
  const buildDir = await mkdtemp(join(tmpdir(), "orvlet-audit-helper-"));
  t.after(() => rm(buildDir, { recursive: true, force: true }));

  const sourcePath = fileURLToPath(
    new URL("../native/process-audit-token/main.c", import.meta.url),
  );
  const binPath = join(buildDir, "orvlet-process-audit-token");
  await execFileAsync("/usr/bin/cc", ["-O2", "-Wall", "-Wextra", sourcePath, "-o", binPath]);

  const helper = createMacProcessAuditTokenHelperProvider(binPath);
  const child = spawn("/bin/sleep", ["60"], { stdio: "ignore" });
  t.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  });
  assert.ok(child.pid && child.pid > 1);

  const token = await helper.read(child.pid);
  assert.ok(token && isProcessAuditToken(token));
  assert.equal(auditTokenPid(token), child.pid);
  assert.equal(await helper.parent(child.pid), process.pid);
  assert.ok((await helper.executable(child.pid))?.endsWith("/sleep"));

  const exitPromise = new Promise<NodeJS.Signals | number | null>((resolve) => {
    child.once("exit", (code, sig) => resolve(sig ?? code));
  });
  await helper.signal(token, "SIGTERM");
  assert.equal(await exitPromise, "SIGTERM");

  // Re-signaling an exited audit token tolerates ESRCH cleanly without affecting other PIDs.
  await assert.doesNotReject(() => Promise.resolve(helper.signal(token, "SIGTERM")));
});

test("row3295: ownsOllamaListener verifies kernel process identity token and rejects recycled PIDs", async () => {
  const pid = 5150;
  const port = 11434;
  const originalToken = fakeDarwinAuditToken(pid, 1000);
  const recycledToken = fakeDarwinAuditToken(pid, 2000);
  let liveToken = originalToken;

  const provider: ProcessIdentityProvider = {
    read: (targetPid) => (targetPid === pid ? liveToken : undefined),
    executable: () => "/usr/local/bin/ollama",
    parent: () => 1,
    signal: () => undefined,
  };
  const lsofLoopback = async (file: string) =>
    file.endsWith("lsof") ? `p${pid}\nn127.0.0.1:${port}\n` : null;

  assert.equal(
    await ownsOllamaListener(port, pid, lsofLoopback, {
      expectedToken: originalToken,
      identityProvider: provider,
    }),
    true,
  );

  // Numeric PID matches lsof, but kernel process identity token changed (PID was recycled!).
  liveToken = recycledToken;
  assert.equal(
    await ownsOllamaListener(port, pid, lsofLoopback, {
      expectedToken: originalToken,
      identityProvider: provider,
    }),
    false,
  );
});
