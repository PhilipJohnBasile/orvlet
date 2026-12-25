// Run with: ORVLET_TEST_TRAINING_RUNNER_IMAGE=orvlet-training-runner:1 DOCKER_HOST=unix://$HOME/.colima/default/docker.sock \
//   [ORVLET_TEST_LOCAL_MLX_PYTHON=/path/to/python-with-mlx-lm] pnpm exec tsx --test tests/runner-training-jobs-container.row1562.test.ts
// Row 1562 (specs/runner-training-jobs-row-1562.md) against a genuinely separate runner: a Linux container
// with its own sshd, reached only over SSH on 127.0.0.1 with a pinned host key
// (tests/support/trainingRunnerContainer.ts). Main's RunnerTrainingServiceRow1562 reviews and uploads a
// real Library model (SmolLM-135M-Instruct, Apache-2.0) and a CC0 fixture dataset, the runner's own
// Python/MLX (CPU) runs Orvlet's train worker, and the outputs come back only after SHA-256 verification.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { presetHyperparameters, type RunnerTrainingJob, type TrainingHyperparameters } from "../packages/shared/src/train-and-export/index.ts";
import { RunnerTrainingServiceRow1562 } from "../packages/desktop/src/main/training/runnerTrainingServiceRow1562.ts";
import { startTrainingRunner, trainingRunnerImage, type TrainingRunner } from "./support/trainingRunnerContainer.ts";

const MODEL = join(homedir(), ".orvlet", "models", "mlx-community--SmolLM-135M-Instruct-fp16");
const REPO = join(import.meta.dirname, "..");
const WORKER = join(REPO, "packages", "desktop", "native", "train-worker");
const TRAIN = join(REPO, "tests", "fixtures", "distillation-v153", "train.jsonl");
const HELD_OUT = join(REPO, "tests", "fixtures", "distillation-v153", "held-out.jsonl");
const LOCAL_PYTHON = process.env.ORVLET_TEST_LOCAL_MLX_PYTHON?.trim() || undefined;
const RECEIPT = process.env.ORVLET_RUNNER_TRAINING_RECEIPT?.trim() || undefined;
const enabled = trainingRunnerImage !== undefined && existsSync(MODEL);
const JOBS = "/home/runner/orvlet-training/.orvlet/training-jobs";

let runner: TrainingRunner;
let scratch: string;
const receipt: Record<string, unknown> = {};

function hyperparameters(overrides: Partial<TrainingHyperparameters>): TrainingHyperparameters {
  return { ...presetHyperparameters("quick"), numLayers: 4, rank: 8, scale: 20, batchSize: 2, maxSequenceLength: 64, learningRate: 5e-4, validationBatches: 2, stepsPerEval: 1000, saveEvery: 1000, maskPrompt: true, ...overrides };
}

function service(root = join(scratch, "runner-v1")): RunnerTrainingServiceRow1562 {
  return new RunnerTrainingServiceRow1562({
    root,
    host: { env: runner.env },
    resolveModel: async (id) => ({ id, name: "SmolLM-135M-Instruct", path: MODEL }),
    workerDirectory: WORKER,
    adaptersRoot: join(scratch, "adapters"),
    pollIntervalMs: 2_000,
  });
}

async function waitFor<T>(read: () => Promise<T | false | undefined>, label: string, timeoutMs = 600_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise((done) => setTimeout(done, 1_000));
  }
}

async function settle(svc: RunnerTrainingServiceRow1562, jobId: string, timeoutMs?: number): Promise<RunnerTrainingJob> {
  return waitFor(async () => {
    const job = await svc.refresh(jobId);
    return ["succeeded", "failed", "cancelled", "timed-out", "cpu-limit", "lost"].includes(job.state) ? job : false;
  }, `job ${jobId} to end`, timeoutMs);
}

async function remoteJobFolders(): Promise<string[]> {
  const listed = await runner.shell(`ls ${JOBS} 2>/dev/null || true`);
  return listed.stdout.split(/\s+/u).filter((entry) => /^t-[0-9a-f]{12}$/u.test(entry)).sort();
}

async function submit(svc: RunnerTrainingServiceRow1562, hp: TrainingHyperparameters, extra: { maxMinutes?: number; maxCpuMinutes?: number; retention?: "keep-on-runner" | "delete-after-import" } = {}) {
  const review = await svc.review({ environment: "trainer", workload: { kind: "sft-lora", model: "mlx-community/SmolLM-135M-Instruct-fp16", datasetPath: TRAIN, hyperparameters: hp } });
  return svc.submit({
    reviewId: review.id,
    uploadSHA256: review.uploadSHA256,
    confirmIdentity: review.identity,
    approveUpload: true,
    budget: { maxMinutes: extra.maxMinutes ?? 20, ...(extra.maxCpuMinutes ? { maxCpuMinutes: extra.maxCpuMinutes } : {}) },
    retention: extra.retention ?? "keep-on-runner",
  });
}

before(async () => {
  if (!enabled) return;
  scratch = await mkdtemp(join(tmpdir(), "orvlet-row1562-runner-"));
  runner = await startTrainingRunner({ image: trainingRunnerImage! });
});
after(async () => {
  if (!enabled) return;
  if (RECEIPT) await writeFile(RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
  await runner.stop();
  await rm(scratch, { recursive: true, force: true });
});

test("review lists the exact upload; a wrong identity or digest sends nothing", { skip: !enabled, timeout: 300_000 }, async () => {
  const svc = service();
  const review = await svc.review({ environment: "trainer", workload: { kind: "sft-lora", model: "smol", datasetPath: TRAIN, hyperparameters: hyperparameters({ iterations: 5 }) } });
  assert.equal(review.identity, "ssh://runner/~/orvlet-training");
  const names = review.files.map((file) => file.name);
  for (const name of ["inputs/model/config.json", "inputs/model/model.safetensors", "inputs/data/train.jsonl", "inputs/train-job.json", "program/orvlet_train.py", "program/orvlet_runner_job.py"]) assert.ok(names.includes(name), name);
  assert.ok(review.totalBytes > 260_000_000, "the model weights are part of the reviewed upload");
  await assert.rejects(svc.submit({ reviewId: review.id, uploadSHA256: review.uploadSHA256, confirmIdentity: "ssh://elsewhere:22/x", approveUpload: true, budget: { maxMinutes: 5 }, retention: "keep-on-runner" }), /not the reviewed runner/u);
  await assert.rejects(svc.submit({ reviewId: review.id, uploadSHA256: "0".repeat(64), confirmIdentity: review.identity, approveUpload: true, budget: { maxMinutes: 5 }, retention: "keep-on-runner" }), /digest does not match/u);
  // The environment edited after the review (another folder): refused before any SSH command.
  await runner.writeEnvironments([{ ...runner.environment, directory: "~/elsewhere" }]);
  await assert.rejects(svc.submit({ reviewId: review.id, uploadSHA256: review.uploadSHA256, confirmIdentity: review.identity, approveUpload: true, budget: { maxMinutes: 5 }, retention: "keep-on-runner" }), /now names .*nothing was sent/u);
  await runner.writeEnvironments([runner.environment]);
  assert.deepEqual(await remoteJobFolders(), [], "nothing reached the runner");
  receipt.review = { files: review.files.length, totalBytes: review.totalBytes, uploadSHA256: review.uploadSHA256, identity: review.identity };
});

test("a real SFT LoRA job trains on the runner, is imported only after SHA-256 verification, admitted and improves held-out loss locally", { skip: !enabled, timeout: 1_500_000 }, async () => {
  const svc = service();
  const started = Date.now();
  const submitted = await submit(svc, hyperparameters({ iterations: 30, seed: 7 }), { maxMinutes: 30 });
  assert.ok(["running", "succeeded"].includes(submitted.state), `${submitted.state}: ${submitted.error ?? ""}`);
  const done = await settle(svc, submitted.id);
  assert.equal(done.state, "succeeded", `${done.error ?? ""} ${done.remote?.stderrTail ?? ""}`);
  assert.equal(done.progress?.iteration, 30);
  assert.ok(done.remote?.manifestSHA256, "the runner recorded an output manifest");
  const imported = await svc.importOutputs(done.id);
  assert.ok(imported.imported?.adapterSHA256);
  assert.ok((imported.imported?.files.length ?? 0) >= 2);
  const admitted = await svc.admit({ jobId: done.id, adapterId: "runner-smol-arith", name: "Runner arithmetic", approveAdmission: true });
  assert.equal(admitted.admittedAdapterId, "runner-smol-arith");
  const record = JSON.parse(await readFile(join(scratch, "adapters", "runner-smol-arith", ".orvlet-adapter.json"), "utf8")) as Record<string, unknown>;
  assert.equal(record.source, "runner");
  assert.equal(record.runnerIdentity, done.identity);
  assert.equal(record.adapterSHA256, imported.imported?.adapterSHA256);
  receipt.sft = {
    jobId: done.id, remoteId: done.remoteId, wallSeconds: done.remote?.wallSeconds, cpuSeconds: done.remote?.cpuSeconds, totalSeconds: (Date.now() - started) / 1000,
    progress: done.progress, manifestSHA256: done.remote?.manifestSHA256, adapterSHA256: imported.imported?.adapterSHA256, tensorCount: imported.imported?.tensorCount,
    files: imported.imported?.files,
  };
  if (LOCAL_PYTHON) {
    // The imported adapter is loaded on this Mac and measured against the base model on held-out data.
    const program = [
      "import json,sys",
      "import mlx.core as mx, mlx.nn as nn",
      "from mlx_lm.utils import load",
      "model_path, adapter, held = sys.argv[1], sys.argv[2], sys.argv[3]",
      "rows=[json.loads(l) for l in open(held) if l.strip()]",
      "def nll(model, tok):",
      "  total=0.0; count=0",
      "  for r in rows:",
      "    p=tok.apply_chat_template([{'role':'user','content':r['prompt']}], add_generation_prompt=True, tokenize=False)",
      "    a=tok.encode(p); b=tok.encode(p+r['completion'])[len(a):]+[tok.eos_token_id]",
      "    ids=mx.array([a+b]); logits=model(ids[:, :-1]).astype(mx.float32)",
      "    tgt=ids[:, 1:]; ce=nn.losses.cross_entropy(logits, tgt, reduction='none')[0, len(a)-1:]",
      "    total+=float(ce.sum()); count+=ce.shape[0]",
      "  return total/count",
      "base,tok=load(model_path); b=nll(base,tok); del base",
      "tuned,tok=load(model_path, adapter_path=adapter); t=nll(tuned,tok)",
      "print(json.dumps({'baseHeldOutNLL':b,'adapterHeldOutNLL':t}))",
    ].join("\n");
    const measured = spawnSync(LOCAL_PYTHON, ["-c", program, MODEL, join(scratch, "adapters", "runner-smol-arith"), HELD_OUT], { encoding: "utf8", timeout: 600_000, env: { ...process.env, HF_HUB_OFFLINE: "1" } });
    assert.equal(measured.status, 0, measured.stderr);
    const result = JSON.parse(measured.stdout.trim().split("\n").pop()!) as { baseHeldOutNLL: number; adapterHeldOutNLL: number };
    assert.ok(result.adapterHeldOutNLL < result.baseHeldOutNLL, JSON.stringify(result));
    receipt.localEvaluation = result;
  }
});

test("an output changed on the runner after the job ended is refused at import; nothing is kept", { skip: !enabled, timeout: 900_000 }, async () => {
  const svc = service();
  const job = await settle(svc, (await submit(svc, hyperparameters({ iterations: 2 }))).id);
  assert.equal(job.state, "succeeded", job.error);
  const adapter = `${JOBS}/${job.remoteId}/outputs/adapter/adapters.safetensors`;
  // One byte changed in place (same size): the digest differs.
  await runner.shell(`printf 'x' | dd of=${adapter} bs=1 seek=4096 conv=notrunc status=none`);
  await assert.rejects(svc.importOutputs(job.id), /does not match the runner's manifest/u);
  // A byte appended: more bytes than the manifest lists.
  await runner.shell(`printf 'x' >> ${adapter}`);
  await assert.rejects(svc.importOutputs(job.id), /does not match the runner's manifest \(it is larger than listed\)/u);
  const after = await svc.job(job.id);
  assert.equal(after.imported, undefined);
  assert.ok(after.events.some((event) => event.kind === "import-refused"));
  // A rewritten manifest (to cover the change) is refused too: its digest no longer matches the recorded one.
  await runner.shell(`printf ' ' >> ${JOBS}/${job.remoteId}/manifest.json`);
  await assert.rejects(svc.importOutputs(job.id), /manifest changed/u);
  receipt.tamper = { refused: true };
});

test("the wall-clock and CPU-time budgets stop a job on the runner", { skip: !enabled, timeout: 900_000 }, async () => {
  const svc = service();
  const timed = await settle(svc, (await submit(svc, hyperparameters({ iterations: 100_000 }), { maxMinutes: 1 })).id);
  assert.equal(timed.state, "timed-out", `${timed.error ?? ""}`);
  assert.ok((timed.remote?.wallSeconds ?? 0) >= 60 && (timed.remote?.wallSeconds ?? 0) < 60 + 75, String(timed.remote?.wallSeconds));
  const cpu = await settle(svc, (await submit(svc, hyperparameters({ iterations: 100_000 }), { maxMinutes: 20, maxCpuMinutes: 1 })).id);
  assert.equal(cpu.state, "cpu-limit", `${cpu.error ?? ""} ${cpu.remote?.stderrTail ?? ""}`);
  assert.ok((cpu.remote?.cpuSeconds ?? 0) >= 59, String(cpu.remote?.cpuSeconds));
  receipt.budget = { wallSeconds: timed.remote?.wallSeconds, timedOutProgress: timed.progress, cpuSeconds: cpu.remote?.cpuSeconds, cpuLimitWallSeconds: cpu.remote?.wallSeconds };
});

test("cancel stops a running job on the runner and records cancelled", { skip: !enabled, timeout: 600_000 }, async () => {
  const svc = service();
  const job = await submit(svc, hyperparameters({ iterations: 100_000 }), { maxMinutes: 30 });
  await waitFor(async () => ((await svc.refresh(job.id)).progress?.iteration ?? 0) >= 2, "training progress");
  const cancelling = await svc.cancel(job.id);
  assert.ok(["cancelling", "cancelled"].includes(cancelling.state));
  const ended = await settle(svc, job.id, 180_000);
  assert.equal(ended.state, "cancelled");
  const alive = await runner.shell(`pgrep -f '[o]rvlet_train.py' >/dev/null && echo alive || echo gone`);
  assert.equal(alive.stdout.trim(), "gone", "no training process is left on the runner");
  await assert.rejects(svc.cancel(job.id), /already ended/u);
  receipt.cancel = { progressAtEnd: ended.progress, wallSeconds: ended.remote?.wallSeconds };
});

test("after an Orvlet restart a running job is followed, never started twice; an interrupted send is not resent; a runner reboot is reported lost", { skip: !enabled, timeout: 1_200_000 }, async () => {
  const root = join(scratch, "restart-root");
  const first = service(root);
  const job = await submit(first, hyperparameters({ iterations: 4 }));
  first.dispose();
  const foldersBefore = await remoteJobFolders();
  // Orvlet stops; a new Main instance with the same data root starts.
  const second = service(root);
  second.start();
  try {
    const done = await settle(second, job.id);
    assert.equal(done.state, "succeeded", done.error);
    assert.deepEqual(await remoteJobFolders(), foldersBefore, "no second job folder");
    // A job recorded while sending (Orvlet stopped before the start): nothing is resent.
    const interrupted: RunnerTrainingJob = { ...done, id: "00000000-0000-4000-8000-000000000001", remoteId: "t-0000000000aa", state: "submitting", events: [], remote: undefined, progress: undefined };
    await second.writeJobForTest(interrupted);
    const third = service(root);
    third.start();
    const failed = await waitFor(async () => {
      const current = await third.job(interrupted.id);
      return current.state !== "submitting" ? current : false;
    }, "the interrupted job's outcome", 120_000);
    third.dispose();
    assert.equal(failed.state, "failed");
    assert.match(failed.error ?? "", /not started and is not sent again/u);
    assert.deepEqual(await remoteJobFolders(), foldersBefore, "the interrupted job was not created on the runner");
    // A reboot of the runner while a job runs: the supervisor is gone, so the job is lost (not restarted).
    const long = await submit(second, hyperparameters({ iterations: 100_000 }));
    await waitFor(async () => ((await second.refresh(long.id)).progress?.iteration ?? 0) >= 1, "training progress before the reboot");
    await runner.restart();
    const lost = await settle(second, long.id, 120_000);
    assert.equal(lost.state, "lost");
    receipt.restart = { followed: done.state, interrupted: failed.state, reboot: lost.state };
  } finally {
    second.dispose();
  }
});

test("delete-after-import removes the runner's copy once the outputs are verified", { skip: !enabled, timeout: 900_000 }, async () => {
  const svc = service();
  const job = await settle(svc, (await submit(svc, hyperparameters({ iterations: 2 }), { retention: "delete-after-import" })).id);
  assert.equal(job.state, "succeeded", job.error);
  assert.ok((await remoteJobFolders()).includes(job.remoteId));
  const imported = await svc.importOutputs(job.id);
  assert.ok(imported.remoteRemovedAt);
  assert.ok(!(await remoteJobFolders()).includes(job.remoteId), "the runner's copy is gone");
  assert.ok(existsSync(join(imported.imported!.directory, "adapter", "adapters.safetensors")), "the verified local copy is kept");
  receipt.retention = { removed: true };
});
