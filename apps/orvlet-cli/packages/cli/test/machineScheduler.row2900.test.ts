// Row 2900: `orvlet machine` against a real data folder — the request an agent writes, the status
// it reads and the exit code it returns. The Local Host runner itself is proven in
// packages/services/test/machineSchedulerRunner.row2900.test.ts and in the real app fixture. Run:
// pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/machineScheduler.row2900.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { machineSchedulerStateSchema } from "@orvlet/shared/machine-scheduler-protocol";
import { machineSchedulerPaths, writeMachineSchedulerState } from "@orvlet/shared/machine-scheduler-node";
import { machineDataRoot, parseMemoryBytes, runMachineCommand } from "../src/machine-command.js";

const GIB = 1024 ** 3;
const CLOCK = 1_700_000_000_000;

function streams(): { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream; out(): string; err(): string } {
  const out: string[] = [];
  const err: string[] = [];
  const sink = (target: string[]) =>
    new Writable({
      write(chunk: unknown, _encoding: string, done: () => void) {
        target.push(String(chunk));
        done();
      },
    });
  return { stdout: sink(out), stderr: sink(err), out: () => out.join(""), err: () => err.join("") };
}

function state(jobs: unknown[], memory = true) {
  return machineSchedulerStateSchema.parse({
    version: 1,
    runner: "running",
    updatedAt: CLOCK,
    jobs,
    ...(memory
      ? { memory: { availableBytes: 90 * GIB, totalBytes: 128 * GIB, swapUsedBytes: 1 * GIB, swapTotalBytes: 8 * GIB, sampledAt: CLOCK } }
      : {}),
  });
}

const job = (overrides: Record<string, unknown> = {}) => ({
  id: "job_abcdefgh1234",
  kind: "build",
  label: "build the parser",
  agent: "agent-alpha",
  priority: "normal",
  argv: ["node", "-e", "process.exit(0)"],
  memoryBytes: 2 * GIB,
  needs: [],
  timeoutMs: 60_000,
  createdAt: CLOCK,
  state: "queued",
  ...overrides,
});

test("sizes and the data folder resolve as the app's do", () => {
  assert.equal(parseMemoryBytes("16G"), 16 * GIB);
  assert.equal(parseMemoryBytes("1536M"), 1536 * 1024 ** 2);
  assert.equal(parseMemoryBytes("4096"), 4096);
  assert.equal(parseMemoryBytes("nope"), undefined);
  assert.equal(machineDataRoot({ ORVLET_DATA_BASE_DIR: "/tmp/base" }), "/tmp/base/.orvlet");
  assert.equal(machineDataRoot({ HOME: "/tmp/home" }, "/tmp/explicit"), "/tmp/explicit");
});

test("status prints the queue, the slots, the guard and why each job waits", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "machine-cli-"));
  try {
    await writeMachineSchedulerState(dataRoot, state([
      job({ state: "running", startedAt: CLOCK - 5_000, kind: "gpu", label: "Flint bench" }),
      job({ id: "job_queued00001", label: "second build" }),
    ]));
    const io = streams();
    const code = await runMachineCommand({
      argv: ["status", "--data-root", dataRoot],
      stdout: io.stdout,
      stderr: io.stderr,
      env: {},
      cwd: dataRoot,
      version: "test",
      now: () => CLOCK,
    });
    assert.equal(code, 0, io.err());
    const text = io.out();
    assert.match(text, /Machine queue: 1 running · 1 waiting/u);
    assert.match(text, /Memory: 90 GB available of 128 GB · 1.0 GB swapped/u);
    assert.match(text, /1\. +build second build — agent-alpha —/u);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("status --json is the snapshot the app shows", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "machine-cli-"));
  try {
    await writeMachineSchedulerState(dataRoot, state([job()]));
    const io = streams();
    const code = await runMachineCommand({ argv: ["status", "--json", "--data-root", dataRoot], stdout: io.stdout, stderr: io.stderr, env: {}, cwd: dataRoot, version: "test", now: () => CLOCK });
    assert.equal(code, 0, io.err());
    const parsed = JSON.parse(io.out()) as { jobs: Array<{ label: string }>; positions: Record<string, number> };
    assert.equal(parsed.jobs[0]?.label, "build the parser");
    assert.equal(parsed.positions.job_abcdefgh1234, 1);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("run writes one request and exits with the job's answer", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "machine-cli-"));
  try {
    await writeMachineSchedulerState(dataRoot, state([]));
    const io = streams();
    let finished = false;
    const code = await runMachineCommand({
      argv: ["run", "--label", "compile", "--agent", "agent-beta", "--data-root", dataRoot, "--", "node", "-e", "process.exit(0)"],
      stdout: io.stdout,
      stderr: io.stderr,
      env: {},
      cwd: dataRoot,
      version: "test",
      now: () => CLOCK,
      sleep: async () => {
        if (finished) return;
        finished = true;
        const inbox = await readdir(machineSchedulerPaths(dataRoot).inbox);
        assert.equal(inbox.length, 1);
        const request = JSON.parse(await readFile(join(machineSchedulerPaths(dataRoot).inbox, inbox[0]!), "utf8")) as { id: string };
        await writeMachineSchedulerState(dataRoot, state([
          job({ id: request.id, label: "compile", agent: "agent-beta", state: "done", exitCode: 0, startedAt: CLOCK, finishedAt: CLOCK + 2_000, outputTail: ["ok"] }),
        ]));
      },
    });
    assert.equal(code, 0, io.err());
    assert.match(io.out(), /Queued job_[a-z0-9]+: build · compile · agent agent-beta/u);
    assert.match(io.out(), /Done: compile/u);
    assert.match(io.out(), /^ok$/mu);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("a failed job exits non-zero with its reason and its last lines", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "machine-cli-"));
  try {
    await writeMachineSchedulerState(dataRoot, state([
      job({ state: "failed", exitCode: 2, reason: "Exited with code 2.", startedAt: CLOCK, finishedAt: CLOCK + 1_000, outputTail: ["error: nope"] }),
    ]));
    const io = streams();
    const code = await runMachineCommand({ argv: ["wait", "job_abcdefgh1234", "--data-root", dataRoot], stdout: io.stdout, stderr: io.stderr, env: {}, cwd: dataRoot, version: "test", now: () => CLOCK });
    assert.equal(code, 1);
    assert.match(io.out(), /Failed: build the parser/u);
    assert.match(io.out(), /error: nope/u);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("without a running app the command says so and starts nothing", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "machine-cli-"));
  try {
    const io = streams();
    const code = await runMachineCommand({
      argv: ["run", "--data-root", dataRoot, "--", "node", "-e", "1"],
      stdout: io.stdout,
      stderr: io.stderr,
      env: {},
      cwd: dataRoot,
      version: "test",
      now: () => CLOCK,
    });
    assert.equal(code, 3);
    assert.match(io.err(), /machine queue is not running/u);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("cancel asks the runner through a marker file and reports the new state", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "machine-cli-"));
  try {
    await writeMachineSchedulerState(dataRoot, state([job({ state: "running", startedAt: CLOCK })]));
    const io = streams();
    let first = true;
    const code = await runMachineCommand({
      argv: ["cancel", "job_abcdefgh1234", "--data-root", dataRoot],
      stdout: io.stdout,
      stderr: io.stderr,
      env: {},
      cwd: dataRoot,
      version: "test",
      now: () => CLOCK,
      sleep: async () => {
        const markers = await readdir(machineSchedulerPaths(dataRoot).cancel);
        assert.deepEqual(markers, ["job_abcdefgh1234.json"]);
        if (!first) return;
        first = false;
        await writeMachineSchedulerState(dataRoot, state([
          job({ state: "cancelled", reason: "Cancelled by the user.", startedAt: CLOCK, finishedAt: CLOCK + 500 }),
        ]));
      },
    });
    assert.equal(code, 4);
    assert.match(io.out(), /Cancelled: build the parser/u);
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("usage errors are one sentence and exit 2", async () => {
  const io = streams();
  const noCommand = await runMachineCommand({ argv: [], stdout: io.stdout, stderr: io.stderr, env: {}, cwd: "/tmp", version: "test", now: () => CLOCK });
  assert.equal(noCommand, 0);
  assert.match(io.out(), /orvlet machine run/u);

  const badKind = streams();
  const code = await runMachineCommand({
    argv: ["run", "--kind", "nope", "--", "true"],
    stdout: badKind.stdout,
    stderr: badKind.stderr,
    env: {},
    cwd: "/tmp",
    version: "test",
    now: () => CLOCK,
  });
  assert.equal(code, 2);
  assert.match(badKind.err(), /--kind must be one of/u);
});
