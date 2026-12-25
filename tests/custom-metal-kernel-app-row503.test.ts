import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMetalKernelRunner } from "../packages/desktop/src/main/training/metalKernelRunnerV153Row503.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";
import { METAL_KERNEL_EXAMPLE_REQUEST, trainingRequestSchema } from "../packages/shared/src/train-and-export/index.ts";

const requestId = "0d4c1f3a-62b8-4d5e-9d0e-0c5a7f9d4e11";
const secondId = "b9d1b1f2-7a54-4a50-8f1d-5b3f8f2f9d77";

async function fakeEngine(directory: string, body: string) {
  const path = join(directory, "orvlet-engine");
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

test("the protocol requires the literal approval and a bounded request", () => {
  const valid = { op: "runMetalKernel", requestId, approved: true, request: METAL_KERNEL_EXAMPLE_REQUEST };
  assert.equal(trainingRequestSchema.safeParse(valid).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...valid, approved: false }).success, false);
  const { approved: _approved, ...withoutApproval } = valid;
  assert.equal(trainingRequestSchema.safeParse(withoutApproval).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...valid, request: "x".repeat(4 * 1024 * 1024 + 1) }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...valid, extra: 1 }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ op: "cancelMetalKernel", requestId }).success, true);
  assert.equal(JSON.parse(METAL_KERNEL_EXAMPLE_REQUEST).name, "elementwise_exp");
});

test("the runner passes stdin to the command with a minimal environment and returns its result", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-metal-kernel-"));
  try {
    const engine = await fakeEngine(directory, `[ "$1" = "metal-kernel" ] || exit 2\nenv | grep -E '^(HOME|SECRET)=' && exit 3\nread line\nprintf '{"echo":%s}\\n' "$line"\necho "diag" >&2`);
    const runner = createMetalKernelRunner({ engineExecutable: engine, env: { PATH: "/usr/bin:/bin", HOME: "/Users/someone", SECRET: "x" } });
    const result = await runner.run({ requestId, callerId: 1, request: '"hello"\n' });
    assert.equal(result.status, "completed");
    assert.equal(result.exitCode, 0);
    assert.equal(result.resultJson, '{"echo":"hello"}');
    assert.equal(result.diagnostics.trim(), "diag");
    assert.equal(runner.active(), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a nonzero exit, a deadline exit and an empty result are reported as they happened", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-metal-kernel-"));
  try {
    const failing = createMetalKernelRunner({ engineExecutable: await fakeEngine(directory, "echo 'kernel_failed: error: use of undeclared identifier' >&2\nexit 1"), env: {} });
    const failed = await failing.run({ requestId, callerId: 1, request: "{}" });
    assert.equal(failed.status, "failed");
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.resultJson, "");
    assert.match(failed.diagnostics, /undeclared identifier/u);

    const slow = createMetalKernelRunner({ engineExecutable: await fakeEngine(directory, "echo 'deadline' >&2\nexit 124"), env: {} });
    assert.equal((await slow.run({ requestId, callerId: 1, request: "{}" })).status, "timed_out");

    const silent = createMetalKernelRunner({ engineExecutable: await fakeEngine(directory, "exit 0"), env: {} });
    const none = await silent.run({ requestId, callerId: 1, request: "{}" });
    assert.equal(none.status, "failed", "a zero exit without a result line is not a success");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("cancel stops the running command, only for the starting window, and one run at a time", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-metal-kernel-"));
  try {
    const runner = createMetalKernelRunner({ engineExecutable: await fakeEngine(directory, "exec sleep 30"), env: { PATH: "/usr/bin:/bin" }, killGraceMs: 500 });
    const pending = runner.run({ requestId, callerId: 7, request: "{}" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(runner.active(), true);
    await assert.rejects(runner.run({ requestId: secondId, callerId: 7, request: "{}" }), /already running/u);
    assert.equal(runner.cancel(requestId, 8), false, "another window cannot cancel");
    assert.equal(runner.cancel(secondId, 7), false, "a different request id is not cancelled");
    assert.equal(runner.cancel(requestId, 7), true);
    const result = await pending;
    assert.equal(result.status, "cancelled");
    assert.equal(result.signal, "SIGTERM");
    assert.ok(result.elapsedMs < 5_000);
    assert.equal(runner.active(), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the hard cap kills a command that ignores SIGTERM", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-metal-kernel-"));
  try {
    const engine = await fakeEngine(directory, "trap '' TERM\nwhile true; do sleep 1; done");
    const runner = createMetalKernelRunner({ engineExecutable: engine, env: { PATH: "/usr/bin:/bin" }, hardTimeoutMs: 200, killGraceMs: 300 });
    const result = await runner.run({ requestId, callerId: 1, request: "{}" });
    assert.equal(result.status, "timed_out");
    assert.equal(result.signal, "SIGKILL");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a build without the Engine refuses to run a kernel", async () => {
  const runner = createMetalKernelRunner({ engineExecutable: null, env: {} });
  await assert.rejects(runner.run({ requestId, callerId: 1, request: "{}" }), /does not include the Orvlet Engine/u);
});

test("the Train supervisor routes run and cancel through the runner and refuses a second run", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-metal-kernel-"));
  try {
    const engine = await fakeEngine(directory, 'read line\nif [ "$line" = "slow" ]; then exec sleep 30; fi\nprintf \'{"ok":true}\\n\'');
    const owner = createTrainingSupervisor({
      dataRoot: directory,
      workerScript: "/unused/orvlet_train.py",
      converterScript: undefined,
      engineExecutable: engine,
      env: { PATH: "/usr/bin:/bin" },
      logger: { info: () => undefined, warn: () => undefined },
      models: async () => [],
      modelsDirectory: async () => join(directory, "models"),
      networkEnv: async () => ({}),
      totalMemoryBytes: 8 * 1024 ** 3,
      pythonCandidates: [],
    });
    try {
      const unapproved = await owner.handle({ op: "runMetalKernel", requestId, approved: false, request: "{}" }, 3);
      assert.equal(unapproved.ok, false);
      const done = await owner.handle({ op: "runMetalKernel", requestId, approved: true, request: "fast\n" }, 3);
      assert.equal(done.ok, true);
      assert.equal(done.metalKernel?.status, "completed");
      assert.equal(done.metalKernel?.resultJson, '{"ok":true}');

      const slow = owner.handle({ op: "runMetalKernel", requestId: secondId, approved: true, request: "slow\n" }, 3);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const refused = await owner.handle({ op: "runMetalKernel", requestId, approved: true, request: "fast\n" }, 3);
      assert.equal(refused.ok, false);
      assert.match(refused.error ?? "", /still running/u);
      const wrongWindow = await owner.handle({ op: "cancelMetalKernel", requestId: secondId }, 4);
      assert.equal(wrongWindow.ok, false);
      const cancelled = await owner.handle({ op: "cancelMetalKernel", requestId: secondId }, 3);
      assert.equal(cancelled.ok, true);
      assert.equal((await slow).metalKernel?.status, "cancelled");
    } finally {
      await owner.dispose();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
