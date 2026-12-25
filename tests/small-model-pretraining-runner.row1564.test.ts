// Row 1564 runner route (specs/small-model-pretraining-row1564.md, "Runner route").
// Run with: ORVLET_TEST_TRAINING_RUNNER_IMAGE=orvlet-training-runner:1 DOCKER_HOST=unix://$HOME/.colima/default/docker.sock \
//   [ORVLET_TEST_ABC_CORPUS=<licensed .abc corpus>] [ORVLET_PRETRAIN_RECEIPT=<file.json>] \
//   pnpm exec tsx --test tests/small-model-pretraining-runner.row1564.test.ts
// The experiment runs on a separate Linux machine (a container with its own sshd, reached over SSH on
// 127.0.0.1 with a pinned host key, tests/support/trainingRunnerContainer.ts): Main admits the route
// (identity, exact upload scope, wall-clock limit), the runner's Python/MLX (CPU) runs Orvlet's own
// pretraining worker, the outputs come back only after SHA-256 verification against the runner's
// manifest, and Main validates and attests the experiment exactly like a local one.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { TrainingJob } from "../packages/shared/src/train-and-export/index.ts";
import { createTrainingSupervisor } from "../packages/desktop/src/main/training/trainingSupervisor.ts";
import { startTrainingRunner, trainingRunnerImage, type TrainingRunner } from "./support/trainingRunnerContainer.ts";

const repository = new URL("../", import.meta.url).pathname;
const workerScript = join(repository, "packages/desktop/native/train-worker/orvlet_train.py");
const PYTHON = process.env.ORVLET_PRETRAIN_TEST_PYTHON ?? "/opt/anaconda3/bin/python3";
const LICENSED = process.env.ORVLET_TEST_ABC_CORPUS?.trim() || undefined;
const CORPUS = LICENSED ?? join(repository, "tests/fixtures/pretraining-row1564/procedural-abc-cc0.abc");
const LICENSE = LICENSED
  ? { spdxId: "MIT", attribution: "IrishMAN (Wu et al., 2023), sander-wood/irishman validation split", source: "https://huggingface.co/datasets/sander-wood/irishman revision 30902e69ca45266207f8466e0d04e4bc742c5604" }
  : { spdxId: "CC0-1.0", attribution: "Orvlet procedural fixture", source: "tests/fixtures/pretraining-row1564" };
const RECEIPT = process.env.ORVLET_PRETRAIN_RECEIPT?.trim() || undefined;
const enabled = trainingRunnerImage !== undefined && existsSync(PYTHON);
const JOBS = "/home/runner/orvlet-training/.orvlet/training-jobs";
const IDENTITY = "ssh://runner/~/orvlet-training";

let runner: TrainingRunner;
let root: string;
let supervisor: ReturnType<typeof createTrainingSupervisor>;
const receipt: Record<string, unknown> = { corpus: { path: CORPUS, license: LICENSE } };

const experiment = (overrides: Record<string, unknown> = {}) => ({
  name: "runner abc",
  license: LICENSE,
  corpus: { mode: "auto", path: CORPUS },
  model: { contextLength: 128, dModel: 64, layers: 2, heads: 4, feedForward: 256 },
  training: { steps: 600, batchSize: 16, evalEvery: 100, checkpointEvery: 300, device: "cpu", warmupSteps: 30 },
  domain: { kind: "abc", samples: 16, maxNewTokens: 320 },
  tokenizer: { vocabSize: 384 },
  ...overrides,
});

async function waitForJob(id: string, timeoutMs = 1_500_000): Promise<TrainingJob> {
  const started = Date.now();
  for (;;) {
    const job = (await supervisor.handle({ op: "state" })).state?.jobs.find((item) => item.id === id);
    if (job && ["completed", "failed", "stopped"].includes(job.state)) return job;
    if (Date.now() - started > timeoutMs) throw new Error(`job ${id} stayed ${job?.state} (${job?.step ?? ""})`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

async function remoteJobFolders(): Promise<string[]> {
  const listed = await runner.shell(`ls ${JOBS} 2>/dev/null || true`);
  return listed.stdout.split(/\s+/u).filter((entry) => /^t-[0-9a-f]{12}$/u.test(entry)).sort();
}

before(async () => {
  if (!enabled) return;
  root = await mkdtemp(join(tmpdir(), "orvlet-row1564-runner-"));
  runner = await startTrainingRunner({ image: trainingRunnerImage! });
  const dataRoot = join(root, "data");
  await mkdir(dataRoot, { recursive: true });
  supervisor = createTrainingSupervisor({
    dataRoot,
    workerScript,
    converterScript: undefined,
    engineExecutable: null,
    env: { ...runner.env, TMPDIR: process.env.TMPDIR ?? "/tmp" },
    logger: { info: () => {}, warn: () => {} },
    models: async () => [],
    modelsDirectory: async () => join(dataRoot, "models"),
    networkEnv: async () => ({}),
    totalMemoryBytes: 64 * 1024 ** 3,
    pythonCandidates: [],
    sampleAvailableMemory: async () => 50,
  });
  const used = await supervisor.handle({ op: "usePython", path: PYTHON });
  assert.equal(used.ok, true, used.error);
});
after(async () => {
  if (!enabled) return;
  if (RECEIPT) await writeFile(RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
  await supervisor.dispose();
  await runner.stop();
  await rm(root, { recursive: true, force: true });
});

test("the runner is offered, its upload is planned without sending anything, and a wrong scope or identity is refused", { skip: !enabled, timeout: 120_000 }, async () => {
  const state = (await supervisor.handle({ op: "state" })).state!;
  assert.ok(state.externalPretrainingProviders?.some((provider) => provider.id === "runner:trainer"), "the runner environment is a place to run");
  const plan = await supervisor.handle({ op: "planPretrainingUpload", providerId: "runner:trainer", experiment: experiment() as never });
  assert.equal(plan.ok, true, plan.error);
  assert.equal(plan.uploadPlan?.identity, IDENTITY);
  assert.equal(plan.uploadPlan?.files.length, 1);
  assert.equal(plan.uploadPlan?.quoteCents, 0);
  const approved = plan.uploadPlan!.files.map((file) => file.sha256);
  const route = (overrides: Record<string, unknown> = {}) => ({ kind: "runner", environment: "trainer", expectedIdentity: IDENTITY, uploadScope: { approvedFileSha256: approved }, budget: { maxMinutes: 30, acknowledged: true }, retention: "keep-on-runner", ...overrides });
  const wrongScope = await supervisor.handle({ op: "startPretraining", experiment: experiment({ route: route({ uploadScope: { approvedFileSha256: ["e".repeat(64)] } }) }) as never });
  assert.match(wrongScope.error ?? "", /does not match the files/u);
  const moved = await supervisor.handle({ op: "startPretraining", experiment: experiment({ route: route({ expectedIdentity: "ssh://runner/~/elsewhere" }) }) as never });
  assert.match(moved.error ?? "", /now names .*nothing was sent/u);
  const noBudget = await supervisor.handle({ op: "startPretraining", experiment: experiment({ route: route({ budget: { maxMinutes: 30 } }) }) as never });
  assert.equal(noBudget.ok, false, "the limit must be acknowledged");
  assert.deepEqual(await remoteJobFolders(), [], "nothing reached the runner");
  receipt.plan = plan.uploadPlan;
});

test("a real pretraining experiment runs on the runner, comes back verified and is attested by Main", { skip: !enabled, timeout: 1_800_000 }, async () => {
  const plan = await supervisor.handle({ op: "planPretrainingUpload", providerId: "runner:trainer", experiment: experiment() as never });
  const started = Date.now();
  const result = await supervisor.handle({
    op: "startPretraining",
    experiment: experiment({ route: { kind: "runner", environment: "trainer", expectedIdentity: IDENTITY, uploadScope: { approvedFileSha256: plan.uploadPlan!.files.map((file) => file.sha256) }, budget: { maxMinutes: 25, maxCpuMinutes: 60, acknowledged: true }, retention: "delete-after-import" } }) as never,
  });
  assert.equal(result.ok, true, result.error);
  const job = await waitForJob(result.jobId!);
  assert.equal(job.state, "completed", job.detail);
  const view = (await supervisor.handle({ op: "state" })).state!.pretraining!.find((item) => item.id === job.id)!;
  assert.ok(view, "the experiment is listed");
  assert.equal(view.attested, true, view.attestationProblem);
  assert.equal(view.report.status, "completed");
  assert.equal(view.route?.kind, "runner");
  assert.equal(view.route?.runner?.identity, IDENTITY);
  assert.equal(view.route?.runner?.state, "succeeded");
  assert.equal(view.route?.runner?.remoteRemoved, true, "delete-after-import removed the runner's copy");
  assert.deepEqual(await remoteJobFolders(), [], "the runner's copy is gone");
  const report = view.report as unknown as Record<string, any>;
  receipt.run = {
    seconds: (Date.now() - started) / 1000,
    route: view.route,
    heldOut: report.heldOut ?? report.evaluation ?? null,
    baselines: report.baselines ?? null,
    domain: report.domain ?? null,
    reload: report.reload ?? null,
    splits: report.splits ?? null,
    parameters: report.model?.parameters ?? report.architecture?.parameters ?? null,
    device: report.training?.device ?? null,
  };
  // The re-verification on this Mac re-checks every digest, leakage and the reloaded loss from disk.
  const verified = await supervisor.handle({ op: "verifyPretraining", experimentId: view.id });
  assert.equal(verified.ok, true, verified.error);
  if (verified.jobId) await waitForJob(verified.jobId, 600_000);
  const after = (await supervisor.handle({ op: "state" })).state!.pretraining!.find((item) => item.id === view.id)!;
  assert.equal(after.verification?.ok, true, JSON.stringify(after.verification));
  receipt.verification = after.verification;
});

function summary(view: { report: unknown; route?: unknown }) {
  const report = view.report as Record<string, any>;
  return { heldOut: report.heldOut ?? null, domain: report.domain ?? null, reload: report.reload ?? null, splits: report.splits ?? null, device: report.training?.device ?? null, route: view.route ?? null };
}

test("the same licensed corpus trains locally on this Mac (GPU) for comparison", { skip: !enabled || !LICENSED, timeout: 900_000 }, async () => {
  const result = await supervisor.handle({ op: "startPretraining", experiment: experiment({ name: "local abc", training: { steps: 600, batchSize: 16, evalEvery: 100, checkpointEvery: 300, device: "gpu", warmupSteps: 30 } }) as never });
  assert.equal(result.ok, true, result.error);
  const job = await waitForJob(result.jobId!);
  assert.equal(job.state, "completed", job.detail);
  const view = (await supervisor.handle({ op: "state" })).state!.pretraining!.find((item) => item.id === job.id)!;
  assert.equal(view.attested, true);
  assert.equal(view.route, undefined, "a local run has no route record");
  receipt.local = summary(view);
});

test("stopping a runner experiment cancels the runner's job and keeps nothing", { skip: !enabled, timeout: 600_000 }, async () => {
  const plan = await supervisor.handle({ op: "planPretrainingUpload", providerId: "runner:trainer", experiment: experiment() as never });
  const result = await supervisor.handle({
    op: "startPretraining",
    experiment: experiment({ name: "stopped", training: { steps: 20_000, batchSize: 16, evalEvery: 1000, checkpointEvery: 5000, device: "cpu", warmupSteps: 30 }, route: { kind: "runner", environment: "trainer", expectedIdentity: IDENTITY, uploadScope: { approvedFileSha256: plan.uploadPlan!.files.map((file) => file.sha256) }, budget: { maxMinutes: 30, acknowledged: true }, retention: "keep-on-runner" } }) as never,
  });
  assert.equal(result.ok, true, result.error);
  // Wait until the runner's training process exists, then stop the Train job.
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const alive = await runner.shell("pgrep -f '[o]rvlet_train.py pretrain' >/dev/null && echo alive || echo no");
    if (alive.stdout.trim() === "alive") break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  await supervisor.handle({ op: "stop", jobId: result.jobId! });
  const job = await waitForJob(result.jobId!, 300_000);
  assert.notEqual(job.state, "completed");
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const alive = await runner.shell("pgrep -f '[o]rvlet_train.py pretrain' >/dev/null && echo alive || echo gone");
    if (alive.stdout.trim() === "gone") break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const gone = await runner.shell("pgrep -f '[o]rvlet_train.py pretrain' >/dev/null && echo alive || echo gone");
  assert.equal(gone.stdout.trim(), "gone", "no training process is left on the runner");
  const states = await runner.shell(`cat ${JOBS}/*/status.json 2>/dev/null | grep -o '"state":"[a-z-]*"' | sort | uniq -c`);
  assert.match(states.stdout, /"state":"cancelled"/u, "the runner recorded the cancel");
  const listed = (await supervisor.handle({ op: "state" })).state!.pretraining!.find((item) => item.id === job.id);
  assert.equal(listed, undefined, "a stopped run keeps no experiment");
  receipt.stop = { state: job.state, detail: job.detail, runnerStates: states.stdout.trim() };
});
