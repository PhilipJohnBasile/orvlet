import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  adapterRecordSchema,
  presetHyperparameters,
  trainingEvaluationReportSchema,
} from "../packages/shared/src/train-and-export/index.js";
import {
  bindTrainingEvaluationToFinalModel,
  evaluateTrainingArtifacts,
  hashTrainingModelDirectory,
  persistTrainingEvaluationReport,
  type TrainingEvaluationContext,
} from "../packages/desktop/src/main/training/trainingEvaluation.js";
import { listAdapters } from "../packages/desktop/src/main/training/trainingAdapters.js";
import type { TrainingRunner } from "../packages/desktop/src/main/training/trainingRunner.js";

const measured = {
  baseModel: { status: "measured" as const, value: 2.5 },
  trainedAdapter: { status: "measured" as const, value: 2.1 },
  reloadedFusedModel: { status: "measured" as const, value: 2.0 },
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function createContext(options: { withSplit?: boolean; mutateFusedModel?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-training-evaluation-row1423-"));
  const jobDirectory = join(root, "job");
  const trainingDataDirectory = join(jobDirectory, "data");
  const baseModelPath = join(root, "base-model");
  const adapterDirectory = join(root, "adapters", "adapter-1");
  const stagedFusedModelPath = join(jobDirectory, "model");
  const finalFusedModelPath = join(root, "models", "tiny-fused");
  await Promise.all([
    mkdir(trainingDataDirectory, { recursive: true }),
    mkdir(baseModelPath, { recursive: true }),
    mkdir(adapterDirectory, { recursive: true }),
    mkdir(stagedFusedModelPath, { recursive: true }),
  ]);
  const heldout = '{"prompt":"held out one","completion":"secret answer"}\n{"prompt":"held out two","completion":"second answer"}\n';
  if (options.withSplit !== false) {
    await writeFile(join(trainingDataDirectory, "valid.jsonl"), heldout);
    await writeFile(join(trainingDataDirectory, "test.jsonl"), heldout.replace("held out", "test set"));
  }
  await writeFile(join(baseModelPath, "weights.safetensors"), "base weights");
  await writeFile(join(adapterDirectory, "adapters.safetensors"), "adapter weights");
  await writeFile(join(stagedFusedModelPath, "weights.safetensors"), "fused weights");

  const hyperparameters = { ...presetHyperparameters("quick"), batchSize: 1, validationBatches: 1 };
  const adapter = adapterRecordSchema.parse({
    format: "orvlet.adapter",
    version: 1,
    id: "adapter-1",
    name: "tiny adapter",
    baseModel: "mlx-community/tiny",
    datasetName: "local completions",
    datasetSHA256: sha256("complete training source"),
    trainExamples: 10,
    validExamples: 2,
    hyperparameters,
    iterations: 100,
    finalTrainLoss: 1.1,
    finalValidLoss: 1.2,
    peakMemoryBytes: null,
    trainedSeconds: 3,
    tokensPerSecond: 10,
    mlxLm: "0.31.3",
    python: "3.14.0",
    createdAt: 1,
    adapterSHA256: sha256("adapter weights"),
  });

  let workerCalls = 0;
  const runner = {
    async runStep(_jobId: string, _step: string, _command: string, args: readonly string[]) {
      workerCalls += 1;
      const configPath = args.at(-1)!;
      const config = JSON.parse(await readFile(configPath, "utf8")) as {
        splitPath: string;
        splitSHA256: string;
        maxExamples: number;
        resultPath: string;
      };
      assert.equal(config.splitPath, join(trainingDataDirectory, "test.jsonl"), "prepared test data takes priority over validation data");
      assert.equal(config.maxExamples, 1, "the evaluation limit follows validationBatches × batchSize");
      await writeFile(config.resultPath, JSON.stringify({
        version: 1,
        splitSHA256: config.splitSHA256,
        evaluatedExamples: config.maxExamples,
        measurements: measured,
      }));
      if (options.mutateFusedModel) await writeFile(join(stagedFusedModelPath, "weights.safetensors"), "changed after measurement");
      return { code: 0, signal: null, lines: [] };
    },
  } as unknown as TrainingRunner;

  const context: TrainingEvaluationContext = {
    runner,
    workerScript: join(root, "worker.py"),
    python: "/usr/bin/python3",
    jobId: "fuse-job",
    jobDirectory,
    trainingDataDirectory,
    baseModelId: adapter.baseModel,
    baseModelPath,
    adapterDirectory,
    adapter,
    stagedFusedModelPath,
    finalFusedModelPath,
  };
  return { root, context, get workerCalls() { return workerCalls; } };
}

test("Main binds measurements to the selected held-out split and exact artifact hashes", async () => {
  const fixture = await createContext();
  try {
    const report = await evaluateTrainingArtifacts(fixture.context);
    assert.equal(trainingEvaluationReportSchema.safeParse(report).success, true);
    assert.equal(trainingEvaluationReportSchema.safeParse({ ...report, version: 2 }).success, false);
    assert.equal(trainingEvaluationReportSchema.safeParse({ ...report, method: "dpo" }).success, false);
    assert.equal(report.evidenceVerified, true);
    assert.equal(report.evaluation.split, "test");
    assert.equal(report.evaluation.splitRows, 2);
    assert.equal(report.evaluation.evaluatedRows, 1);
    assert.equal(report.evaluation.seed, null, "SFT evaluation does not sample");
    assert.deepEqual(report.measurements, measured);
    assert.ok(report.artifacts.baseModel.sha256);
    assert.ok(report.artifacts.adapter.sha256);
    assert.ok(report.artifacts.fusedModel.sha256);
    assert.equal(fixture.workerCalls, 1);
    assert.equal(JSON.stringify(report).includes("secret answer"), false, "reports retain hashes, never data rows");

    await mkdir(fixture.context.finalFusedModelPath, { recursive: true });
    await writeFile(join(fixture.context.finalFusedModelPath, "weights.safetensors"), "fused weights");
    const finalReport = await bindTrainingEvaluationToFinalModel(report, fixture.context.finalFusedModelPath);
    assert.equal(finalReport.evidenceVerified, true);
    const adapterSidecar = join(fixture.context.adapterDirectory, `.orvlet-training-evaluation-${report.id}.json`);
    await persistTrainingEvaluationReport(finalReport, fixture.context.adapterDirectory, fixture.context.finalFusedModelPath);
    assert.deepEqual(JSON.parse(await readFile(adapterSidecar, "utf8")), finalReport);
    assert.equal(await hashTrainingModelDirectory(fixture.context.finalFusedModelPath), report.artifacts.fusedModel.sha256);

    await writeFile(join(fixture.context.finalFusedModelPath, "weights.safetensors"), "changed final model");
    const changedFinal = await bindTrainingEvaluationToFinalModel(finalReport, fixture.context.finalFusedModelPath);
    assert.equal(changedFinal.evidenceVerified, false);
    assert.equal(changedFinal.measurements.baseModel.status, "measured");
    assert.equal(changedFinal.measurements.trainedAdapter.status, "measured");
    assert.equal(changedFinal.measurements.reloadedFusedModel.status, "missing");
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Main marks measurements missing when an artifact changes during evaluation", async () => {
  const fixture = await createContext({ mutateFusedModel: true });
  try {
    const report = await evaluateTrainingArtifacts(fixture.context);
    assert.equal(report.evidenceVerified, false);
    assert.equal(report.measurements.baseModel.status, "missing");
    assert.equal(report.measurements.trainedAdapter.status, "missing");
    assert.equal(report.measurements.reloadedFusedModel.status, "missing");
    assert.match(report.evaluation.reason ?? "", /artifact changed/u);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("Main records explicit missing measurements when the training job has no held-out split", async () => {
  const fixture = await createContext({ withSplit: false });
  try {
    const report = await evaluateTrainingArtifacts(fixture.context);
    assert.equal(report.evidenceVerified, false);
    assert.equal(report.evaluation.split, "unavailable");
    assert.equal(report.measurements.baseModel.status, "missing");
    assert.equal(report.measurements.trainedAdapter.status, "missing");
    assert.equal(report.measurements.reloadedFusedModel.status, "missing");
    assert.equal(fixture.workerCalls, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});


test("Main adapter listing rechecks persisted report evidence and refuses malformed, stale and linked sidecars", async () => {
  const fixture = await createContext();
  try {
    const context = fixture.context;
    const report = await evaluateTrainingArtifacts(context);
    await mkdir(context.finalFusedModelPath, { recursive: true });
    await writeFile(join(context.finalFusedModelPath, "weights.safetensors"), "fused weights");
    await writeFile(join(context.adapterDirectory, ".orvlet-adapter.json"), JSON.stringify(context.adapter));
    await persistTrainingEvaluationReport(report, context.adapterDirectory, context.finalFusedModelPath);
    const adapterRoot = join(fixture.root, "adapters");
    const resolveModel = async (id: string) => id === context.adapter.baseModel ? context.baseModelPath : id === "tiny-fused" ? context.finalFusedModelPath : undefined;
    assert.equal((await listAdapters(adapterRoot, resolveModel))[0]?.evaluationReports?.[0]?.evidenceVerified, true);
    assert.equal((await listAdapters(adapterRoot))[0]?.evaluationReports?.[0]?.evidenceVerified, false, "unresolved models cannot claim verified evidence");
    const otherId = "12345678-1234-4234-9234-123456789abc";
    const otherSidecar = join(context.adapterDirectory, `.orvlet-training-evaluation-${otherId}.json`);
    await writeFile(otherSidecar, JSON.stringify({ ...report, id: otherId, version: 99 }));
    assert.equal((await listAdapters(adapterRoot, resolveModel))[0]?.evaluationReports?.length, 1);
    await rm(otherSidecar);
    await symlink(join(context.adapterDirectory, `.orvlet-training-evaluation-${report.id}.json`), otherSidecar);
    assert.equal((await listAdapters(adapterRoot, resolveModel))[0]?.evaluationReports?.length, 1);
    await writeFile(join(context.finalFusedModelPath, "weights.safetensors"), "changed model weights");
    assert.equal((await listAdapters(adapterRoot, resolveModel))[0]?.evaluationReports?.[0]?.evidenceVerified, false);
    await writeFile(join(context.adapterDirectory, "adapters.safetensors"), "changed adapter weights");
    assert.equal((await listAdapters(adapterRoot, resolveModel))[0]?.evaluationReports?.length, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});
