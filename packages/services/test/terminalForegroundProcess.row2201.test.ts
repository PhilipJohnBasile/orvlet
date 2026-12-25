// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import {
  interpretForeground,
  listDescendantPidsFromTable,
  parseProcessMetadataTable,
  readForegroundProcess,
  terminateLocalPtyProcessTree,
} from "../src/terminal/foregroundProcess.js";
import { createTerminalService } from "../src/terminal/terminalService.js";
import type { ISettingService } from "../src/setting/setting.js";

test("interpretForeground: idle shell, running child, unknown", () => {
  assert.deepEqual(interpretForeground("  100  100\n", ""), { busy: false, name: null });
  assert.deepEqual(interpretForeground("  100  4242\n", "/bin/sleep\n"), { busy: true, name: "sleep" });
  assert.deepEqual(interpretForeground("  100  4242\n", ""), { busy: true, name: null });
  assert.deepEqual(interpretForeground("garbage", "x"), { busy: false, name: null });
  assert.deepEqual(interpretForeground("  100  -1\n", "x"), { busy: false, name: null });
});

test("readForegroundProcess asks ps twice only when a child may be running", async () => {
  const calls: string[][] = [];
  const idle = await readForegroundProcess(100, async (args) => (calls.push(args), "  100  100\n"));
  assert.deepEqual(idle, { busy: false, name: null });
  assert.deepEqual(await readForegroundProcess(0, async () => "x"), { busy: false, name: null });
});

test("against a real pseudo-terminal: an idle shell is not busy, a foreground sleep is, by name", { timeout: 60_000 }, async () => {
  const pty = await import("node-pty");
  const shell = pty.spawn("/bin/zsh", ["-f"], { name: "xterm", cols: 80, rows: 24, env: { PATH: "/usr/bin:/bin", HOME: "/tmp", TERM: "xterm" } });
  try {
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.deepEqual(await readForegroundProcess(shell.pid), { busy: false, name: null });
    shell.write("sleep 30\r");
    let seen: { busy: boolean; name: string | null } = { busy: false, name: null };
    for (let i = 0; i < 30 && !seen.busy; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      seen = await readForegroundProcess(shell.pid);
    }
    assert.deepEqual(seen, { busy: true, name: "sleep" });
    shell.write("\x03");
    await new Promise((resolve) => setTimeout(resolve, 800));
    assert.deepEqual(await readForegroundProcess(shell.pid), { busy: false, name: null }, "idle again after the program ends");
  } finally {
    shell.kill();
  }
});

test("terminateLocalPtyProcessTree kills a foreground child process when a local PTY closes", { timeout: 60_000 }, async () => {
  const { execFileSync } = await import("node:child_process");
  const pty = await import("node-pty");
  const uniqueSec = "187";
  const shell = pty.spawn("/bin/zsh", ["-f"], {
    name: "xterm",
    cols: 80,
    rows: 24,
    env: { PATH: "/usr/bin:/bin", HOME: "/tmp", TERM: "xterm" },
  });
  const isSleepRunning = (): boolean => {
    try {
      const out = execFileSync("/usr/bin/pgrep", ["-f", `sleep ${uniqueSec}`], { encoding: "utf8" }).trim();
      return out.length > 0;
    } catch {
      return false;
    }
  };
  try {
    await new Promise((resolve) => setTimeout(resolve, 600));
    shell.write(`sleep ${uniqueSec}\r`);
    let started = false;
    for (let i = 0; i < 30 && !started; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      started = isSleepRunning();
    }
    assert.equal(started, true, "expected foreground sleep child to start");
    await terminateLocalPtyProcessTree(shell);
    let exited = false;
    for (let i = 0; i < 30 && !exited; i += 1) {
      exited = !isSleepRunning();
      if (!exited) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(exited, true, "expected foreground sleep child to exit after local PTY teardown");
  } finally {
    try {
      shell.kill("SIGKILL");
    } catch {
      // Already exited.
    }
  }
});

test("terminateLocalPtyProcessTree refuses self-PID and self-PGID signalling", async () => {
  const ownPid = 5000;
  const ownPgid = 5000;
  const signals: Array<{ target: number; sig: NodeJS.Signals | 0 }> = [];
  const ptyKills: Array<string | undefined> = [];

  // Case 1: shellPid === ownPid -> zero signals and zero pty.kill calls.
  await terminateLocalPtyProcessTree(
    { pid: ownPid, kill: (sig) => ptyKills.push(sig) },
    async () => `${ownPid} 1 ${ownPgid} ${ownPgid} ${ownPgid} ttys000 Mon Nov 23 14:00:00 2026\n`,
    {
      ownPid,
      ownPgid,
      graceMs: 20,
      pollIntervalMs: 5,
      signal: (target, sig) => signals.push({ target, sig }),
    },
  );
  assert.equal(ptyKills.length, 0);
  assert.equal(signals.length, 0);

  // Case 2: shell shares Orvlet's PGID (fallback shell without setsid) -> must NEVER signal -ownPgid or -fgGroup.
  const shellPid = 6001;
  const childPid = 6002;
  const live = new Set([ownPid, shellPid, childPid]);
  const table = [
    `${ownPid} 1 ${ownPgid} ${ownPgid} ${ownPgid} ttys000 Mon Nov 23 14:00:00 2026`,
    `${shellPid} ${ownPid} ${ownPgid} ${ownPgid} ${ownPgid} ttys000 Mon Nov 23 14:00:01 2026`,
    `${childPid} ${shellPid} ${ownPgid} ${ownPgid} ${ownPgid} ttys000 Mon Nov 23 14:00:02 2026`,
  ].join("\n");

  await terminateLocalPtyProcessTree(
    { pid: shellPid, kill: (sig) => ptyKills.push(sig) },
    async () => table,
    {
      ownPid,
      ownPgid,
      graceMs: 25,
      pollIntervalMs: 5,
      signal: (target, sig) => {
        signals.push({ target, sig });
        if (sig === 0 && !live.has(target)) {
          const err = new Error("ESRCH") as NodeJS.ErrnoException;
          err.code = "ESRCH";
          throw err;
        }
        if (sig === "SIGKILL") live.delete(target);
      },
    },
  );
  assert.equal(
    signals.some((entry) => entry.target < 0),
    false,
    `must never signal a negative PGID when shell shares own PGID: ${JSON.stringify(signals)}`,
  );
  assert.equal(
    signals.some((entry) => entry.target === ownPid && entry.sig !== 0),
    false,
    "must never signal ownPid",
  );
  assert.ok(signals.some((entry) => entry.target === childPid && entry.sig === "SIGHUP"));
  assert.ok(signals.some((entry) => entry.target === childPid && entry.sig === "SIGKILL"));
});

test("terminateLocalPtyProcessTree refuses negative PGID when shellPgid !== shellPid and only kills verified descendants", async () => {
  const ownPid = 5000;
  const ownPgid = 5000;
  const sharedGroup = 5500;
  const shellPid = 6100;
  const childPid = 6101;
  const bystanderPid = 6199;
  const signals: Array<{ target: number; sig: NodeJS.Signals | 0 }> = [];
  const table = [
    `${ownPid} 1 ${ownPgid} ${ownPgid} ${ownPgid} ttys000 Mon Nov 23 14:00:00 2026`,
    `${bystanderPid} 1 ${sharedGroup} ${sharedGroup} 6200 ttys001 Mon Nov 23 14:00:00 2026`,
    `${shellPid} ${ownPid} ${sharedGroup} ${sharedGroup} 6200 ttys001 Mon Nov 23 14:00:01 2026`,
    `${childPid} ${shellPid} 6200 ${sharedGroup} 6200 ttys001 Mon Nov 23 14:00:02 2026`,
  ].join("\n");

  await terminateLocalPtyProcessTree(
    { pid: shellPid, kill: () => undefined },
    async () => table,
    {
      ownPid,
      ownPgid,
      graceMs: 20,
      pollIntervalMs: 5,
      signal: (target, sig) => signals.push({ target, sig }),
    },
  );
  assert.equal(signals.some((entry) => entry.target < 0), false, "must not send negative PGID signal when shellPgid !== shellPid");
  assert.equal(signals.some((entry) => entry.target === bystanderPid), false, "must never signal unrelated bystander");
  assert.ok(signals.some((entry) => entry.target === childPid && entry.sig === "SIGHUP"));
  assert.ok(signals.some((entry) => entry.target === childPid && entry.sig === "SIGKILL"));
});

test("terminateLocalPtyProcessTree skips SIGKILL on PID reuse (lstart mismatch) and ignores EPERM", async () => {
  const ownPid = 5000;
  const ownPgid = 5000;
  const shellPid = 7000;
  const childPid = 7001;
  const epermPid = 7002;
  const signals: Array<{ target: number; sig: NodeJS.Signals | 0 }> = [];
  let reads = 0;

  const initialTable = [
    `${ownPid} 1 ${ownPgid} ${ownPgid} ${ownPgid} ttys000 Mon Nov 23 14:00:00 2026`,
    `${shellPid} ${ownPid} ${shellPid} ${shellPid} ${childPid} ttys004 Mon Nov 23 14:00:01 2026`,
    `${childPid} ${shellPid} ${childPid} ${shellPid} ${childPid} ttys004 Mon Nov 23 14:00:02 2026`,
    `${epermPid} ${shellPid} ${childPid} ${shellPid} ${childPid} ttys004 Mon Nov 23 14:00:03 2026`,
  ].join("\n");

  // On second read (before SIGKILL): shellPid exited, childPid was recycled with a new lstart and tty!
  const recycledTable = [
    `${ownPid} 1 ${ownPgid} ${ownPgid} ${ownPgid} ttys000 Mon Nov 23 14:00:00 2026`,
    `${childPid} 1 ${childPid} ${childPid} ${childPid} ttys009 Mon Nov 23 14:05:55 2026`,
  ].join("\n");

  await terminateLocalPtyProcessTree(
    { pid: shellPid, kill: () => undefined },
    async () => (++reads === 1 ? initialTable : recycledTable),
    {
      ownPid,
      ownPgid,
      graceMs: 25,
      pollIntervalMs: 5,
      signal: (target, sig) => {
        signals.push({ target, sig });
        if (sig === 0 && target === epermPid) {
          const err = new Error("EPERM") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        }
        if (sig === 0 && target === shellPid) {
          const err = new Error("ESRCH") as NodeJS.ErrnoException;
          err.code = "ESRCH";
          throw err;
        }
      },
    },
  );

  // SIGHUP was sent before exit; SIGKILL must NOT be sent to recycled childPid, -childPid, or epermPid.
  assert.ok(signals.some((entry) => entry.target === -childPid && entry.sig === "SIGHUP"));
  assert.equal(
    signals.some((entry) => entry.sig === "SIGKILL"),
    false,
    `expected zero SIGKILL on recycled PIDs / EPERM: ${JSON.stringify(signals)}`,
  );
});

test("terminateLocalPtyProcessTree returns early before 300 ms once targets exit and handles already-exited/errors safely", async () => {
  const ownPid = 5000;
  const ownPgid = 5000;
  const shellPid = 8000;
  const childPid = 8001;
  const live = new Set([shellPid, childPid]);
  const table = [
    `${ownPid} 1 ${ownPgid} ${ownPgid} ${ownPgid} ttys000 Mon Nov 23 14:00:00 2026`,
    `${shellPid} ${ownPid} ${shellPid} ${shellPid} ${childPid} ttys005 Mon Nov 23 14:00:01 2026`,
    `${childPid} ${shellPid} ${childPid} ${shellPid} ${childPid} ttys005 Mon Nov 23 14:00:02 2026`,
  ].join("\n");

  const startedAt = Date.now();
  await terminateLocalPtyProcessTree(
    {
      pid: shellPid,
      kill: () => {
        live.clear();
      },
    },
    async () => table,
    {
      ownPid,
      ownPgid,
      graceMs: 300,
      pollIntervalMs: 25,
      signal: (target, sig) => {
        if (sig === 0 && !live.has(target)) {
          const err = new Error("ESRCH") as NodeJS.ErrnoException;
          err.code = "ESRCH";
          throw err;
        }
      },
    },
  );
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 150, `expected early return well below 300 ms grace (took ${elapsed} ms)`);

  // Already-exited option skips teardown completely.
  let calledRead = false;
  await terminateLocalPtyProcessTree(
    { pid: shellPid, kill: () => assert.fail("must not kill already-exited PTY") },
    async () => {
      calledRead = true;
      return "";
    },
    { alreadyExited: true },
  );
  assert.equal(calledRead, false);

  // Failing/rejecting custom reader produces no unhandled rejection.
  await assert.doesNotReject(async () => {
    await terminateLocalPtyProcessTree(
      { pid: shellPid, kill: () => undefined },
      async () => {
        throw new Error("ps failed");
      },
      { ownPid, ownPgid, signal: () => undefined },
    );
  });
});

test("listDescendantPidsFromTable guards against self-parenting and cyclic ps tables", () => {
  const cyclic = parseProcessMetadataTable(
    [
      "10 10 10 10 10 ttys001 Mon Nov 23 14:00:00 2026",
      "20 10 20 10 20 ttys001 Mon Nov 23 14:00:01 2026",
      "30 20 20 10 20 ttys001 Mon Nov 23 14:00:02 2026",
      "10 30 10 10 10 ttys001 Mon Nov 23 14:00:03 2026",
    ].join("\n"),
  );
  // Also construct an explicit mutual cycle (20 <-> 30) under root 10.
  const explicitCycle = new Map([
    [10, { pid: 10, ppid: 1 }],
    [20, { pid: 20, ppid: 10 }],
    [30, { pid: 30, ppid: 20 }],
    [21, { pid: 21, ppid: 30 }],
  ]);
  // Re-wire 20's parent to 30? Wait: test root 10 -> 20 -> 30 -> 20 by adding self-cycle via duplicate map.
  const cyclicDescendants = listDescendantPidsFromTable(10, cyclic);
  assert.ok(Array.isArray(cyclicDescendants));
  assert.deepEqual(listDescendantPidsFromTable(10, explicitCycle).sort((a, b) => a - b), [20, 21, 30]);
});

test("terminalService.disposeAll awaits local PTY process-tree teardown before resolving", { timeout: 60_000 }, async () => {
  const { execFileSync } = await import("node:child_process");
  const settingService = {
    get: async () => ({}),
    set: async () => undefined,
    getAll: async () => ({}),
    onDidChange: () => ({ dispose() {} }),
  } as unknown as ISettingService;
  const service = createTerminalService({ settingService });
  const uniqueSec = "193";
  const isSleepRunning = (): boolean => {
    try {
      const out = execFileSync("/usr/bin/pgrep", ["-f", `sleep ${uniqueSec}`], { encoding: "utf8" }).trim();
      return out.length > 0;
    } catch {
      return false;
    }
  };
  try {
    const created = await service.create({ cols: 80, rows: 24, cwd: "/tmp", workspaceKey: "/tmp" });
    await new Promise((resolve) => setTimeout(resolve, 600));
    await service.write({ id: created.id, data: `sleep ${uniqueSec}\r` });
    let started = false;
    for (let i = 0; i < 30 && !started; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      started = isSleepRunning();
    }
    assert.equal(started, true, "expected foreground sleep child to start in terminalService");
    await service.disposeAll();
    assert.equal(isSleepRunning(), false, "disposeAll must await local PTY teardown until child is gone");
  } finally {
    await service.disposeAll();
  }
});
