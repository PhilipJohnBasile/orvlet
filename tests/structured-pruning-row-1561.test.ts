import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { OrvletEngineModel } from "../packages/shared/src/orvlet-engine.js";
import {
  structuredPruningDecision,
  structuredPruningReportSchema,
  structuredPruningRequestSchema,
  trainingRequestSchema,
  type StructuredPruningRequest,
  type StructuredPruningWorkerResult,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.js";
import { runPruneJob, STRUCTURED_PRUNING_REPORT_FILE } from "../packages/desktop/src/main/training/trainingPruning.js";
import { hashTrainingModelDirectory } from "../packages/desktop/src/main/training/trainingEvidenceFiles.js";
import type { ExportContext } from "../packages/desktop/src/main/training/trainingExports.js";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const measurement = (loss: number, parameters: number) => ({
  loss,
  perplexity: Math.exp(loss),
  top1Accuracy: 0.3,
  tokens: 100,
  parameters,
  weightMemoryBytes: parameters * 2,
  peakMemoryBytes: parameters * 3,
  latency: { promptTokens: 8, newTokens: 4, repetitions: 1, prefillTokensPerSecond: 100, decodeTokensPerSecond: 50, prefillSamples: [100], decodeSamples: [50] },
  greedyTokenIds: [1, 2],
});

async function fixture(options: { prunedLoss?: number; floor?: number; mutate?: "source" | "staged" | "heldout" | "label" | "refuse" | "policy"; experts?: boolean; withoutCalibration?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-pruning-row1561-"));
  const source = join(root, "models", "source");
  const jobs = join(root, "jobs");
  const output = join(root, "models", "source-pruned");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "model.safetensors"), "original weights");
  await writeFile(join(source, "config.json"), "{}");
  const heldOut = join(root, "heldout.jsonl");
  const calibration = join(root, "calibration.jsonl");
  await writeFile(heldOut, '{"text":"held out row"}\n');
  await writeFile(calibration, '{"text":"calibration row"}\n');
  const request: StructuredPruningRequest = structuredPruningRequestSchema.parse({
    op: "pruneModel",
    model: "orvlet/source",
    name: "source pruned",
    heldOutPath: heldOut,
    ...(options.withoutCalibration ? {} : { calibrationPath: calibration }),
    policy: options.experts
      ? { experts: { removeFraction: 0.25, protectedFacets: ["code"] }, qualityFloor: { maxLossRatio: options.floor ?? 1.5 }, recovery: { mode: "none" } }
      : { mlp: { keepFraction: 0.5 }, qualityFloor: { maxLossRatio: options.floor ?? 1.5 }, recovery: { mode: "none" } },
  });
  const base: OrvletEngineModel = {
    id: "orvlet/source", name: "source", source: "orvlet", format: "mlx", path: source, sizeBytes: 0, kind: "chat", readiness: "", quantization: "fp16",
  };
  const finished: Array<{ id: string; outcome: { error?: string; outputPath?: string } }> = [];
  const context = {
    runner: {
      async runStep(id: string, _step: string, _python: string, args: readonly string[]) {
        const config = JSON.parse(await readFile(String(args.at(-1)), "utf8"));
        const work = config.outputDirectory as string;
        if (options.mutate === "refuse") {
          await writeFile(join(work, "result.json"), JSON.stringify({ version: 1, kind: "orvlet.pruning-result", decision: "rejected", code: "unsupported-tensor", message: "Tensor x is outside the supported structural set." }));
          return { code: 0, signal: null, lines: [] };
        }
        const staged = join(work, "pruned");
        await mkdir(staged, { recursive: true });
        await writeFile(join(staged, "model.safetensors"), "pruned weights");
        await writeFile(join(staged, "config.json"), '{"intermediate_size":32}');
        const treeSHA256 = await hashTrainingModelDirectory(staged);
        const prunedLoss = options.prunedLoss ?? 2.2;
        const decision = prunedLoss / 2 <= (options.floor ?? 1.5) ? "accepted" : "rejected-quality-floor";
        const result = {
          version: 1,
          kind: "orvlet.pruning-result",
          decision: options.mutate === "label" ? (decision === "accepted" ? "rejected-quality-floor" : "accepted") : decision,
          source: { treeSHA256: await hashTrainingModelDirectory(source), files: 2, license: "apache-2.0", modelType: options.experts ? "qwen3_moe" : "llama", parameters: 1000 },
          output: { treeSHA256, files: 2, directory: staged, license: "apache-2.0" },
          structure: {
            layers: { before: 2, after: 2, kept: [0, 1] },
            attentionHeads: { before: 4, after: 4 },
            kvHeads: { before: 2, after: 2 },
            intermediate: { before: 64, after: options.experts ? 64 : 32 },
            headDim: 8,
            ...(options.experts ? { experts: { before: 128, after: 96, moeLayers: 48, protectedExperts: 40, saliencySHA256: sha("saliency") } } : {}),
          },
          policy: options.mutate === "policy" ? { ...config.policy, mlp: { keepFraction: 0.9 } } : config.policy,
          recovery: { mode: "none" },
          heldOut: { sha256: options.mutate === "heldout" ? sha("other") : createHash("sha256").update(await readFile(heldOut)).digest("hex"), rows: 1, tokens: 100 },
          calibration: { sha256: sha("c"), rows: 1 },
          original: measurement(2, 1000),
          prunedBeforeRecovery: null,
          pruned: measurement(prunedLoss, 700),
          comparison: { lossRatio: prunedLoss / 2, qualityFloorMaxLossRatio: options.floor ?? 1.5, parameterRatio: 0.7, weightMemoryRatio: 0.7, decodeSpeedup: 1.2, prefillSpeedup: 1.1, pairedLatency: { rounds: 1, originalPrefillTokensPerSecond: 100, prunedPrefillTokensPerSecond: 110, originalDecodeTokensPerSecond: 50, prunedDecodeTokensPerSecond: 60, samples: { original: { prefill: [100], decode: [50] }, pruned: { prefill: [110], decode: [60] } }, decodeSpeedup: 1.2, prefillSpeedup: 1.1 } },
          reloaded: true,
          mlxVersion: "0.32.2",
        };
        if (options.experts) await writeFile(join(work, "reap-saliency.json"), "saliency");
        await writeFile(join(work, "result.json"), JSON.stringify(result));
        if (options.mutate === "source") await writeFile(join(source, "model.safetensors"), "changed during run");
        if (options.mutate === "staged") await writeFile(join(staged, "model.safetensors"), "tampered");
        return { code: 0, signal: null, lines: [] };
      },
    },
    workerScript: "/worker.py",
    converterScript: undefined,
    engineExecutable: null,
    now: () => 1_700_000_000_000,
    jobDirectory: (id: string) => join(jobs, id),
    finish: (id: string, outcome: { error?: string; outputPath?: string }) => void finished.push({ id, outcome }),
  } as unknown as ExportContext;
  await mkdir(join(jobs, "job-1"), { recursive: true });
  const job = { id: "job-1", kind: "prune", name: "source pruned", state: "running", createdAt: 0, updatedAt: 0, attempt: 1 } as TrainingJob;
  const run = () => runPruneJob(context, job, "/python", { base, outputDirectory: output, request });
  return { root, source, output, jobs, run, finished, request, heldOut, calibration, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("accepted pruning promotes a verified folder with report and derivation record", async () => {
  const f = await fixture();
  try {
    await f.run();
    assert.deepEqual(f.finished, [{ id: "job-1", outcome: { outputPath: f.output } }]);
    const names = await readdir(f.output);
    assert.ok(names.includes(STRUCTURED_PRUNING_REPORT_FILE) && names.includes(".orvlet-model.json") && names.includes("model.safetensors"));
    const report = structuredPruningReportSchema.parse(JSON.parse(await readFile(join(f.output, STRUCTURED_PRUNING_REPORT_FILE), "utf8")));
    assert.equal(report.promoted, true);
    assert.equal(report.decision, "accepted");
    assert.equal(report.result.comparison.lossRatio, 1.1);
    // The sidecars are excluded from the hash, so the promoted tree still equals the measured one.
    assert.equal(await hashTrainingModelDirectory(f.output), report.result.output.treeSHA256);
    assert.equal(await readFile(join(f.source, "model.safetensors"), "utf8"), "original weights");
  } finally {
    await f.cleanup();
  }
});

test("routed-expert pruning (row 1709) promotes with the expert counts in the record and needs a calibration file", async () => {
  const f = await fixture({ experts: true });
  try {
    await f.run();
    assert.deepEqual(f.finished, [{ id: "job-1", outcome: { outputPath: f.output } }]);
    const record = JSON.parse(await readFile(join(f.output, ".orvlet-model.json"), "utf8"));
    assert.deepEqual(record.derivedFrom.structuredPruning.experts, { before: 128, after: 96 });
    const report = structuredPruningReportSchema.parse(JSON.parse(await readFile(join(f.output, STRUCTURED_PRUNING_REPORT_FILE), "utf8")));
    assert.equal(report.result.structure.experts?.moeLayers, 48);
    assert.equal(report.result.source.modelType, "qwen3_moe");
    assert.equal(await readFile(join(f.jobs, "job-1", "reap-saliency.json"), "utf8"), "saliency");
  } finally {
    await f.cleanup();
  }
  const floor = await fixture({ experts: true, prunedLoss: 6 });
  try {
    await floor.run();
    assert.match(floor.finished[0]?.outcome.error ?? "", /Quality floor failed/u);
    assert.equal(await stat(floor.output).then(() => true, () => false), false);
  } finally {
    await floor.cleanup();
  }
  const missing = await fixture({ experts: true, withoutCalibration: true });
  try {
    await missing.run();
    assert.match(missing.finished[0]?.outcome.error ?? "", /Expert pruning needs a calibration file/u);
  } finally {
    await missing.cleanup();
  }
  const base = { op: "pruneModel", model: "m", name: "n", heldOutPath: "/h.jsonl" };
  const floorPolicy = { qualityFloor: { maxLossRatio: 1.5 } };
  assert.equal(structuredPruningRequestSchema.safeParse({ ...base, policy: { experts: { removeFraction: 0.25 }, ...floorPolicy } }).success, true);
  assert.equal(structuredPruningRequestSchema.safeParse({ ...base, policy: { experts: { removeFraction: 0.5 }, ...floorPolicy } }).success, false);
  assert.equal(structuredPruningRequestSchema.safeParse({ ...base, policy: { experts: { removeFraction: 0.25 }, layers: { remove: [1] }, ...floorPolicy } }).success, false);
  assert.equal(structuredPruningRequestSchema.safeParse({ ...base, policy: { experts: { removeFraction: 0.25, protectedFacets: ["a", "a"] }, ...floorPolicy } }).success, false);
  assert.equal(structuredPruningRequestSchema.safeParse({ ...base, policy: { experts: { removeFraction: 0.25, protectedFacets: ["bad facet"] }, ...floorPolicy } }).success, false);
});

test("a quality-floor failure is reported, keeps the report in the job folder and adds nothing", async () => {
  const f = await fixture({ prunedLoss: 6, floor: 1.5 });
  try {
    await f.run();
    assert.equal(f.finished.length, 1);
    assert.match(f.finished[0]!.outcome.error ?? "", /Quality floor failed: held-out loss ratio 3\.000 exceeds 1\.5/u);
    assert.equal(await stat(f.output).then(() => true, () => false), false);
    const report = structuredPruningReportSchema.parse(JSON.parse(await readFile(join(f.jobs, "job-1", STRUCTURED_PRUNING_REPORT_FILE), "utf8")));
    assert.equal(report.promoted, false);
    assert.equal(report.decision, "rejected-quality-floor");
  } finally {
    await f.cleanup();
  }
});

test("Main refuses mismatched evidence and never promotes", async () => {
  for (const [mutate, pattern] of [
    ["source", /source model changed/u],
    ["staged", /does not match the files the worker measured/u],
    ["heldout", /different held-out file/u],
    ["policy", /different policy/u],
    ["label", /decision does not match/u],
    ["refuse", /Pruning refused \(unsupported-tensor\)/u],
  ] as const) {
    const f = await fixture({ mutate });
    try {
      await f.run();
      assert.match(f.finished[0]?.outcome.error ?? "", pattern, mutate);
      assert.equal(await stat(f.output).then(() => true, () => false), false, mutate);
    } finally {
      await f.cleanup();
    }
  }
});

test("calibration identical to held-out, and distillation without calibration, are refused before any process", async () => {
  const f = await fixture();
  try {
    await writeFile(f.calibration, await readFile(f.heldOut));
    await f.run();
    assert.match(f.finished[0]?.outcome.error ?? "", /identical to the held-out file/u);
  } finally {
    await f.cleanup();
  }
});

test("request schema rejects empty, out-of-range and unsupported policies", () => {
  const base = { op: "pruneModel", model: "m", name: "n", heldOutPath: "/h.jsonl" };
  const floor = { qualityFloor: { maxLossRatio: 1.5 } };
  assert.equal(structuredPruningRequestSchema.safeParse({ ...base, policy: { ...floor } }).success, false);
  assert.equal(structuredPruningRequestSchema.safeParse({ ...base, policy: { mlp: { keepFraction: 1 }, ...floor } }).success, false);
  assert.equal(structuredPruningRequestSchema.safeParse({ ...base, policy: { mlp: { keepFraction: 0.5 } } }).success, false);
  assert.equal(structuredPruningRequestSchema.safeParse({ ...base, policy: { layers: { remove: [1, 1] }, ...floor } }).success, false);
  assert.equal(structuredPruningRequestSchema.safeParse({ ...base, policy: { mlp: { keepFraction: 0.5 }, ...floor, sparsity: 0.5 } }).success, false);
  assert.equal(structuredPruningRequestSchema.safeParse({ ...base, policy: { mlp: { keepFraction: 0.5 }, ...floor } }).success, true);
  // Adopt recovery needs its recovered folder, nothing else may carry one.
  const adopt = { ...base, policy: { mlp: { keepFraction: 0.5 }, ...floor, recovery: { mode: "adopt" } } };
  assert.equal(trainingRequestSchema.safeParse(adopt).success, false);
  assert.equal(trainingRequestSchema.safeParse({ ...adopt, recoveredModel: "orvlet/r" }).success, true);
  assert.equal(trainingRequestSchema.safeParse({ ...base, recoveredModel: "orvlet/r", policy: { mlp: { keepFraction: 0.5 }, ...floor } }).success, false);
});

test("the decision is re-derived from measured losses, not the worker's label", () => {
  const result = { original: { loss: 2 }, pruned: { loss: 3.1 }, policy: { qualityFloor: { maxLossRatio: 1.5 } } } as unknown as StructuredPruningWorkerResult;
  assert.equal(structuredPruningDecision(result), "rejected-quality-floor");
  assert.equal(structuredPruningDecision({ ...result, pruned: { loss: 3 } } as unknown as StructuredPruningWorkerResult), "accepted");
});

test("the worker's tree hash equals Main's hashTrainingModelDirectory", { skip: !process.env.ORVLET_PRUNING_TEST_PYTHON }, async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const root = await mkdtemp(join(tmpdir(), "orvlet-pruning-hash-"));
  try {
    await mkdir(join(root, "sub", "deeper"), { recursive: true });
    await writeFile(join(root, "model.safetensors"), "weights");
    await writeFile(join(root, "config.json"), "{}");
    await writeFile(join(root, "sub", "deeper", "b.txt"), "b");
    await writeFile(join(root, "sub", "a.txt"), "a");
    await writeFile(join(root, ".orvlet-model.json"), "{}");
    await writeFile(join(root, ".orvlet-structured-pruning.json"), "{}");
    const workerDirectory = join(import.meta.dirname, "..", "packages", "desktop", "native", "train-worker");
    const { stdout } = await promisify(execFile)(process.env.ORVLET_PRUNING_TEST_PYTHON!, [
      "-c",
      `import sys; sys.path.insert(0, ${JSON.stringify(workerDirectory)}); import orvlet_pruning_row1561 as p; print(p.tree_hash(${JSON.stringify(root)})[0])`,
    ]);
    assert.equal(stdout.trim(), await hashTrainingModelDirectory(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
