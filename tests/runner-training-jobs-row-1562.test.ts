// Row 1562 runner training jobs (specs/runner-training-jobs-row-1562.md): the shared schemas and rules,
// and the runner-side supervisor script run as local processes (no SSH, no model). The SSH, upload and
// import paths against a separate machine are in runner-training-jobs-container.row1562.test.ts.
// Run with: pnpm exec tsx --test tests/runner-training-jobs-row-1562.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { promisify } from "node:util";
import {
  presetHyperparameters,
  runnerProgressFromLines,
  runnerTrainingJobSchema,
  runnerUploadDigestInput,
  trainingRequestSchema,
} from "../packages/shared/src/train-and-export/index.ts";

const exec = promisify(execFile);
const repository = new URL("../", import.meta.url).pathname;
const SUPERVISOR = join(repository, "packages/desktop/native/train-worker/orvlet_runner_job.py");
const PYTHON = process.env.ORVLET_TEST_PYTHON ?? "python3";
const root = await mkdtemp(join(tmpdir(), "orvlet-row1562-supervisor-"));
after(() => rm(root, { recursive: true, force: true }));

test("requests: a submission needs the reviewed digest, a confirmed identity, approval and a bounded budget", () => {
  const submit = { op: "submitRunnerTrainingJob", reviewId: "00000000-0000-4000-8000-000000000001", uploadSHA256: "a".repeat(64), confirmIdentity: "ssh://runner/~/x", approveUpload: true, budget: { maxMinutes: 30 }, retention: "keep-on-runner" };
  assert.equal(trainingRequestSchema.safeParse(submit).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...submit, approveUpload: false }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...submit, budget: { maxMinutes: 0 } }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...submit, budget: { maxMinutes: 2000 } }).success, false, "at most a day");
  assert.equal(trainingRequestSchema.safeParse({ ...submit, budget: { maxMinutes: 30, maxCpuMinutes: 10 } }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...submit, retention: "forever" }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...submit, uploadSHA256: "x" }).success, false);
  const review = { op: "reviewRunnerTrainingUpload", environment: "trainer", workload: { kind: "sft-lora", model: "m", datasetPath: "/data.jsonl", hyperparameters: presetHyperparameters("quick") } };
  assert.equal(trainingRequestSchema.safeParse(review).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...review, environment: "Bad Name" }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...review, workload: { ...review.workload, datasetPath: "relative.jsonl" } }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...review, workload: { ...review.workload, kind: "hosted" } }).success, false);
});

test("the approved digest covers every file name, size and SHA-256, in a stable order", () => {
  const files = [
    { name: "program/b.py", sha256: "b".repeat(64), bytes: 2 },
    { name: "inputs/a.json", sha256: "a".repeat(64), bytes: 1 },
  ];
  const text = runnerUploadDigestInput(files);
  assert.equal(text, `inputs/a.json ${"a".repeat(64)} 1\nprogram/b.py ${"b".repeat(64)} 2\n`);
  assert.equal(runnerUploadDigestInput([...files].reverse()), text);
  assert.notEqual(runnerUploadDigestInput([{ ...files[0]!, bytes: 3 }, files[1]!]), text, "a size change changes the digest");
});

test("progress comes only from well-formed worker events", () => {
  const lines = [
    '{"event":"progress","iteration":3,"iterations":30,"trainLoss":1.5,"trainedTokens":40}',
    "not json",
    '{"event":"progress","iteration":"4"}',
    '{"event":"validation","iteration":3,"validLoss":1.2}',
    '{"event":"progress","iteration":5,"iterations":30,"trainLoss":null,"trainedTokens":60}',
  ];
  assert.deepEqual(runnerProgressFromLines(lines), { iteration: 5, iterations: 30, trainLoss: null, trainedTokens: 60, validLoss: 1.2 });
  assert.equal(runnerProgressFromLines(["{}", "[]"]), undefined);
});

test("a job record without its runner folder name, identity or budget is not valid", () => {
  const base = {
    id: "00000000-0000-4000-8000-000000000002", remoteId: "t-0123456789ab", environment: "trainer", identity: "ssh://runner/~/x", reviewId: "00000000-0000-4000-8000-000000000003",
    workload: { kind: "sft-lora", model: "m", datasetPath: "/d.jsonl", hyperparameters: presetHyperparameters("quick") }, modelId: "m", datasetName: "d.jsonl", datasetSHA256: "c".repeat(64),
    trainExamples: 4, validExamples: 0, uploadSHA256: "d".repeat(64), uploadBytes: 10, uploadFiles: 3, budget: { maxMinutes: 5 }, retention: "keep-on-runner", state: "running", events: [], createdAt: 1, updatedAt: 1,
  };
  assert.equal(runnerTrainingJobSchema.safeParse(base).success, true);
  assert.equal(runnerTrainingJobSchema.safeParse({ ...base, remoteId: "../x" }).success, false);
  assert.equal(runnerTrainingJobSchema.safeParse({ ...base, identity: undefined }).success, false);
  assert.equal(runnerTrainingJobSchema.safeParse({ ...base, budget: undefined }).success, false);
});

// ── The runner-side supervisor, as local processes ──

async function supervisor(command: string, folder: string) {
  const { stdout } = await exec(PYTHON, ["-I", SUPERVISOR, command, folder], { timeout: 60_000 });
  return stdout.trim();
}

async function jobFolder(name: string, argv: string[], limits: { maxSeconds: number; maxCpuSeconds?: number; stdinStop?: boolean; stopGraceSeconds?: number }) {
  const folder = join(root, name);
  await mkdir(join(folder, "inputs"), { recursive: true });
  await mkdir(join(folder, "outputs"), { recursive: true });
  await writeFile(join(folder, "job.json"), JSON.stringify({ version: 1, id: name, argv, env: {}, stopGraceSeconds: limits.stopGraceSeconds ?? 2, stdinStop: limits.stdinStop ?? false, ...limits }));
  return folder;
}

async function settled(folder: string, timeoutMs = 60_000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = JSON.parse(await supervisor("status", folder)) as Record<string, unknown>;
    if (!["running", "starting", "prepared"].includes(String(status.state))) return status;
    if (Date.now() > deadline) throw new Error(`still ${status.state}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

test("the supervisor runs once per folder, records the outcome and a SHA-256 manifest of the outputs", async () => {
  const program = "import os,sys; open('outputs/a.txt','w').write('hello'); os.makedirs('outputs/d', exist_ok=True); open('outputs/d/b.bin','wb').write(b'\\x00\\x01'); print('{\"event\":\"progress\",\"iteration\":1}')";
  const folder = await jobFolder("ok", ["{python}", "-c", program], { maxSeconds: 60 });
  assert.match(await supervisor("start", folder), /^started \d+$/u);
  assert.equal(await supervisor("start", folder).catch((error: { stdout?: string }) => error.stdout?.trim()), "already-started", "a second start starts nothing");
  const status = await settled(folder);
  assert.equal(status.state, "succeeded");
  assert.equal(status.exitCode, 0);
  assert.deepEqual(status.progressTail, ['{"event":"progress","iteration":1}']);
  const manifestBytes = await readFile(join(folder, "manifest.json"));
  assert.equal(createHash("sha256").update(manifestBytes).digest("hex"), status.manifestSHA256);
  const manifest = JSON.parse(manifestBytes.toString("utf8")) as { files: Array<{ name: string; bytes: number; sha256: string }> };
  assert.deepEqual(manifest.files.map((file) => [file.name, file.bytes]), [["a.txt", 5], ["d/b.bin", 2]]);
  assert.equal(manifest.files[0]!.sha256, createHash("sha256").update("hello").digest("hex"));
  assert.equal(await supervisor("remove", folder), "removed");
  assert.equal(JSON.parse(await supervisor("status", folder)).state, "missing");
});

test("the wall-clock limit, the CPU-time limit and a cancel each stop the whole process group", async () => {
  const sleeper = await jobFolder("wall", ["sh", "-c", "sleep 30 & sleep 30"], { maxSeconds: 1 });
  await supervisor("start", sleeper);
  const timed = await settled(sleeper);
  assert.equal(timed.state, "timed-out");
  assert.ok(Number(timed.wallSeconds) < 20, String(timed.wallSeconds));

  const spinner = await jobFolder("cpu", ["{python}", "-c", "while True: pass"], { maxSeconds: 120, maxCpuSeconds: 1 });
  await supervisor("start", spinner);
  const cpu = await settled(spinner);
  assert.equal(cpu.state, "cpu-limit");
  assert.ok(Number(cpu.cpuSeconds) >= 1, String(cpu.cpuSeconds));

  const graceful = await jobFolder("cancel", ["{python}", "-c", "import sys; line=sys.stdin.readline(); print('{\"event\":\"stopped\",\"got\":' + repr(line.strip()).replace(\"'\", '\"') + '}')"], { maxSeconds: 120, stdinStop: true });
  await supervisor("start", graceful);
  assert.equal(await supervisor("cancel", graceful), "cancel-requested");
  const cancelled = await settled(graceful);
  assert.equal(cancelled.state, "cancelled");
  assert.deepEqual(cancelled.progressTail, ['{"event":"stopped","got":"stop"}'], "the worker was asked to stop on stdin first");
  assert.equal(await supervisor("cancel", graceful), "not-running");
});

test("verify reports every uploaded file whose digest differs from inputs.json, and refuses unsafe names", async () => {
  const folder = await jobFolder("verify", ["true"], { maxSeconds: 5 });
  await writeFile(join(folder, "inputs", "a.txt"), "abc");
  await writeFile(join(folder, "inputs.json"), JSON.stringify({ files: {
    "inputs/a.txt": { sha256: createHash("sha256").update("abc").digest("hex"), bytes: 3 },
    "inputs/missing.txt": { sha256: "0".repeat(64), bytes: 1 },
    "../escape": { sha256: "0".repeat(64), bytes: 1 },
  } }));
  const result = JSON.parse(await supervisor("verify", folder)) as { ok: boolean; problems: Array<{ name: string; problem: string }> };
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems.map((problem) => [problem.name, problem.problem]).sort(), [["../escape", "unsafe-name"], ["inputs/missing.txt", "missing"]]);
  await writeFile(join(folder, "inputs", "a.txt"), "abd");
  const changed = JSON.parse(await supervisor("verify", folder)) as { problems: Array<{ name: string; problem: string }> };
  assert.ok(changed.problems.some((problem) => problem.name === "inputs/a.txt" && problem.problem === "digest"));
});
