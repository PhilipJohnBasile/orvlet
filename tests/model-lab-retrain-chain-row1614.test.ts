// Row 1614 completion (specs/model-lab-lifecycle-rows-1614-1616.md, "Monitoring and
// retrain-replace chain"): versioned-eval monitoring records round-trip through a Main
// restart, drift decisions read them, and the approved-run -> candidate -> held-out gate ->
// replace chain runs against the row 1616 classical trainer on synthetic drifting data.
// Winning candidate replaces, losing candidate keeps the incumbent, rollback restores,
// and nothing trains without the explicit approval flag.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assessRetraining,
  assessRetrainingFromMonitoring,
  evaluateClassicalOnSet,
  modelEvaluationRecordSchema,
  projectRegistryStages,
  rollbackReplacement,
  runApprovedRetraining,
  trainClassicalModel,
  trainingRequestSchema,
  type ClassicalDataset,
  type ModelEvaluationRecord,
  type RegistryExperiment,
  type RetrainingAssessment,
} from "../packages/shared/src/train-and-export/index.ts";
import { ModelLabLifecycleStoreRows1614_1615 } from "../packages/desktop/src/main/training/modelLabLifecycleStoreRows1614-1615.ts";

const EVAL_HASH = "e".repeat(64);
const OTHER_EVAL_HASH = "f".repeat(64);
const AT = 1_700_000_000_000;

// Three linear concepts over features (a, b). v2 is the drifted deployment
// reality; v3 is a wrong refresh. Rows carry an i-based jitter so no exact
// duplicate can straddle the trainer's split.
function dataset(concept: (a: number, b: number) => number, from: number, count: number): ClassicalDataset {
  const rows: number[][] = [];
  const targets: number[] = [];
  for (let i = from; i < from + count; i += 1) {
    const a = (i % 9) - 4 + i * 0.001;
    const b = (i % 5) - 2;
    rows.push([a, b]);
    targets.push(concept(a, b));
  }
  return { featureNames: ["a", "b"], targetName: "y", rows, targets };
}
const v1 = (a: number, b: number) => 2 * a + 3 * b + 1;
const v2 = (a: number, b: number) => -2 * a + 3 * b + 11;
const v3 = (a: number, b: number) => -a - 3 * b + 50;

function proposeAssessment(): RetrainingAssessment {
  const baseline = Array.from({ length: 100 }, (_, i) => i / 10);
  const assessed = assessRetraining({
    policy: { maxPsi: 0.1, maxMetricRegression: 0.05, dataScope: "eval v2", maxComputeSeconds: 600 },
    baselineSamples: baseline,
    currentSamples: baseline.map((value) => value + 5),
    baselineMetric: 0.4,
    currentMetric: 3.2,
    metricDirection: "lower",
  });
  assert.equal(assessed.status, "propose-retraining");
  return assessed;
}

function evaluationRecord(overrides: Partial<ModelEvaluationRecord> = {}): ModelEvaluationRecord {
  return {
    format: "orvlet.model-evaluation",
    version: 1,
    id: "00000000-0000-4000-8000-0000000000e1",
    artifactId: "model-v1",
    lineId: "line-1",
    evaluationSetSHA256: EVAL_HASH,
    evaluationSetVersion: "eval-v1",
    metricName: "rmse",
    metricDirection: "lower",
    metric: { status: "measured", value: 0.4 },
    numericSamples: Array.from({ length: 100 }, (_, i) => i / 10),
    evaluatedAt: AT,
    ...overrides,
  };
}

/** Train the deployed incumbent on concept v1 and register it as active. */
function incumbentSetup() {
  const trained = trainClassicalModel({
    task: "regression",
    algorithm: "ridge-regression",
    dataset: dataset(v1, 0, 120),
    seed: 7,
  });
  assert.equal(trained.status, "trained");
  if (trained.status !== "trained") throw new Error("unreachable");
  const experiment: RegistryExperiment = {
    artifactId: "model-v1",
    lineId: "line-1",
    jobId: "job-v1",
    datasetSHA256: "a".repeat(64),
    baseModel: "classical-studio",
    recipe: "regression/ridge-regression",
    seed: 7,
    evaluationSetSHA256: "b".repeat(64),
    metricName: "rmse",
    metric: { status: "measured", value: 0.4 },
    metricDirection: "lower",
    cost: {
      elapsedSeconds: { status: "missing", reason: "not timed" },
      peakMemoryBytes: { status: "missing", reason: "not profiled" },
    },
    outputSamples: [],
    createdAt: AT,
  };
  const records = [{ artifactId: "model-v1", stage: "active" as const, at: AT, reason: "deployed" }];
  return { artifact: trained.artifact, experiment, records };
}

function chainInput(overrides: Record<string, unknown> = {}) {
  const incumbent = incumbentSetup();
  const evalSet = dataset(v2, 1_000, 80);
  return {
    approved: true,
    assessment: proposeAssessment(),
    experiments: [incumbent.experiment],
    records: incumbent.records,
    incumbentArtifactId: "model-v1",
    incumbentArtifact: incumbent.artifact,
    candidateArtifactId: "model-v2",
    candidateJobId: "job-v2",
    task: "regression" as const,
    algorithm: "ridge-regression" as const,
    refreshedDataset: dataset(v2, 0, 120),
    seed: 11,
    evaluationSet: { rows: evalSet.rows, targets: evalSet.targets },
    evaluationSetSHA256: EVAL_HASH,
    evaluationSetVersion: "eval-v2",
    incumbentEvaluationId: "00000000-0000-4000-8000-000000000101",
    candidateEvaluationId: "00000000-0000-4000-8000-000000000102",
    tolerance: 0,
    at: AT + 1_000,
    ...overrides,
  };
}

test("monitoring: drift decisions read earliest/latest evaluation records of a model version", () => {
  const policy = { maxPsi: 0.1, maxMetricRegression: 0.05, dataScope: "eval", maxComputeSeconds: 600 };
  const baseline = evaluationRecord();
  const current = evaluationRecord({
    id: "00000000-0000-4000-8000-0000000000e2",
    metric: { status: "measured", value: 3.2 },
    numericSamples: Array.from({ length: 100 }, (_, i) => i / 10 + 5),
    evaluatedAt: AT + 10_000,
  });
  const otherArtifact = evaluationRecord({ id: "00000000-0000-4000-8000-0000000000e3", artifactId: "other" });

  const assessed = assessRetrainingFromMonitoring({
    policy,
    records: [current, otherArtifact, baseline],
    artifactId: "model-v1",
  });
  assert.equal(assessed.status, "propose-retraining");

  // One record, or records from different evaluation sets, never fabricate drift.
  assert.equal(
    assessRetrainingFromMonitoring({ policy, records: [baseline], artifactId: "model-v1" }).status,
    "insufficient-data",
  );
  assert.equal(
    assessRetrainingFromMonitoring({
      policy,
      records: [baseline, { ...current, evaluationSetSHA256: OTHER_EVAL_HASH }],
      artifactId: "model-v1",
    }).status,
    "insufficient-data",
  );
  assert.equal(
    assessRetrainingFromMonitoring({ policy: null, records: [baseline, current], artifactId: "model-v1" }).status,
    "no-policy",
  );
});

test("chain: nothing trains without explicit approval or a retraining proposal", () => {
  const unapproved = runApprovedRetraining(chainInput({ approved: false }));
  assert.equal(unapproved.status, "refused");
  if (unapproved.status === "refused") assert.match(unapproved.reason, /explicit approval/);

  const calm = assessRetraining({
    policy: { maxPsi: 0.25, maxMetricRegression: 0.05, dataScope: "s", maxComputeSeconds: 60 },
    baselineSamples: Array.from({ length: 100 }, (_, i) => i / 10),
    currentSamples: Array.from({ length: 100 }, (_, i) => i / 10),
    baselineMetric: 1,
    currentMetric: 1.01,
    metricDirection: "lower",
  });
  const noProposal = runApprovedRetraining(chainInput({ assessment: calm }));
  assert.equal(noProposal.status, "refused");
  if (noProposal.status === "refused") assert.match(noProposal.reason, /not a retraining proposal/);
});

test("chain: candidate trained on refreshed drifting data wins the gate and replaces; rollback restores", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-retrain-chain-"));
  const input = chainInput();
  const result = runApprovedRetraining(input);
  assert.equal(result.status, "replaced");
  if (result.status !== "replaced") return;

  // Both artifacts were scored on the same versioned eval set; the candidate fits the drifted concept.
  const [incumbentEval, candidateEval] = result.evaluations;
  assert.equal(incumbentEval!.evaluationSetSHA256, EVAL_HASH);
  assert.equal(candidateEval!.evaluationSetSHA256, EVAL_HASH);
  assert.ok(
    (candidateEval!.metric as { value: number }).value < (incumbentEval!.metric as { value: number }).value,
  );

  // Persist exactly what the chain produced, then simulate a Main restart.
  const store = new ModelLabLifecycleStoreRows1614_1615(root);
  await store.appendStageRecords(input.records);
  for (const evaluation of result.evaluations) await store.recordEvaluation(evaluation);
  await store.appendStageRecords(result.stageRecords);

  const restarted = new ModelLabLifecycleStoreRows1614_1615(root);
  const view = await restarted.view();
  assert.deepEqual(view.evaluationRecords, result.evaluations);
  assert.deepEqual(modelEvaluationRecordSchema.parse(view.evaluationRecords[0]), result.evaluations[0]);

  const experiments = [...input.experiments, result.candidateExperiment];
  const stages = projectRegistryStages(experiments, view.stageRecords);
  assert.equal(stages.get("model-v2"), "active");
  assert.equal(stages.get("model-v1"), "retired");

  const rolled = rollbackReplacement({
    experiments,
    records: view.stageRecords,
    artifactId: "model-v1",
    at: AT + 2_000,
  });
  assert.equal(rolled.status, "approved");
  if (rolled.status !== "approved") return;
  await restarted.appendStageRecords(rolled.records);
  const afterRollback = projectRegistryStages(experiments, (await restarted.view()).stageRecords);
  assert.equal(afterRollback.get("model-v1"), "active");
  assert.equal(afterRollback.get("model-v2"), "retired");
});

test("chain: a candidate that loses on the versioned eval set keeps the incumbent deployed", () => {
  const incumbent = incumbentSetup();
  const evalSet = dataset(v1, 2_000, 80);
  // The incumbent still fits concept v1 on its own eval set; the candidate was
  // refreshed on the wrong concept and must not replace it.
  const incumbentScore = evaluateClassicalOnSet(incumbent.artifact, evalSet.rows, evalSet.targets);
  assert.ok(incumbentScore !== null && incumbentScore.value < 1);

  const result = runApprovedRetraining(
    chainInput({
      experiments: [incumbent.experiment],
      records: incumbent.records,
      incumbentArtifact: incumbent.artifact,
      refreshedDataset: dataset(v3, 0, 120),
      evaluationSet: { rows: evalSet.rows, targets: evalSet.targets },
    }),
  );
  assert.equal(result.status, "incumbent-kept");
  if (result.status !== "incumbent-kept") return;
  assert.match(result.reason, /regresses/);
  // No stage records were produced, so the deployed model is untouched.
  assert.equal("stageRecords" in result, false);
  const stages = projectRegistryStages(
    [incumbent.experiment, result.candidateExperiment],
    incumbent.records,
  );
  assert.equal(stages.get("model-v1"), "active");
  assert.equal(stages.get("model-v2"), "candidate");
});

test("chain: a trainer refusal on refreshed data keeps the incumbent and produces no candidate", () => {
  const leaky = dataset(v2, 0, 120);
  const result = runApprovedRetraining(
    chainInput({ refreshedDataset: { ...leaky, featureNames: ["a", "y"] } }),
  );
  assert.equal(result.status, "candidate-refused");
});

test("monitoring persistence: protocol validation, duplicate refusal and pre-monitoring index compatibility", async () => {
  const record = evaluationRecord();
  assert.equal(trainingRequestSchema.safeParse({ op: "recordModelEvaluation", evaluation: record }).success, true);
  assert.equal(
    trainingRequestSchema.safeParse({ op: "recordModelEvaluation", evaluation: { ...record, id: "nope" } }).success,
    false,
  );

  const root = await mkdtemp(join(tmpdir(), "orvlet-monitoring-"));
  // An index written before the monitoring slice has no evaluation list and still loads.
  await writeFile(join(root, "index.json"), JSON.stringify({ stageRecords: [], driftDecisions: [] }), "utf8");
  const store = new ModelLabLifecycleStoreRows1614_1615(root);
  assert.deepEqual((await store.view()).evaluationRecords, []);
  await store.recordEvaluation(record);
  await assert.rejects(() => store.recordEvaluation(record), /already recorded/);

  const restarted = new ModelLabLifecycleStoreRows1614_1615(root);
  assert.deepEqual((await restarted.view()).evaluationRecords, [record]);
});
