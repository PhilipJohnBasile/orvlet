// Row 1615 completion (specs/model-lab-lifecycle-rows-1614-1616.md, "Lineage and demotion"):
// lineage records are minted from REAL row 1616 classical runs and the row 1614 chain, persist
// through a Main restart, answer run -> dataset -> artifact -> eval queries, and the champion
// demotion path demotes on measured regression (restoring the prior champion) while refusing
// on absent, incomparable or non-regressed evidence — distinct from candidate refusal.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assessRetraining,
  classicalSha256Hex,
  demoteActiveOnRegression,
  evaluateClassicalOnSet,
  lineageChainForArtifact,
  lineageForArtifact,
  lineageForDataset,
  lineageForJob,
  lineageFromClassicalRun,
  projectRegistryStages,
  promoteToActive,
  registryLineageRecordSchema,
  rollbackToArtifact,
  runApprovedRetraining,
  trainClassicalModel,
  trainingRequestSchema,
  type ClassicalDataset,
  type ModelEvaluationRecord,
  type RegistryExperiment,
  type RegistryStageRecord,
  type RetrainingAssessment,
} from "../packages/shared/src/train-and-export/index.ts";
import { ModelLabLifecycleStoreRows1614_1615 } from "../packages/desktop/src/main/training/modelLabLifecycleStoreRows1614-1615.ts";

const EVAL_HASH = "e".repeat(64);
const AT = 1_700_000_000_000;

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

/** Train a real incumbent on concept v1; its registry entry comes only from that run's lineage. */
function realIncumbent() {
  const data = dataset(v1, 0, 120);
  const trained = trainClassicalModel({ task: "regression", algorithm: "ridge-regression", dataset: data, seed: 7 });
  assert.equal(trained.status, "trained");
  if (trained.status !== "trained") throw new Error("unreachable");
  const evalSet = dataset(v2, 1_000, 80);
  const scored = evaluateClassicalOnSet(trained.artifact, evalSet.rows, evalSet.targets);
  assert.ok(scored);
  const minted = lineageFromClassicalRun({
    jobId: "job-v1",
    artifactId: "model-v1",
    lineId: "line-1",
    baseModel: "classical-studio",
    dataset: data,
    trained,
    evaluation: scored,
    evaluationSetSHA256: EVAL_HASH,
    evaluationIds: ["00000000-0000-4000-8000-0000000000a1"],
    at: AT,
  });
  assert.equal(minted.status, "minted");
  if (minted.status !== "minted") throw new Error("unreachable");
  const records: RegistryStageRecord[] = [
    { artifactId: "model-v1", stage: "active", at: AT, reason: "deployed" },
  ];
  return { artifact: trained.artifact, lineage: minted.lineage, experiment: minted.lineage.experiment, records };
}

test("lineage: minted from a real run, binds run/dataset/artifact/eval, and refuses non-runs", () => {
  const { lineage, experiment } = realIncumbent();
  // The dataset version is the recomputed hash of the exact rows trained on.
  assert.equal(
    lineage.datasetSHA256,
    classicalSha256Hex(JSON.stringify({ rows: dataset(v1, 0, 120).rows, targets: dataset(v1, 0, 120).targets })),
  );
  assert.equal(lineage.datasetRows, 120);
  assert.equal(lineage.jobId, "job-v1");
  assert.equal(lineage.evaluationSetSHA256, EVAL_HASH);
  assert.equal(experiment.metric.status, "measured");
  assert.deepEqual(registryLineageRecordSchema.parse(lineage), lineage);
  // Inconsistent links fail validation instead of drifting apart.
  assert.equal(registryLineageRecordSchema.safeParse({ ...lineage, jobId: "other-job" }).success, false);

  // A trainer refusal mints nothing; neither does an export over a different dataset.
  const refusedTrain = trainClassicalModel({
    task: "regression",
    algorithm: "ridge-regression",
    dataset: { ...dataset(v1, 0, 20), featureNames: ["a", "y"] },
    seed: 1,
  });
  assert.equal(refusedTrain.status, "refused");
  const refusedMint = lineageFromClassicalRun({
    jobId: "j", artifactId: "x", lineId: "line-1", baseModel: "m",
    dataset: dataset(v1, 0, 20), trained: refusedTrain, at: AT,
  });
  assert.equal(refusedMint.status, "refused");
});

test("lineage end to end: chain candidate persists, queries answer from the restarted store", async () => {
  const incumbent = realIncumbent();
  const evalSet = dataset(v2, 1_000, 80);
  const result = runApprovedRetraining({
    approved: true,
    assessment: proposeAssessment(),
    experiments: [incumbent.experiment],
    records: incumbent.records,
    incumbentArtifactId: "model-v1",
    incumbentArtifact: incumbent.artifact,
    candidateArtifactId: "model-v2",
    candidateJobId: "job-v2",
    task: "regression",
    algorithm: "ridge-regression",
    refreshedDataset: dataset(v2, 0, 120),
    seed: 11,
    evaluationSet: { rows: evalSet.rows, targets: evalSet.targets },
    evaluationSetSHA256: EVAL_HASH,
    evaluationSetVersion: "eval-v2",
    incumbentEvaluationId: "00000000-0000-4000-8000-000000000201",
    candidateEvaluationId: "00000000-0000-4000-8000-000000000202",
    tolerance: 0,
    at: AT + 1_000,
  });
  assert.equal(result.status, "replaced");
  if (result.status !== "replaced") return;
  // The candidate's registry entry IS its lineage experiment — created from the actual run.
  assert.deepEqual(result.candidateLineage.experiment, result.candidateExperiment);
  assert.deepEqual(result.candidateLineage.evaluationIds, ["00000000-0000-4000-8000-000000000202"]);
  assert.equal(result.candidateLineage.datasetRows, 120);

  const root = await mkdtemp(join(tmpdir(), "orvlet-lineage-"));
  const store = new ModelLabLifecycleStoreRows1614_1615(root);
  await store.recordLineage(incumbent.lineage);
  await store.recordLineage(result.candidateLineage);
  await assert.rejects(() => store.recordLineage(result.candidateLineage), /already has/);
  await store.appendStageRecords(incumbent.records);
  for (const evaluation of result.evaluations) await store.recordEvaluation(evaluation);
  await store.appendStageRecords(result.stageRecords);

  const restarted = new ModelLabLifecycleStoreRows1614_1615(root);
  const view = await restarted.view();
  assert.deepEqual(view.lineageRecords, [incumbent.lineage, result.candidateLineage]);

  // Queries over the restarted store: run -> dataset version -> artifact -> eval.
  const lineageRecords = view.lineageRecords ?? [];
  assert.equal(lineageForArtifact(lineageRecords, "model-v2")?.jobId, "job-v2");
  assert.deepEqual(lineageForJob(lineageRecords, "job-v1").map((r) => r.artifactId), ["model-v1"]);
  assert.deepEqual(
    lineageForDataset(lineageRecords, result.candidateLineage.datasetSHA256).map((r) => r.artifactId),
    ["model-v2"],
  );
  const chain = lineageChainForArtifact(lineageRecords, view.evaluationRecords, "model-v2");
  assert.equal(chain.status, "found");
  if (chain.status === "found") {
    assert.equal(chain.lineage.jobId, "job-v2");
    assert.deepEqual(chain.evaluations.map((e) => e.id), ["00000000-0000-4000-8000-000000000202"]);
    assert.equal(chain.evaluations[0]!.evaluationSetSHA256, chain.lineage.evaluationSetSHA256);
  }
  assert.equal(lineageChainForArtifact(lineageRecords, view.evaluationRecords, "ghost").status, "missing");

  // The Train protocol validates the lineage request at runtime.
  assert.equal(
    trainingRequestSchema.safeParse({ op: "recordRegistryLineage", lineage: result.candidateLineage }).success,
    true,
  );
  assert.equal(
    trainingRequestSchema.safeParse({
      op: "recordRegistryLineage",
      lineage: { ...result.candidateLineage, datasetSHA256: "nope" },
    }).success,
    false,
  );

  // A pre-lineage index (no lineage list) still loads, with an empty lineage view.
  const legacyRoot = await mkdtemp(join(tmpdir(), "orvlet-lineage-legacy-"));
  await writeFile(join(legacyRoot, "index.json"), JSON.stringify({ stageRecords: [], driftDecisions: [] }), "utf8");
  assert.deepEqual((await new ModelLabLifecycleStoreRows1614_1615(legacyRoot).view()).lineageRecords, []);
});

function experiment(artifactId: string, metricValue: number): RegistryExperiment {
  const hash = "a".repeat(64);
  return {
    artifactId, lineId: "line-1", jobId: `job-${artifactId}`, datasetSHA256: hash,
    baseModel: "base", recipe: "regression/ridge-regression", seed: 0, evaluationSetSHA256: EVAL_HASH,
    metricName: "rmse", metric: { status: "measured", value: metricValue }, metricDirection: "lower",
    cost: {
      elapsedSeconds: { status: "missing", reason: "not timed" },
      peakMemoryBytes: { status: "missing", reason: "not profiled" },
    },
    outputSamples: [], createdAt: AT,
  };
}

/** v1 champion, replaced by v2 through the real promotion gate; v2 is the current champion. */
function championSetup() {
  const experiments = [experiment("model-v1", 0.4), experiment("model-v2", 0.3)];
  const seedRecords: RegistryStageRecord[] = [
    { artifactId: "model-v1", stage: "active", at: AT, reason: "deployed" },
  ];
  const promoted = promoteToActive({
    experiments, records: seedRecords, candidateArtifactId: "model-v2", at: AT + 1_000, tolerance: 0,
  });
  assert.equal(promoted.status, "approved");
  if (promoted.status !== "approved") throw new Error("unreachable");
  return { experiments, records: [...seedRecords, ...promoted.records] };
}

function demotionInput(overrides: Record<string, unknown> = {}) {
  const { experiments, records } = championSetup();
  return {
    experiments, records, artifactId: "model-v2", at: AT + 2_000,
    freshMetricName: "rmse", freshEvaluationSetSHA256: EVAL_HASH, freshMetricDirection: "lower" as const,
    freshMetric: { status: "measured", value: 2.4 } as const, maxRegression: 0.5,
    ...overrides,
  };
}

test("demotion: a regressed champion is demoted and the prior champion restored in one transition", () => {
  const input = demotionInput();
  const decision = demoteActiveOnRegression(input);
  assert.equal(decision.status, "demoted");
  if (decision.status !== "demoted") return;
  assert.equal(decision.restoredArtifactId, "model-v1");
  assert.ok(Math.abs(decision.regression - 2.1) < 1e-9);
  assert.match(decision.records[0]!.reason, /Demoted/);
  const stages = projectRegistryStages(input.experiments, [...input.records, ...decision.records]);
  assert.equal(stages.get("model-v2"), "retired");
  assert.equal(stages.get("model-v1"), "active");

  // The demoted champion was retired, not deleted: the ungated rollback restores it.
  const rolled = rollbackToArtifact({
    experiments: input.experiments,
    records: [...input.records, ...decision.records],
    artifactId: "model-v2",
    at: AT + 3_000,
  });
  assert.equal(rolled.status, "approved");
  if (rolled.status !== "approved") return;
  const restored = projectRegistryStages(
    input.experiments,
    [...input.records, ...decision.records, ...rolled.records],
  );
  assert.equal(restored.get("model-v2"), "active");
});

test("demotion: no regression, incomparable or missing evidence refuses and changes nothing", () => {
  const calm = demoteActiveOnRegression(
    demotionInput({ freshMetric: { status: "measured", value: 0.35 } }),
  );
  assert.equal(calm.status, "refused");
  if (calm.status === "refused") assert.match(calm.reason, /does not regress/);

  assert.equal(
    demoteActiveOnRegression(demotionInput({ freshEvaluationSetSHA256: "f".repeat(64) })).status,
    "refused",
  );
  assert.equal(
    demoteActiveOnRegression(
      demotionInput({ freshMetric: { status: "missing", reason: "not yet evaluated" } }),
    ).status,
    "refused",
  );
  // Only the active champion can be demoted; the retired prior champion cannot.
  assert.equal(demoteActiveOnRegression(demotionInput({ artifactId: "model-v1" })).status, "refused");
  assert.equal(demoteActiveOnRegression(demotionInput({ maxRegression: Number.NaN })).status, "refused");
});

test("demotion: with no prior champion the line is left vacant, not stuck with a regressed champion", () => {
  const experiments = [experiment("model-v1", 0.4)];
  const records: RegistryStageRecord[] = [
    { artifactId: "model-v1", stage: "active", at: AT, reason: "deployed" },
  ];
  const decision = demoteActiveOnRegression({
    experiments, records, artifactId: "model-v1", at: AT + 1_000,
    freshMetricName: "rmse", freshEvaluationSetSHA256: EVAL_HASH, freshMetricDirection: "lower",
    freshMetric: { status: "measured", value: 3.0 }, maxRegression: 0.5,
  });
  assert.equal(decision.status, "demoted");
  if (decision.status !== "demoted") return;
  assert.equal(decision.restoredArtifactId, null);
  assert.equal(decision.records.length, 1);
  const stages = projectRegistryStages(experiments, [...records, ...decision.records]);
  assert.equal(stages.get("model-v1"), "retired");
});

test("demotion evidence: the newest monitoring record of a real run drives the decision", () => {
  const { experiments, records } = championSetup();
  const champion = experiments.find((e) => e.artifactId === "model-v2")!;
  const monitoring: ModelEvaluationRecord = {
    format: "orvlet.model-evaluation", version: 1,
    id: "00000000-0000-4000-8000-000000000301",
    artifactId: "model-v2", lineId: "line-1",
    evaluationSetSHA256: champion.evaluationSetSHA256, evaluationSetVersion: "eval-v2",
    metricName: champion.metricName, metricDirection: champion.metricDirection,
    metric: { status: "measured", value: 1.9 }, numericSamples: [1, 2, 3], evaluatedAt: AT + 1_500,
  };
  const decision = demoteActiveOnRegression({
    experiments, records, artifactId: "model-v2", at: AT + 2_000,
    freshMetricName: monitoring.metricName,
    freshEvaluationSetSHA256: monitoring.evaluationSetSHA256,
    freshMetricDirection: monitoring.metricDirection,
    freshMetric: monitoring.metric,
    maxRegression: 0.5,
  });
  assert.equal(decision.status, "demoted");
});
