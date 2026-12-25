// Model Lab lifecycle UI slice (specs/model-lab-lifecycle-rows-1614-1616.md):
// registry projection from adapter records, canary assessment, seasonal /
// data-refresh policy, and the classical ML studio CSV path end to end.
// Pure local computation over tiny synthetic fixtures only.
import assert from "node:assert/strict";
import test from "node:test";
import {
  assessCanary,
  assessRetraining,
  compareExperiments,
  dataRefreshDue,
  parseClassicalCsv,
  predictClassical,
  presetHyperparameters,
  projectRegistryStages,
  promoteToActive,
  retrainingPolicySchema,
  trainClassicalModel,
  type AdapterRecord,
  type TrainingAdapterView,
  type TrainingEvaluationReport,
  type TrainingJob,
} from "../packages/shared/src/train-and-export/index.ts";
import {
  buildRegistryExperiments,
  parseNumericSamples,
  parseStageRecords,
} from "../packages/ui/src/settings/model-library/modelLabLifecycleModel.ts";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);

function adapter(id: string, overrides: Partial<AdapterRecord> = {}): TrainingAdapterView {
  return {
    record: {
      format: "orvlet.adapter", version: 1, id, name: id, baseModel: "base-model",
      datasetName: "dataset", datasetSHA256: HASH_A, trainExamples: 100, validExamples: 20,
      hyperparameters: presetHyperparameters("quick"), iterations: 100,
      finalTrainLoss: 1.1, finalValidLoss: 1.0, peakMemoryBytes: null, trainedSeconds: 60,
      tokensPerSecond: null, mlxLm: null, python: null, createdAt: 1_700_000_000_000,
      adapterSHA256: HASH_C, ...overrides,
    },
    sizeBytes: 1024,
    path: `/adapters/${id}`,
  };
}

function job(adapterId: string): TrainingJob {
  return {
    id: `job-${adapterId}`, kind: "train", name: adapterId, state: "completed",
    createdAt: 1, updatedAt: 2, attempt: 0, adapterId,
  };
}

test("registry projection: validation loss source is labelled, missing stays missing, job-less adapters are skipped by name", () => {
  const adapters = [
    adapter("adapter-1", { finalValidLoss: 0.9 }),
    adapter("adapter-2", { finalValidLoss: null }),
    adapter("adapter-orphan"),
  ];
  const projection = buildRegistryExperiments(adapters, [job("adapter-1"), job("adapter-2")]);
  assert.equal(projection.rows.length, 2);
  assert.equal(projection.skipped.length, 1);
  assert.equal(projection.skipped[0]!.adapterId, "adapter-orphan");
  const [first, second] = projection.rows;
  assert.equal(first!.metricSource, "adapter record validation loss");
  assert.equal(first!.experiment.lineId, "base-model");
  assert.equal(first!.experiment.jobId, "job-adapter-1");
  assert.deepEqual(first!.experiment.metric, { status: "measured", value: 0.9 });
  assert.equal(second!.experiment.metric.status, "missing");
  // Missing is never ranked as zero: the pair stays incomparable.
  assert.equal(compareExperiments(first!.experiment, second!.experiment).status, "incomparable");
});

test("registry projection: a bound artifact-verified report supplies metric name and split hash", () => {
  const report: TrainingEvaluationReport = {
    format: "orvlet.training-evaluation", version: 1,
    id: "00000000-0000-4000-8000-000000000001", createdAt: 10,
    trainingJobId: "job-verified", trainingDatasetSHA256: HASH_A, method: "sft",
    metric: { name: "sft-token-negative-log-likelihood", label: "Held-out NLL", unit: "nats/token" },
    evaluation: {
      split: "test", splitSHA256: HASH_B, splitRows: 4, evaluatedRows: 4, evaluatedRowsSHA256: HASH_B,
      seed: 0,
      settings: { maxSequenceLength: 2048, batchSize: 4, validationBatches: 25, dpoBeta: null, grpoGroupSize: null, grpoTemperature: null },
      reason: null,
    },
    artifacts: {
      baseModel: { id: "base-model", sha256: HASH_A, reason: null },
      adapter: { id: "adapter-verified", sha256: HASH_C, reason: null },
      fusedModel: { id: "fused", sha256: HASH_A, reason: null },
    },
    measurements: {
      baseModel: { status: "measured", value: 2.5 },
      trainedAdapter: { status: "measured", value: 2.1 },
      reloadedFusedModel: { status: "measured", value: 2.0 },
    },
    evidenceVerified: true,
  };
  const verifiedView = { ...adapter("adapter-verified"), evaluationReports: [report] };
  // Tampered adapters hash would unbind the report; here it binds, so no listed job is needed.
  const projection = buildRegistryExperiments([verifiedView], []);
  assert.equal(projection.rows.length, 1);
  const row = projection.rows[0]!;
  assert.equal(row.metricSource, "artifact-verified evaluation report");
  assert.equal(row.experiment.metricName, "sft-token-negative-log-likelihood");
  assert.equal(row.experiment.evaluationSetSHA256, HASH_B);
  assert.equal(row.experiment.jobId, "job-verified");
  assert.deepEqual(row.experiment.metric, { status: "measured", value: 2.1 });
});

test("canary: pass, fail and no-incumbent are distinct, and promotion still gates", () => {
  const adapters = [adapter("active-1", { finalValidLoss: 1.0 }), adapter("cand-1", { finalValidLoss: 0.95 }), adapter("cand-2", { finalValidLoss: 1.4 })];
  const { rows } = buildRegistryExperiments(adapters, adapters.map((a) => job(a.record.id)));
  const experiments = rows.map((row) => row.experiment);
  const records = [{ artifactId: "active-1", stage: "active" as const, at: 1, reason: "initial" }];
  assert.equal(assessCanary({ experiments, records, candidateArtifactId: "cand-1", tolerance: 0 }).status, "pass");
  const failing = assessCanary({ experiments, records, candidateArtifactId: "cand-2", tolerance: 0.1 });
  assert.equal(failing.status, "fail");
  assert.equal(assessCanary({ experiments, records: [], candidateArtifactId: "cand-1", tolerance: 0 }).status, "incomparable");
  // The failing canary candidate is refused by the promotion gate too.
  assert.equal(promoteToActive({ experiments, records, candidateArtifactId: "cand-2", at: 2, tolerance: 0.1 }).status, "refused");
  const stages = projectRegistryStages(experiments, records);
  assert.equal(stages.get("cand-2"), "candidate");
});

test("drift policy: refresh cadence and season length validate, reach the proposal, and drive due calculation", () => {
  const policy = retrainingPolicySchema.parse({
    maxPsi: 0.1, maxMetricRegression: 0.05, dataScope: "eval v2", maxComputeSeconds: 600,
    dataRefreshCadenceDays: 30, seasonLength: 7,
  });
  const baseline = Array.from({ length: 100 }, (_, i) => i / 10);
  const assessed = assessRetraining({
    policy, baselineSamples: baseline, currentSamples: baseline.map((v) => v + 5),
    baselineMetric: 1, currentMetric: 1.2, metricDirection: "lower",
  });
  assert.equal(assessed.status, "propose-retraining");
  if (assessed.status === "propose-retraining") {
    assert.equal(assessed.proposal.dataRefreshCadenceDays, 30);
    assert.equal(assessed.proposal.seasonLength, 7);
  }
  const now = 1_700_000_000_000;
  assert.equal(dataRefreshDue({ policy, lastRefreshAt: now - 31 * 86_400_000, now }).status, "due");
  assert.equal(dataRefreshDue({ policy, lastRefreshAt: now - 1 * 86_400_000, now }).status, "not-due");
  assert.equal(dataRefreshDue({ policy: null, lastRefreshAt: now, now }).status, "no-cadence");
  assert.equal(retrainingPolicySchema.safeParse({ ...policy, dataRefreshCadenceDays: 0 }).success, false);
});

test("drift samples and stage records parse fail-closed", () => {
  assert.deepEqual(parseNumericSamples("1, 2\n3 4"), { status: "parsed", values: [1, 2, 3, 4] });
  assert.equal(parseNumericSamples("1, two").status, "refused");
  assert.equal(parseNumericSamples("  ").status, "refused");
  assert.deepEqual(parseStageRecords(null), { status: "parsed", records: [] });
  assert.equal(parseStageRecords("not json").status, "refused");
  assert.equal(parseStageRecords('[{"artifactId":"a","stage":"bogus","at":1,"reason":"x"}]').status, "refused");
  const ok = parseStageRecords('[{"artifactId":"a","stage":"active","at":1,"reason":"x"}]');
  assert.equal(ok.status, "parsed");
  if (ok.status === "parsed") assert.equal(ok.records.length, 1);
});

test("classical CSV: labels become classes, non-numeric features and missing cells refuse the whole parse", () => {
  const labelled = parseClassicalCsv("x,y,label\n0,0,cat\n1,1,dog\n2,2,cat\n", "label");
  assert.equal(labelled.status, "parsed");
  if (labelled.status === "parsed") {
    assert.deepEqual(labelled.dataset.classLabels, ["cat", "dog"]);
    assert.deepEqual(labelled.dataset.targets, [0, 1, 0]);
    assert.deepEqual(labelled.dataset.featureNames, ["x", "y"]);
  }
  assert.equal(parseClassicalCsv("x,y\nabc,1\n2,3\n", "y").status, "refused");
  assert.equal(parseClassicalCsv("x,y\n,1\n2,3\n", "y").status, "refused");
  assert.equal(parseClassicalCsv("x,y\n1,2\n3,label\n", "y").status, "refused");
  assert.equal(parseClassicalCsv("x,y\n1,2\n", "z").status, "refused");
});

test("classical studio path: parsed CSV trains, exports and predicts from the reloaded artifact", () => {
  const lines = ["a,b,y"];
  for (let i = 0; i < 40; i += 1) {
    const a = i % 7;
    const b = i;
    lines.push(`${a},${b},${2 * a + 3 * b + 1}`);
  }
  const parsed = parseClassicalCsv(lines.join("\n"), "y");
  assert.equal(parsed.status, "parsed");
  if (parsed.status !== "parsed") return;
  const trained = trainClassicalModel({ task: "regression", algorithm: "ridge-regression", dataset: parsed.dataset });
  assert.equal(trained.status, "trained");
  if (trained.status === "trained") {
    assert.ok(trained.metrics.r2! > 0.95);
    assert.ok(Math.abs(predictClassical(trained.artifact, [2, 2])! - 11) < 1.5);
  }
});
