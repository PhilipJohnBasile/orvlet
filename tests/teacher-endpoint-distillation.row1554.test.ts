// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 1554 external teacher routes (specs/teacher-distillation-v153.md, "External teacher routes").
// Run with: pnpm exec tsx --test tests/teacher-endpoint-distillation.row1554.test.ts
// The contract tests always run. The real runs start the real worker through the supervisor and need:
//   ORVLET_DISTILL_TEST_PYTHON        a Python with mlx-lm (the student trains on this Mac)
//   ORVLET_TEST_TEACHER_GGUF          a teacher GGUF for llama-server on this Mac's loopback (Qwen3-4B)
//   ORVLET_TEST_RUNNER_TEACHER_GGUF   a teacher GGUF served inside the runner container (Qwen3-1.7B)
//   ORVLET_TEST_TRAINING_RUNNER_IMAGE the runner image (tests/support/training-runner-image), with DOCKER_HOST
// ORVLET_DISTILL_RECEIPT_DIR, when set, receives each real run's report.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { trainingRequestSchema, type DistillationReport, type OrvletEngineModel, type TrainingJob } from "../packages/shared/src/index.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";
import { startTrainingRunner, trainingRunnerImage, type TrainingRunner } from "./support/trainingRunnerContainer.ts";

const repository = new URL("../", import.meta.url).pathname;
const fixtures = join(repository, "tests/fixtures/distillation-v153");
const workerScript = join(repository, "packages/desktop/native/train-worker/orvlet_train.py");
const trainPath = join(fixtures, "train.jsonl");
const heldOutPath = join(fixtures, "held-out.jsonl");
const PYTHON = process.env.ORVLET_DISTILL_TEST_PYTHON?.trim() || undefined;
const LOCAL_GGUF = process.env.ORVLET_TEST_TEACHER_GGUF?.trim() || undefined;
const RUNNER_GGUF = process.env.ORVLET_TEST_RUNNER_TEACHER_GGUF?.trim() || undefined;
const LLAMA_SERVER = process.env.ORVLET_TEST_LLAMA_SERVER?.trim() || "llama-server";
const RECEIPTS = process.env.ORVLET_DISTILL_RECEIPT_DIR?.trim() || undefined;
const STUDENT = join(homedir(), ".orvlet/models/mlx-community--Qwen3-0.6B-bf16");
const studentPresent = await stat(STUDENT).then(() => true, () => false);
const skipLocal = PYTHON && LOCAL_GGUF && studentPresent ? false : "needs ORVLET_DISTILL_TEST_PYTHON, ORVLET_TEST_TEACHER_GGUF and the local Qwen3-0.6B-bf16 student";
const skipRunner = PYTHON && RUNNER_GGUF && trainingRunnerImage && studentPresent ? false : "needs ORVLET_DISTILL_TEST_PYTHON, ORVLET_TEST_RUNNER_TEACHER_GGUF, ORVLET_TEST_TRAINING_RUNNER_IMAGE and the student";
const root = await mkdtemp(join(tmpdir(), "orvlet-row1554-endpoint-"));
const digest = (letter: string) => letter.repeat(64);

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function receipt(label: string, value: unknown): Promise<void> {
  if (!RECEIPTS) return;
  await mkdir(RECEIPTS, { recursive: true });
  await writeFile(join(RECEIPTS, `${label}.json`), JSON.stringify(value, null, 2));
}

// ── Contract ──

test("an endpoint or runner teacher is admitted only for on-policy top-k distillation with a declared revision", () => {
  const base = { op: "startDistillation", name: "ep", studentModel: "s", trainPath: "/a.jsonl", heldOutPath: "/b.jsonl" };
  const onPolicy = { kind: "on-policy", payload: "topk", topK: 20 };
  const endpoint = { kind: "endpoint", baseURL: "http://127.0.0.1:8080", model: "qwen3-4b-q8", revisionSHA256: digest("a"), license: "apache-2.0" };
  assert.equal(trainingRequestSchema.safeParse({ ...base, teacherRoute: endpoint, objective: onPolicy }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...base, teacherRoute: endpoint, objective: { kind: "logit", payload: "topk", topK: 20 } }).success, false, "logit KD needs a full local teacher");
  assert.equal(trainingRequestSchema.safeParse({ ...base, teacherRoute: endpoint, objective: { ...onPolicy, topK: 32 } }).success, false, "at most 20 log-probabilities");
  assert.equal(trainingRequestSchema.safeParse({ ...base, teacherRoute: endpoint, objective: { kind: "on-policy", payload: "full" } }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...base, teacherRoute: endpoint, teacherModel: "t", objective: onPolicy }).success, false, "one teacher only");
  assert.equal(trainingRequestSchema.safeParse({ ...base, objective: onPolicy }).success, false, "a teacher is required");
  assert.equal(trainingRequestSchema.safeParse({ ...base, teacherRoute: { ...endpoint, baseURL: "http://192.168.1.4:8080" }, objective: onPolicy }).success, false, "plain http only on loopback");
  assert.equal(trainingRequestSchema.safeParse({ ...base, teacherRoute: { ...endpoint, baseURL: "https://user:pw@example.com" }, objective: onPolicy }).success, false, "no credentials in the URL");
  assert.equal(trainingRequestSchema.safeParse({ ...base, teacherRoute: { ...endpoint, license: "llama3" }, objective: onPolicy }).success, false, "reuse-admitted licenses only");
  const runner = { kind: "runner", environment: "trainer", expectedIdentity: "ssh://runner/~/x", port: 8081, model: "m", revisionSHA256: digest("b"), weightsPath: "/models/m.gguf", license: "apache-2.0" };
  assert.equal(trainingRequestSchema.safeParse({ ...base, teacherRoute: runner, objective: onPolicy }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...base, teacherRoute: { ...runner, weightsPath: "/models/../etc/x" }, objective: onPolicy }).success, true, "the shape is checked here; Main refuses '..' before hashing");
  assert.equal(trainingRequestSchema.safeParse({ ...base, teacherRoute: { ...runner, weightsPath: "relative.gguf" }, objective: onPolicy }).success, false);
});

// ── Real runs ──

const library = (id: string, path: string): OrvletEngineModel => ({ id, name: id, source: "test", format: "safetensors", path, sizeBytes: 1, kind: "chat", readiness: "ready" });
const studentId = "mlx-community/Qwen3-0.6B-bf16";
const TRAINING = { iterations: 160, batchSize: 8, learningRate: 0.0001, rank: 8, scale: 10, numLayers: 16, maxSequenceLength: 128, seed: 1553 };
const ON_POLICY = { rolloutsPerStep: 8, maxInFlight: 4, maxNewTokens: 8, temperature: 1, teacherTokenBudget: 200_000, scoreDeadlineSeconds: 60 };

const children: ChildProcess[] = [];
let runner: TrainingRunner | undefined;
const supervisors: Array<ReturnType<typeof createTrainingSupervisor>> = [];
after(async () => {
  for (const supervisor of supervisors) await supervisor.dispose();
  for (const child of children) {
    if (child.pid && child.exitCode === null) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    }
  }
  await runner?.stop();
  if (!process.env.ORVLET_DISTILL_KEEP_ROOT) await rm(root, { recursive: true, force: true });
});

async function supervisorWith(env: NodeJS.ProcessEnv, label: string) {
  const dataRoot = join(root, label, "data");
  await mkdir(dataRoot, { recursive: true });
  const supervisor = createTrainingSupervisor({
    dataRoot,
    workerScript,
    converterScript: undefined,
    engineExecutable: null,
    env: { ...env, TMPDIR: process.env.TMPDIR ?? "/tmp" },
    logger: { info: () => {}, warn: () => {} },
    models: async () => [library(studentId, STUDENT)],
    modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}),
    totalMemoryBytes: 64 * 1024 ** 3,
    pythonCandidates: [],
    sampleAvailableMemory: async () => 50,
  });
  supervisors.push(supervisor);
  const used = await supervisor.handle({ op: "usePython", path: PYTHON! });
  assert.equal(used.ok, true, used.error);
  return supervisor;
}

async function waitForJob(supervisor: ReturnType<typeof createTrainingSupervisor>, id: string, timeoutMs = 1_500_000): Promise<TrainingJob> {
  const started = Date.now();
  for (;;) {
    const job = (await supervisor.handle({ op: "state" })).state?.jobs.find((item) => item.id === id);
    if (job && ["completed", "failed", "stopped"].includes(job.state)) return job;
    if (Date.now() - started > timeoutMs) throw new Error(`job ${id} stayed ${job?.state} (${job?.step ?? ""})`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function distill(supervisor: ReturnType<typeof createTrainingSupervisor>, name: string, teacherRoute: Record<string, unknown>, training = TRAINING, onPolicy = ON_POLICY) {
  const started = await supervisor.handle({ op: "startDistillation", name, teacherRoute: teacherRoute as never, studentModel: studentId, objective: { kind: "on-policy", payload: "topk", topK: 20, temperature: 1, onPolicy } as never, trainPath, heldOutPath, training: training as never });
  if (!started.ok) return { error: started.error ?? "refused" } as const;
  const job = await waitForJob(supervisor, started.jobId!);
  const view = (await supervisor.handle({ op: "state" })).state!.distillations!.find((item) => item.id === job.id);
  return { job, view } as const;
}

/** llama-server on this Mac's loopback, in its own process group. */
async function startLocalLlama(model: string, alias: string): Promise<number> {
  const port = await freePort();
  const child = spawn(LLAMA_SERVER, ["-m", model, "--alias", alias, "--host", "127.0.0.1", "--port", String(port), "-c", "8192", "-np", "4", "-ngl", "99"], { detached: true, stdio: "ignore" });
  children.push(child);
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const ok = await fetch(`http://127.0.0.1:${port}/health`).then((response) => response.ok, () => false);
    if (ok) return port;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("llama-server did not become healthy");
}

/**
 * A loopback proxy in front of the teacher that corrupts some answers the way a stale or confused
 * endpoint would: every `staleEvery`-th answer names another model, every `mismatchEvery`-th answer
 * counts a different prompt length. It proves the queue's rejection path with a real teacher.
 */
async function startFaultProxy(target: number, staleEvery: number, mismatchEvery: number, startAfter: number) {
  let count = 0;
  const faults = { stale: 0, mismatched: 0 };
  const server = createServer((incoming: IncomingMessage, outgoing: ServerResponse) => {
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const forward = httpRequest({ host: "127.0.0.1", port: target, path: incoming.url, method: incoming.method, headers: { "content-type": "application/json" } }, (answer) => {
        const parts: Buffer[] = [];
        answer.on("data", (chunk: Buffer) => parts.push(chunk));
        answer.on("end", () => {
          let body = Buffer.concat(parts).toString("utf8");
          if (incoming.url === "/v1/completions" && answer.statusCode === 200) {
            count += 1;
            const value = JSON.parse(body) as { model?: string; usage?: { prompt_tokens?: number } };
            if (count <= startAfter) {
              // The probe and the held-out references are answered faithfully.
            } else if (count % staleEvery === 0) {
              value.model = "another-model";
              faults.stale += 1;
            } else if (count % mismatchEvery === 0 && value.usage?.prompt_tokens !== undefined) {
              value.usage.prompt_tokens += 1;
              faults.mismatched += 1;
            }
            body = JSON.stringify(value);
          }
          outgoing.writeHead(answer.statusCode ?? 502, { "content-type": "application/json" });
          outgoing.end(body);
        });
      });
      forward.on("error", () => {
        outgoing.writeHead(502);
        outgoing.end();
      });
      forward.end(Buffer.concat(chunks));
    });
  });
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  return { port, faults, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function assertEndpointReport(report: DistillationReport, kind: "endpoint" | "runner") {
  assert.equal(report.status, "completed");
  assert.equal(report.objective?.label, "on-policy-top-k-approximate-kl");
  assert.equal(report.alignment, "probe-verified");
  assert.equal(report.teacherRoute?.kind, kind);
  assert.equal(report.teacher?.tokenizerSHA256, "none");
  assert.ok((report.onPolicy?.queue["admitted"] ?? 0) > 0);
  assert.ok((report.onPolicy?.peakInFlight ?? 99) <= (report.onPolicy?.maxInFlight ?? 0));
  assert.ok((report.onPolicy?.chargedTeacherTokens ?? Infinity) <= (report.onPolicy?.teacherTokenBudget ?? 0));
  const evaluation = report.evaluation!;
  assert.equal(evaluation.reloadedFusedExport.examples, 48);
  assert.ok(evaluation.reloadedFusedExport.teacherKL !== null && evaluation.originalStudent.teacherKL !== null);
}

let localGguf: { path: string; sha256: string } | undefined;
async function localTeacher() {
  if (!localGguf) {
    const path = await realpath(LOCAL_GGUF!);
    localGguf = { path, sha256: await sha256File(path) };
  }
  return localGguf;
}

test("row 1554 local endpoint: llama-server on this Mac's loopback scores the student's samples; Main verifies the declared revision", { skip: skipLocal, timeout: 2_400_000 }, async () => {
  const teacher = await localTeacher();
  const port = await startLocalLlama(teacher.path, "qwen3-4b-q8");
  const supervisor = await supervisorWith({ ...process.env, HOME: join(root, "home-local") }, "local");
  const route = { kind: "endpoint", baseURL: `http://127.0.0.1:${port}`, model: "qwen3-4b-q8", revisionSHA256: teacher.sha256, weightsPath: teacher.path, license: "apache-2.0" };
  // A declared revision that is not the weights file is refused before a job exists.
  const wrong = await distill(supervisor, "wrong revision", { ...route, revisionSHA256: digest("0") });
  assert.match("error" in wrong ? wrong.error : "", /not the declared revision/u);
  // A model name the server does not report is rejected by the probe, before any update.
  const misnamed = await distill(supervisor, "misnamed", { ...route, model: "not-the-served-model" }, { ...TRAINING, iterations: 4 });
  assert.ok(!("error" in misnamed), "the request itself is valid");
  if (!("error" in misnamed)) {
    assert.equal(misnamed.job.state, "failed");
    assert.match(misnamed.job.detail ?? "", /teacher_endpoint_mismatch/u);
    assert.equal(misnamed.view?.report.status, "rejected");
  }
  const run = await distill(supervisor, "endpoint on-policy", route);
  assert.ok(!("error" in run), "error" in run ? run.error : "");
  if ("error" in run) return;
  assert.equal(run.job.state, "completed", run.job.detail);
  assert.ok(run.view?.attested, "Main attested the run");
  const report = run.view!.report;
  await receipt("row1554-endpoint-local", report);
  assertEndpointReport(report, "endpoint");
  // A clean teacher never answers for another model or another sequence; transport failures are counted on their own.
  assert.equal(report.onPolicy?.queue["stale"], 0);
  assert.equal(report.onPolicy?.queue["mismatched"], 0);
  assert.equal(report.onPolicy?.queue["failed"] ?? 0, report.teacherRoute?.errors ?? 0);
  assert.ok(report.evaluation!.reloadedFusedExport.teacherKL! < report.evaluation!.originalStudent.teacherKL!, "the student moved toward the endpoint teacher on held-out references");
});

test("row 1554 local endpoint: stale and unconfirmed answers from a real teacher never reach the optimizer", { skip: skipLocal, timeout: 1_200_000 }, async () => {
  const teacher = await localTeacher();
  const port = await startLocalLlama(teacher.path, "qwen3-4b-q8");
  // The probe (7 answers) and the held-out references (48 items, about 200 positions) come first;
  // faults start after them, during training.
  const proxy = await startFaultProxy(port, 23, 29, 300);
  try {
    const supervisor = await supervisorWith({ ...process.env, HOME: join(root, "home-faults") }, "faults");
    const run = await distill(supervisor, "endpoint faults", { kind: "endpoint", baseURL: `http://127.0.0.1:${proxy.port}`, model: "qwen3-4b-q8", revisionSHA256: teacher.sha256, license: "apache-2.0" }, { ...TRAINING, iterations: 12 });
    assert.ok(!("error" in run), "error" in run ? run.error : "");
    if ("error" in run) return;
    const report = run.view?.report;
    await receipt("row1554-endpoint-faults", { report, injected: proxy.faults, job: { state: run.job.state, detail: run.job.detail } });
    assert.equal(run.job.state, "completed", run.job.detail);
    const queue = report!.onPolicy!.queue;
    assert.ok((queue["stale"] ?? 0) + (queue["mismatched"] ?? 0) > 0, `the injected faults were counted: ${JSON.stringify(queue)} ${JSON.stringify(proxy.faults)}`);
    assert.ok((queue["admitted"] ?? 0) > 0);
    assert.equal((queue["admitted"] ?? 0) + (queue["stale"] ?? 0) + (queue["mismatched"] ?? 0) + (queue["timedOut"] ?? 0) + (queue["incomplete"] ?? 0) + (queue["cancelled"] ?? 0) + (queue["failed"] ?? 0), queue["submitted"]);
  } finally {
    await proxy.close();
  }
});

test("row 1554 runner endpoint: a teacher served on the user's runner is reached through an SSH stdio relay; identity and revision are checked first", { skip: skipRunner, timeout: 2_400_000 }, async () => {
  runner = await startTrainingRunner({ image: trainingRunnerImage! });
  const gguf = await realpath(RUNNER_GGUF!);
  const revision = await sha256File(gguf);
  await runner.shell("mkdir -p /home/runner/models");
  await runner.copyIn(gguf, "/home/runner/models/teacher.gguf");
  // The user starts their teacher server on the runner's own loopback; Orvlet never starts it.
  const started = await runner.shell("nohup llama-server -m /home/runner/models/teacher.gguf --alias qwen3-1.7b-q8 --host 127.0.0.1 --port 8081 -c 4096 -np 2 -t 2 > /home/runner/llama.log 2>&1 & for i in $(seq 1 180); do python3 -c 'import urllib.request,sys; sys.exit(0 if b\"ok\" in urllib.request.urlopen(\"http://127.0.0.1:8081/health\").read() else 1)' 2>/dev/null && echo up && exit 0; sleep 1; done; tail -5 /home/runner/llama.log; exit 1");
  assert.equal(started.code, 0, started.stdout + started.stderr);
  const supervisor = await supervisorWith(runner.env, "runner");
  const identity = "ssh://runner/~/orvlet-training";
  const route = { kind: "runner", environment: "trainer", expectedIdentity: identity, port: 8081, model: "qwen3-1.7b-q8", revisionSHA256: revision, weightsPath: "/home/runner/models/teacher.gguf", license: "apache-2.0" };
  const moved = await distill(supervisor, "moved runner", { ...route, expectedIdentity: "ssh://runner/~/elsewhere" });
  assert.match("error" in moved ? moved.error : "", /now names .*nothing was sent/u);
  const tampered = await distill(supervisor, "other weights", { ...route, revisionSHA256: digest("1") });
  assert.match("error" in tampered ? tampered.error : "", /not the declared revision/u);
  const run = await distill(supervisor, "runner on-policy", route, { ...TRAINING, iterations: 40 }, { ...ON_POLICY, rolloutsPerStep: 4, maxInFlight: 2 });
  assert.ok(!("error" in run), "error" in run ? run.error : "");
  if ("error" in run) return;
  assert.equal(run.job.state, "completed", run.job.detail);
  assert.ok(run.view?.attested);
  const report = run.view!.report;
  await receipt("row1554-endpoint-runner", report);
  assertEndpointReport(report, "runner");
  assert.ok(report.evaluation!.reloadedFusedExport.teacherKL! < report.evaluation!.originalStudent.teacherKL!);
  const relays = await runner.shell("pgrep -f '[o]rvlet_teacher_relay' >/dev/null && echo alive || echo gone");
  assert.equal(relays.stdout.trim(), "gone", "the relay ended with the run");
});
