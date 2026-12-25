// Row 1690: Model Lab drafter training job (specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md,
// "Model Lab job"). Main's job with a scripted worker step: admission, worker job file, step lines,
// target-unchanged, provenance and config checks, and promotion into the models folder.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.js";
import {
  shortlistDrafterRequestSchema,
  shortlistDrafterStepLine,
  shortlistDrafterWorkerEventSchema,
  trainingJobKindSchema,
  trainingRequestSchema,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.js";
import { runShortlistDrafterJob, SHORTLIST_DRAFTER_PROVENANCE_FILE } from "../packages/desktop/src/main/training/trainingShortlistDrafterRow1690.js";
import type { ExportContext } from "../packages/desktop/src/main/training/trainingExports.js";

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const exists = (path: string) => stat(path).then(() => true, () => false);
const targetConfig = { model_type: "qwen3", hidden_size: 1024, num_hidden_layers: 28, vocab_size: 151936 };

type Mutation = "target" | "weights" | "dataset" | "dimensions" | "exit" | "foreign";

async function fixture(options: { mutate?: Mutation; modelType?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-drafter-row1690-"));
  const source = join(root, "models", "qwen3");
  const output = join(root, "models", "qwen3-drafter");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "config.json"), JSON.stringify({ ...targetConfig, model_type: options.modelType ?? "qwen3" }));
  await writeFile(join(source, "model.safetensors"), "target weights");
  const dataset = join(root, "prompts.jsonl");
  await writeFile(dataset, '{"prompt":"hello"}\n');
  const request = shortlistDrafterRequestSchema.parse({ op: "trainDrafter", model: "orvlet/qwen3", name: "qwen3 drafter", datasetPath: dataset, rank: 64, candidates: 96, denseSteps: 5 });
  const target: OrvletEngineModel = { id: "orvlet/qwen3", name: "qwen3", source: "orvlet", format: "mlx", path: source, sizeBytes: 0, kind: "chat", readiness: "" };
  const finished: Array<{ id: string; outcome: { error?: string; outputPath?: string; summary?: string } }> = [];
  const steps: string[] = [];
  const workerJobs: unknown[] = [];
  const context = {
    runner: {
      setStep(_id: string, step: string) {
        steps.push(step);
      },
      async runStep(_id: string, _step: string, _python: string, args: readonly string[], _env: unknown, onLine?: (line: string) => void) {
        assert.equal(args.at(-2), "drafter-train");
        const job = JSON.parse(await readFile(String(args.at(-1)), "utf8"));
        workerJobs.push(job);
        const lines = [
          { event: "started", records: 1 },
          { event: "progress", stage: "data", generated: 1, total: 1 },
          { event: "dataset", train: 1, heldOut: 1, trainTokens: 10, heldOutTokens: 10 },
          { event: "progress", stage: "dense", step: 5, steps: 5, loss: 4.5, peakMemoryGB: 1 },
          { event: "validation", stage: "shortlist", initialization: "trained", recallHits: 9, positions: 10 },
        ].map((line) => JSON.stringify(line));
        for (const line of lines) onLine?.(line);
        if (options.mutate === "exit") return { code: 3, signal: null, lines: [JSON.stringify({ event: "error", message: "shortlist drafters draft for a local Qwen3 MLX text target" })] };
        const staged = job.outputDirectory as string;
        await mkdir(join(staged, "dense"), { recursive: true });
        const weights = "drafter weights";
        await writeFile(join(staged, "model.safetensors"), weights);
        await writeFile(join(staged, "dense", "model.safetensors"), "dense weights");
        await writeFile(
          join(staged, "config.json"),
          JSON.stringify({
            model_type: options.mutate === "foreign" ? "llama" : "orvlet_shortlist_drafter",
            orvlet_drafter_format: 1,
            target: { ...targetConfig, vocab_size: options.mutate === "dimensions" ? 1000 : targetConfig.vocab_size },
            feature_layers: [2, 14, 25],
            shortlist: { rank: 64, candidates: 96 },
          }),
        );
        await writeFile(
          join(staged, SHORTLIST_DRAFTER_PROVENANCE_FILE),
          JSON.stringify({
            format: "orvlet.shortlist-drafter-provenance",
            version: 1,
            target: { path: source, files: {}, unchangedAfterTraining: true },
            dataset: { path: dataset, sha256: options.mutate === "dataset" ? sha("other") : sha(await readFile(dataset)), records: 1, trainSequences: 1, heldOutSequences: 1, trainTokens: 10, selfDistill: true },
            hyperparameters: { featureLayers: [2, 14, 25], window: 2048, rank: 64, candidates: 96, seed: 1690 },
            losses: { dense: [[1, 9], [5, 4.5]], shortlist: [[1, 8], [5, 6]] },
            evaluation: { candidateRecall: { svdInitialization: { hits: 7, positions: 10 }, trained: { hits: 9, positions: 10 } } },
            weights: { shortlist: options.mutate === "weights" ? sha("x") : sha(weights), dense: sha("dense weights") },
          }),
        );
        if (options.mutate === "target") await writeFile(join(source, "model.safetensors"), "changed");
        return { code: 0, signal: null, lines };
      },
    },
    workerScript: "/worker/orvlet_train.py",
    converterScript: undefined,
    engineExecutable: null,
    now: () => 1_700_000_000_000,
    jobDirectory: (id: string) => join(root, "jobs", id),
    finish: (id: string, outcome: { error?: string; outputPath?: string; summary?: string }) => finished.push({ id, outcome }),
  } as unknown as ExportContext;
  const job: TrainingJob = { id: "drafter-1", kind: "drafter", name: "qwen3 drafter", state: "running", createdAt: 0, updatedAt: 0, attempt: 1 };
  await mkdir(join(root, "jobs", job.id), { recursive: true });
  return { root, context, job, target, request, output, finished, steps, workerJobs, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("the drafter request, job kind and worker events are runtime-validated", () => {
  assert.equal(trainingJobKindSchema.safeParse("drafter").success, true);
  const ok = { op: "trainDrafter", model: "m", name: "drafter", datasetPath: "/data/p.jsonl" };
  assert.equal(trainingRequestSchema.safeParse(ok).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...ok, candidates: 1025 }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...ok, featureLayers: [2, 2, 5] }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...ok, featureLayers: [2, 5] }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...ok, datasetPath: "relative.jsonl" }).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...ok, unknown: 1 }).success, false);
  const progress = shortlistDrafterWorkerEventSchema.parse({ event: "progress", stage: "shortlist", step: 10, steps: 80, loss: 7.25, peakMemoryGB: 3 });
  assert.equal(shortlistDrafterStepLine(progress), "Shortlist head: step 10 of 80, loss 7.2500");
  assert.equal(shortlistDrafterWorkerEventSchema.safeParse({ event: "progress", stage: "other" }).success, false);
});

test("a finished drafter is checked and moved into the models folder with its summary", async () => {
  const f = await fixture();
  try {
    await runShortlistDrafterJob(f.context, f.job, "/usr/bin/python3", { target: f.target, outputDirectory: f.output, request: f.request });
    assert.deepEqual(f.finished.at(-1)?.outcome.error, undefined);
    assert.equal(f.finished.at(-1)?.outcome.outputPath, f.output);
    assert.match(f.finished.at(-1)!.outcome.summary!, /9\/10 \(90\.0%\) after training, 7\/10 \(70\.0%\) at the SVD initialization/u);
    assert.equal(await exists(join(f.output, "model.safetensors")), true);
    assert.equal(await exists(join(f.output, "dense", "model.safetensors")), true);
    const sidecar = JSON.parse(await readFile(join(f.output, ".orvlet-model.json"), "utf8"));
    assert.equal(sidecar.derivedFrom.baseModel, "orvlet/qwen3");
    const workerJob = f.workerJobs[0] as Record<string, unknown>;
    assert.equal(workerJob.modelPath, f.target.path);
    assert.equal(workerJob.dataPath, f.request.datasetPath);
    assert.equal(workerJob.rank, 64);
    assert.equal(workerJob.candidates, 96);
    assert.equal(workerJob.op, undefined);
    assert.ok(f.steps.includes("Dense drafter: step 5 of 5, loss 4.5000"));
    assert.ok(f.steps.includes("Held-out candidate recall (trained): 9 of 10"));
  } finally {
    await f.cleanup();
  }
});

for (const [mutate, pattern] of [
  ["target", /target model changed/u],
  ["weights", /weights do not match/u],
  ["dataset", /different dataset/u],
  ["dimensions", /different target/u],
  ["foreign", /valid drafter/u],
  ["exit", /Drafter training: shortlist drafters draft/u],
] as const) {
  test(`nothing is added when ${mutate} check fails`, async () => {
    const f = await fixture({ mutate });
    try {
      await runShortlistDrafterJob(f.context, f.job, "/usr/bin/python3", { target: f.target, outputDirectory: f.output, request: f.request });
      assert.match(f.finished.at(-1)?.outcome.error ?? "", pattern);
      assert.equal(await exists(f.output), false);
    } finally {
      await f.cleanup();
    }
  });
}

test("a non-Qwen3 target is refused before the worker starts", async () => {
  const f = await fixture({ modelType: "llama" });
  try {
    await runShortlistDrafterJob(f.context, f.job, "/usr/bin/python3", { target: f.target, outputDirectory: f.output, request: f.request });
    assert.match(f.finished.at(-1)?.outcome.error ?? "", /Qwen3/u);
    assert.equal(f.workerJobs.length, 0);
  } finally {
    await f.cleanup();
  }
});
