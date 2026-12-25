// Row 1559 runner route (specs/diffusion-adapter-training-row-1559.md, "Runner route").
// Run with (a Docker daemon whose VM can hold FLUX.2 Klein 4B in memory, about 16 GB):
//   ORVLET_TEST_TRAINING_RUNNER_TORCH_IMAGE=orvlet-training-runner-torch:1 DOCKER_HOST=<socket> \
//   ORVLET_TEST_KLEIN=<FLUX.2-klein-4B folder> ORVLET_TEST_KLEIN_DATASET=<caption dataset folder> \
//   ORVLET_TEST_ENGINE=<orvlet-engine> [ORVLET_RUNNER_DIFFUSION_RECEIPT=<file.json>] \
//   pnpm exec tsx --test tests/runner-diffusion-training-container.row1559.test.ts
// The runner is a separate Linux machine (a container with its own sshd, reached over SSH on 127.0.0.1
// with a pinned host key) that already has its own read-only copy of the base. Main checks the runner's
// base fingerprint, uploads only the reviewed dataset and trainer, the runner's PyTorch trains the
// FLUX.2 Klein caption LoRA on its CPU, the outputs come back only after SHA-256 verification, and the
// adapter is accepted only after the engine's shipping loader re-evaluates it on this Mac.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { RunnerTrainingJob } from "../packages/shared/src/train-and-export/index.ts";
import { RunnerTrainingServiceRow1562 } from "../packages/desktop/src/main/training/runnerTrainingServiceRow1562.ts";
import { startTrainingRunner, type TrainingRunner } from "./support/trainingRunnerContainer.ts";

const IMAGE = process.env.ORVLET_TEST_TRAINING_RUNNER_TORCH_IMAGE?.trim() || undefined;
const KLEIN = process.env.ORVLET_TEST_KLEIN?.trim() || undefined;
const DATASET = process.env.ORVLET_TEST_KLEIN_DATASET?.trim() || undefined;
const ENGINE = process.env.ORVLET_TEST_ENGINE?.trim() || undefined;
const RECEIPT = process.env.ORVLET_RUNNER_DIFFUSION_RECEIPT?.trim() || undefined;
const STEPS = Number(process.env.ORVLET_TEST_KLEIN_STEPS ?? "40");
/** Keeps the job records between the training run (CPU, container) and the evaluation run (engine, GPU lane). */
const KEEP_ROOT = process.env.ORVLET_RUNNER_DIFFUSION_ROOT?.trim() || undefined;
const enabled = Boolean(IMAGE && KLEIN && DATASET && existsSync(KLEIN) && existsSync(DATASET));
const evaluating = Boolean(ENGINE && existsSync(ENGINE) && KLEIN && DATASET && KEEP_ROOT);
const WORKER = join(import.meta.dirname, "..", "packages", "desktop", "native", "train-worker");
const RUNNER_KLEIN = "/models/flux2-klein-4b";

let runner: TrainingRunner;
let scratch: string;
const receipt: Record<string, unknown> = {};

function service() {
  return new RunnerTrainingServiceRow1562({
    root: KEEP_ROOT ?? join(scratch, "runner-v1"),
    host: { env: runner?.env ?? process.env },
    resolveModel: async () => {
      throw new Error("no Library models in this test");
    },
    workerDirectory: WORKER,
    engineExecutable: ENGINE ?? null,
    pollIntervalMs: 5_000,
  });
}

const workload = (overrides: Record<string, unknown> = {}) => ({
  kind: "diffusion-lora" as const,
  modelPath: KLEIN!,
  runnerModelPath: RUNNER_KLEIN,
  datasetPath: DATASET!,
  rank: 8,
  alpha: 8,
  steps: STEPS,
  learningRate: 0.0001,
  resolution: 256,
  seed: 0,
  device: "cpu" as const,
  dtype: "bfloat16" as const,
  gradientCheckpointing: false,
  ...overrides,
});

const training = process.env.ORVLET_RUNNER_DIFFUSION_PHASE !== "evaluate";
before(async () => {
  if (!enabled || !training) return;
  scratch = await mkdtemp(join(tmpdir(), "orvlet-row1559-runner-"));
  runner = await startTrainingRunner({ image: IMAGE!, readOnlyMounts: [{ host: KLEIN!, container: RUNNER_KLEIN }] });
});
after(async () => {
  if (RECEIPT && Object.keys(receipt).length) await writeFile(RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
  if (!enabled || !training) return;
  await runner.stop();
  await rm(scratch, { recursive: true, force: true });
});

test("a runner whose base is not the same FLUX.2 Klein is refused before anything is sent", { skip: !enabled || !training, timeout: 120_000 }, async () => {
  await runner.shell("mkdir -p /home/runner/other/transformer && printf '{\"_class_name\":\"Other\"}' > /home/runner/other/transformer/config.json && head -c 1024 /dev/zero > /home/runner/other/transformer/diffusion_pytorch_model.safetensors");
  const svc = service();
  await assert.rejects(svc.review({ environment: "trainer", workload: workload({ runnerModelPath: "/home/runner/other" }) }), /is not the same FLUX\.2 Klein/u);
  const listed = await runner.shell("ls /home/runner/orvlet-training/.orvlet/training-jobs 2>/dev/null | wc -l");
  assert.equal(listed.stdout.trim(), "0", "nothing reached the runner");
});

test("a FLUX.2 Klein caption LoRA trains on the runner's CPU and comes back verified", { skip: !enabled || !training, timeout: 14_400_000 }, async () => {
  const svc = service();
  const review = await svc.review({ environment: "trainer", workload: workload() });
  assert.ok(review.files.some((file) => file.name === "program/orvlet_diffusion_lora_torch.py"));
  assert.ok(review.files.every((file) => !file.name.includes("transformer/")), "the base is not uploaded");
  receipt.review = { files: review.files.length, totalBytes: review.totalBytes, uploadSHA256: review.uploadSHA256, train: review.trainExamples, validation: review.validExamples };
  const started = Date.now();
  const submitted = await svc.submit({ reviewId: review.id, uploadSHA256: review.uploadSHA256, confirmIdentity: review.identity, approveUpload: true, budget: { maxMinutes: 230 }, retention: "delete-after-import" });
  let job: RunnerTrainingJob = submitted;
  for (;;) {
    job = await svc.refresh(job.id);
    if (["succeeded", "failed", "cancelled", "timed-out", "cpu-limit", "lost"].includes(job.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
  assert.equal(job.state, "succeeded", `${job.error ?? ""} ${job.remote?.stderrTail ?? ""}`);
  const imported = await svc.importOutputs(job.id);
  assert.ok(imported.imported?.adapterSHA256);
  assert.ok(imported.remoteRemovedAt, "delete-after-import removed the runner's copy");
  receipt.run = {
    jobId: imported.id,
    seconds: (Date.now() - started) / 1000,
    remote: imported.remote,
    progress: imported.progress,
    imported: imported.imported,
    events: imported.events.map((event) => `${event.kind}: ${event.message}`),
  };
});

test("the engine's shipping loader re-evaluates the imported adapter on this Mac and accepts it", { skip: !evaluating, timeout: 3_600_000 }, async () => {
  const svc = service();
  const jobs = (await svc.view()).jobs.filter((item) => item.workload.kind === "diffusion-lora" && item.imported);
  assert.ok(jobs.length > 0, "a training run left an imported image adapter in the kept root");
  const evaluated = await svc.evaluate(jobs[0]!.id);
  receipt.evaluation = { jobId: evaluated.id, evaluation: evaluated.evaluation, verdict: evaluated.events.at(-1)?.message };
  assert.ok(evaluated.evaluation, "the engine evaluated the imported adapter");
  assert.equal(evaluated.evaluation!.zeroScaleIdentity, true);
  assert.equal(evaluated.evaluation!.improved, true, JSON.stringify(evaluated.evaluation));
});
