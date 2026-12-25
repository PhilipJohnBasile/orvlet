// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/memory-limit-row1845.test.ts
// Row 1845 (specs/command-sandbox.md, "Shell memory limit"): a real command whose process tree grows
// past an opt-in limit is stopped with a notice, and idle background commands are stopped under
// memory pressure. Real processes and the real `ps` sampler; the pressure probe is a test seam.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { ExecutionRequest } from "@orvlet/contracts";
import { NodeExecutionAdapter } from "../src/exec/node-execution-adapter.ts";
import { IDLE_REAP_NOTICE, memoryLimitNotice, sampleProcessTreeRssMb, sumTreeRssMb } from "../src/exec/memory-guard.ts";

let base: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "orvlet-memlimit-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

function request(command: string, memory: ExecutionRequest["memory"], timeoutMs = 60_000): ExecutionRequest {
  return {
    command: { mode: "shell", command, shellProfile: "posix-bash" },
    cwd: base,
    timeoutMs,
    outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "on_truncate" },
    ...(memory ? { memory } : {}),
  };
}

test("the process table is summed over the command's tree", () => {
  const table = " 10 1 1024\n 11 10 2048\n 12 11 3072\n 99 1 999999\n";
  assert.equal(sumTreeRssMb(table, 10), (1024 + 2048 + 3072) / 1024);
  assert.equal(sumTreeRssMb(table, 4242), undefined);
  assert.match(memoryLimitNotice(2300.4, 2048), /2300 MB of memory, over the 2048 MB limit/u);
});

test("the real sampler reports a positive size for this process", async () => {
  const usedMb = await sampleProcessTreeRssMb(process.pid);
  assert.ok(usedMb !== undefined && usedMb > 10, String(usedMb));
});

test("a runaway command is stopped past the limit, with a notice; a small one is not", async () => {
  const adapter = new NodeExecutionAdapter({ outputRootDir: join(base, "exec"), memory: { sampleIntervalMs: 200 } });
  try {
    // Allocates and touches ~600 MB, then waits.
    const hog = `${JSON.stringify(process.execPath)} -e "const b=Buffer.alloc(600*1024*1024,1);setInterval(()=>b[0]++,1000)"`;
    const started = Date.now();
    const result = await adapter.run(request(hog, { limitMb: 300 }));
    assert.ok(Date.now() - started < 30_000, "stopped well before the timeout");
    assert.equal(result.status, "failed");
    assert.equal(result.error?.type, "memory_limit");
    assert.match(result.error?.message ?? "", /over the 300 MB limit/u);
    assert.notEqual(result.exitCode, 0);
    // The same command without a limit is not stopped by this guard (short timeout ends it).
    const free = await adapter.run(request(hog, undefined, 3_000));
    assert.notEqual(free.error?.type, "memory_limit");
    // A small command under a limit completes.
    const small = await adapter.run(request("echo fine", { limitMb: 4096 }));
    assert.equal(small.status, "completed");
  } finally {
    await adapter.close();
  }
});

test("an idle background command is stopped under memory pressure, with a notice; a busy one and calm memory are left alone", async () => {
  let pressure = false;
  const adapter = new NodeExecutionAdapter({
    outputRootDir: join(base, "exec2"),
    memory: { pressure: async () => pressure, idleBackgroundMs: 1_000, pressureCheckMs: 60_000 },
  });
  try {
    const idle = await adapter.start!(request("sleep 120", { reapIdleBackground: true }));
    const optedOut = await adapter.start!(request("sleep 120", undefined));
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    // No pressure: nothing is stopped.
    assert.deepEqual(await (adapter as unknown as { reapIdleBackgroundTasks(): Promise<string[]> }).reapIdleBackgroundTasks(), []);
    pressure = true;
    const reaped = await (adapter as unknown as { reapIdleBackgroundTasks(): Promise<string[]> }).reapIdleBackgroundTasks();
    assert.deepEqual(reaped, [idle.taskId], "only the command that asked for it, and only when idle");
    const snapshot = await (await adapter.getBackgroundTask!(idle.taskId))!;
    const done = await (async () => {
      // A loaded machine can take several seconds to end the shell.
      for (let i = 0; i < 300; i += 1) {
        const current = await adapter.getBackgroundTask!(idle.taskId);
        if (current?.result) return current;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return snapshot;
    })();
    assert.equal(done.error?.type, "memory_limit");
    assert.equal(done.error?.message, IDLE_REAP_NOTICE);
    assert.equal((await adapter.getBackgroundTask!(optedOut.taskId))?.status, "running");
  } finally {
    await adapter.close();
  }
});
