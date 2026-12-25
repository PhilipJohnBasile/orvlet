// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/timeout-process-group-row2518.test.ts
// Row 2518 (specs/command-sandbox.md, "Timeout stops the whole process group"): when a command times out,
// every process it started is stopped, and the tool result says so. A real shell starts a background
// grandchild that would outlive the shell; after the timeout the grandchild must be gone.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { ExecutionRequest } from "@orvlet/contracts";
import { NodeExecutionAdapter } from "../src/exec/node-execution-adapter.ts";

let base: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "orvlet-timeout-pg-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

test("a timed-out command stops the background grandchild it started and says so", async () => {
  const adapter = new NodeExecutionAdapter({ outputRootDir: join(base, "exec") });
  const pidFile = join(base, "grandchild.pid");
  const request: ExecutionRequest = {
    command: {
      mode: "shell",
      command: `sleep 300 & echo $! > ${JSON.stringify(pidFile)}; sleep 300`,
      shellProfile: "posix-bash",
    },
    cwd: base,
    timeoutMs: 1_500,
    outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "on_truncate" },
  };
  try {
    const started = Date.now();
    const result = await adapter.run(request);
    assert.ok(Date.now() - started < 20_000, "returned soon after the timeout");
    assert.equal(result.status, "timed_out");
    assert.equal(result.timedOut, true);
    assert.match(result.error?.message ?? "", /timed out after .*the command and everything it started were stopped/u);
    const grandchild = Number((await readFile(pidFile, "utf8")).trim());
    assert.ok(grandchild > 1, "the grandchild pid was recorded");
    const deadline = Date.now() + 8_000;
    while (alive(grandchild) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(alive(grandchild), false, "the grandchild is gone");
  } finally {
    await adapter.close();
  }
});
