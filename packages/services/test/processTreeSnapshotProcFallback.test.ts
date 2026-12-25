// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/processTreeSnapshotProcFallback.test.ts
// Regression for row 666's verifier note: on a debian:bookworm-slim remote host (no procps) process
// cleanup logged "spawnSync ps ENOENT" and saw an empty process table. On Linux the table is now
// read from /proc when `ps` cannot run (specs/process-lifecycle.md).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseLinuxProcStat,
  readLinuxProcProcessList,
  readProcessTable,
} from "../src/process/processTreeSnapshot.js";

const MISSING_PS = "orvlet-test-missing-ps-6f1c2d";

function stat(pid: number, comm: string, ppid: number, pgrp: number, startTicks: number): string {
  // Fields after "(comm)": state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt
  // utime stime cutime cstime priority nice num_threads itrealvalue starttime ...
  const rest = [
    "S", ppid, pgrp, pgrp, 0, -1, 4194560, 10, 0, 0, 0, 1, 1, 0, 0, 20, 0, 1, 0, startTicks,
    1000, 100,
  ].join(" ");
  return `${pid} (${comm}) ${rest}\n`;
}

function fakeProc(entries: Array<[number, string]>): string {
  const root = mkdtempSync(join(tmpdir(), "orvlet-fake-proc-"));
  for (const [pid, content] of entries) {
    mkdirSync(join(root, String(pid)));
    writeFileSync(join(root, String(pid), "stat"), content);
  }
  // Non-process entries that a real /proc also has.
  mkdirSync(join(root, "self"));
  writeFileSync(join(root, "uptime"), "1.0 1.0\n");
  // A process directory whose stat vanished (the process exited between listing and reading).
  mkdirSync(join(root, "999"));
  return root;
}

function recordingLog(): { warnings: unknown[][]; log: { warn: (...args: unknown[]) => void } } {
  const warnings: unknown[][] = [];
  return { warnings, log: { warn: (_traceId: unknown, ...args: unknown[]) => warnings.push(args) } };
}

test("parseLinuxProcStat reads parent, group and start ticks past a command with spaces and parentheses", () => {
  assert.deepEqual(parseLinuxProcStat(42, stat(42, "node (worker) x", 7, 42, 123456)), {
    parentPid: 7,
    pid: 42,
    processGroupId: 42,
    startTime: "linux-ticks:123456",
  });
  assert.equal(parseLinuxProcStat(1, "garbage"), undefined);
  assert.equal(parseLinuxProcStat(1, "1 (x) S 0"), undefined);
});

test("readLinuxProcProcessList lists only numeric process entries and skips vanished ones", () => {
  const root = fakeProc([
    [100, stat(100, "orvlet-server", 1, 100, 500)],
    [101, stat(101, "sh", 100, 100, 510)],
    [102, stat(102, "sleep", 101, 100, 520)],
  ]);
  try {
    const identities = readLinuxProcProcessList(root)!;
    assert.deepEqual(
      identities.map((identity) => identity.pid).sort((a, b) => a - b),
      [100, 101, 102],
    );
    assert.equal(readLinuxProcProcessList(join(root, "does-not-exist")), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("on Linux without ps the process table comes from /proc and nothing is logged", () => {
  const root = fakeProc([
    [200, stat(200, "agent", 1, 200, 900)],
    [201, stat(201, "mcp server", 200, 200, 910)],
  ]);
  const { warnings, log } = recordingLog();
  try {
    const table = readProcessTable({ log }, { platform: "linux", psCommand: MISSING_PS, procRoot: root });
    assert.deepEqual(
      table.sort((a, b) => a.pid - b.pid),
      [
        { parentPid: 1, pid: 200, processGroupId: 200, startTime: "linux-ticks:900" },
        { parentPid: 200, pid: 201, processGroupId: 200, startTime: "linux-ticks:910" },
      ],
    );
    assert.deepEqual(warnings, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("without ps and without /proc the read logs one English warning and returns an empty table", () => {
  const { warnings, log } = recordingLog();
  const table = readProcessTable(
    { log },
    { platform: "linux", psCommand: MISSING_PS, procRoot: join(tmpdir(), "orvlet-no-proc-6f1c2d") },
  );
  assert.deepEqual(table, []);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]![0], "Could not read the process table for process cleanup:");
  assert.equal((warnings[0]![1] as NodeJS.ErrnoException).code, "ENOENT");
});

test("macOS never falls back to /proc", () => {
  const root = fakeProc([[300, stat(300, "agent", 1, 300, 1)]]);
  const { warnings, log } = recordingLog();
  try {
    const table = readProcessTable({ log }, { platform: "darwin", psCommand: MISSING_PS, procRoot: root });
    assert.deepEqual(table, []);
    assert.equal(warnings.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the host process table contains this process (ps, or /proc on Linux without ps)", { skip: process.platform === "win32" }, () => {
  const { warnings, log } = recordingLog();
  const table = readProcessTable({ log });
  assert.ok(table.some((identity) => identity.pid === process.pid));
  assert.deepEqual(warnings, []);
});

test(
  "on a real Linux host a detached child's descendants are captured and cleaned up",
  { skip: process.platform !== "linux" },
  async () => {
    const { spawn } = await import("node:child_process");
    const { captureProcessTreeSnapshot } = await import("../src/process/processTreeSnapshot.js");
    const { terminateProcessTreeAndWait } = await import("../src/process/processTreeTerminator.js");
    const { warnings, log } = recordingLog();
    const child = spawn("/bin/sh", ["-c", "sleep 60 & sleep 60 & wait"], {
      detached: true,
      stdio: "ignore",
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const snapshot = captureProcessTreeSnapshot(child, { log });
      assert.ok(snapshot, "snapshot of the child");
      assert.equal(snapshot.descendantPids.length, 2, "both sleep descendants are found");
      const result = await terminateProcessTreeAndWait(child, {
        log,
        snapshot,
        ownedProcessGroupId: child.pid!,
        forceAfterMs: 500,
      });
      assert.deepEqual(result.remainingPids, []);
      for (const pid of snapshot.descendantPids) {
        assert.throws(() => process.kill(pid, 0), /ESRCH/, `descendant ${pid} is gone`);
      }
      assert.deepEqual(warnings, []);
      console.log(
        `linux process cleanup: descendants=${snapshot.descendantPids.join(",")} warnings=0 ` +
          `startTime=${snapshot.identities[0]!.startTime}`,
      );
    } finally {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  },
);
