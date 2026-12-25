// Rows 1614/1615 Main persistence (specs/model-lab-lifecycle-rows-1614-1616.md, "Persistence"):
// registry stage records and drift decision records survive a Main restart (new store instance over
// the same directory), the pure gates' outputs are what get stored, and invalid state fails closed.
// Tiny synthetic fixtures over a temp directory only.
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assessRetraining,
  dataRefreshDue,
  driftDecisionRecordSchema,
  promoteToActive,
  trainingRequestSchema,
  type DriftDecisionRecord,
  type RegistryExperiment,
} from "../packages/shared/src/train-and-export/index.ts";
import { ModelLabLifecycleStoreRows1614_1615 } from "../packages/desktop/src/main/training/modelLabLifecycleStoreRows1614-1615.ts";

const HASH_A = "a".repeat(64);

function experiment(artifactId: string, metricValue: number): RegistryExperiment {
  return {
    artifactId, lineId: "base-model", jobId: `job-${artifactId}`, datasetSHA256: HASH_A,
    baseModel: "base-model", recipe: "sft-lora-r16", seed: 0, evaluationSetSHA256: HASH_A,
    metricName: "validation-loss", metric: { status: "measured", value: metricValue },
    metricDirection: "lower",
    cost: { elapsedSeconds: { status: "measured", value: 60 }, peakMemoryBytes: { status: "missing", reason: "not recorded" } },
    outputSamples: [], createdAt: 1_700_000_000_000,
  };
}

function driftDecision(): DriftDecisionRecord {
  const policy = {
    maxPsi: 0.1, maxMetricRegression: 0.05, dataScope: "eval v2", maxComputeSeconds: 600,
    dataRefreshCadenceDays: 30, seasonLength: 7,
  };
  const baseline = Array.from({ length: 100 }, (_, i) => i / 10);
  const assessment = assessRetraining({
    policy, baselineSamples: baseline, currentSamples: baseline.map((value) => value + 5),
    baselineMetric: 1, currentMetric: 1.2, metricDirection: "lower",
  });
  assert.equal(assessment.status, "propose-retraining");
  const at = 1_700_000_000_000;
  return {
    format: "orvlet.drift-decision", version: 1,
    id: "00000000-0000-4000-8000-0000000000d1", assessedAt: at,
    policy, assessment,
    dataRefresh: dataRefreshDue({ policy, lastRefreshAt: at - 31 * 86_400_000, now: at }),
  };
}

async function tempRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), "orvlet-lifecycle-"));
}

test("a gated append refuses changed registry inputs and keeps the prior stages on disk", async () => {
  const root = await tempRoot();
  const store = new ModelLabLifecycleStoreRows1614_1615(root);
  const initial = { artifactId: "adapter-1", stage: "active" as const, at: 1, reason: "initial" };
  const intervening = { artifactId: "adapter-1", stage: "retired" as const, at: 2, reason: "changed" };
  const candidate = { artifactId: "adapter-2", stage: "active" as const, at: 3, reason: "gate passed" };
  await store.appendStageRecords([initial]);
  const view = await store.view();
  await store.appendStageRecords([intervening]);
  await assert.rejects(store.appendStageRecords([candidate], { stages: view.stageRecords.length, evaluations: view.evaluationRecords.length }), /registry changed/u);
  assert.deepEqual((await new ModelLabLifecycleStoreRows1614_1615(root).view()).stageRecords, [initial, intervening]);
});

test("stage records and drift decisions read back identical after a simulated restart", async () => {
  const root = await tempRoot();
  const experiments = [experiment("adapter-1", 1.0), experiment("adapter-2", 0.9)];
  // The stored stage records are exactly what the unchanged pure promotion gate produces.
  const promotion = promoteToActive({
    experiments,
    records: [{ artifactId: "adapter-1", stage: "active", at: 1, reason: "initial" }],
    candidateArtifactId: "adapter-2", at: 2, tolerance: 0,
  });
  assert.equal(promotion.status, "approved");
  if (promotion.status !== "approved") return;
  const decision = driftDecision();

  const first = new ModelLabLifecycleStoreRows1614_1615(root);
  await first.appendStageRecords([{ artifactId: "adapter-1", stage: "active", at: 1, reason: "initial" }]);
  await first.appendStageRecords(promotion.records);
  await first.recordDriftDecision(decision);

  // Simulated restart: a fresh service instance over the same store directory.
  const restarted = new ModelLabLifecycleStoreRows1614_1615(root);
  const view = await restarted.view();
  assert.deepEqual(view.stageRecords, [
    { artifactId: "adapter-1", stage: "active", at: 1, reason: "initial" },
    ...promotion.records,
  ]);
  assert.deepEqual(view.driftDecisions, [decision]);
  assert.deepEqual(driftDecisionRecordSchema.parse(view.driftDecisions[0]), decision);
});

test("the Train protocol validates lifecycle requests at runtime", () => {
  const decision = driftDecision();
  assert.equal(trainingRequestSchema.safeParse({ op: "recordDriftDecision", decision }).success, true);
  assert.equal(
    trainingRequestSchema.safeParse({ op: "recordDriftDecision", decision: { ...decision, id: "nope" } }).success,
    false,
  );
  assert.equal(
    trainingRequestSchema.safeParse({
      op: "appendRegistryStageRecords",
      records: [{ artifactId: "a", stage: "active", at: 1, reason: "x" }],
    }).success,
    true,
  );
  assert.equal(
    trainingRequestSchema.safeParse({
      op: "appendRegistryStageRecords",
      records: [{ artifactId: "a", stage: "bogus", at: 1, reason: "x" }],
    }).success,
    false,
  );
  assert.equal(trainingRequestSchema.safeParse({ op: "appendRegistryStageRecords", records: [] }).success, false);
});

test("duplicate drift decision ids are refused and appends never rewrite prior records", async () => {
  const root = await tempRoot();
  const store = new ModelLabLifecycleStoreRows1614_1615(root);
  const decision = driftDecision();
  await store.recordDriftDecision(decision);
  await assert.rejects(() => store.recordDriftDecision(decision), /already recorded/);
  await store.appendStageRecords([{ artifactId: "adapter-1", stage: "active", at: 1, reason: "initial" }]);
  const view = await store.view();
  assert.equal(view.driftDecisions.length, 1);
  assert.deepEqual(view.driftDecisions[0], decision);
  assert.equal(view.stageRecords.length, 1);
});

test("a corrupt lifecycle index fails closed and is never silently overwritten", async () => {
  const root = await tempRoot();
  const indexPath = join(root, "index.json");
  await writeFile(indexPath, "{ not json", "utf8");
  const store = new ModelLabLifecycleStoreRows1614_1615(root);
  await assert.rejects(() => store.view(), /invalid/);
  await assert.rejects(
    () => store.appendStageRecords([{ artifactId: "a", stage: "active", at: 1, reason: "x" }]),
    /invalid/,
  );
  assert.equal(await readFile(indexPath, "utf8"), "{ not json");
});
