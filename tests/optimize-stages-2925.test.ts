// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2925: hermetic tests for the four-stage Optimize orchestrator (pure, no engine/model/network).
// Run with: node --test tests/optimize-stages-2925.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  OPTIMIZE_STAGES,
  buildCompetitorMatrix,
  isHonestCompetitorMatrix,
  runOptimizeStages,
  type OptimizeStagesDeps,
  type StageBudget,
  type StageResult,
} from "../packages/desktop/src/main/training/optimizeStagesRow2925.ts";

const plan = {
  stages: OPTIMIZE_STAGES.map((id) => ({ id, budget: { kind: "steps", limit: 100 } as StageBudget })),
  parity: { baseline: 80, tolerance: 5 },
};

function fakeDeps(results: Record<string, StageResult>): OptimizeStagesDeps {
  const calls: Array<{ id: string; checkpoint: string }> = [];
  return {
    async runStage(id, budget, checkpoint) {
      calls.push({ id, checkpoint });
      const result = results[id];
      return { budgetUsed: budget.kind === "steps" ? 50 : 1, ...result, id };
    },
    now: () => 1_700_000_000_000,
  };
}

const ok = (artifact: string, metric = 90): StageResult => ({ id: "quantize", ok: true, metric, budgetUsed: 50, artifact });

test("a clean four-stage run keeps every stage and ends on fine-tune", async () => {
  const deps = fakeDeps({
    quantize: ok("model-q", 85),
    drafter: ok("model-q-d", 88),
    kernel: ok("model-q-d-k", 91),
    "fine-tune": ok("model-q-d-k-f", 93),
  });
  const record = await runOptimizeStages(plan, deps);
  assert.equal(record.rolledBack, false);
  assert.equal(record.rollbackFrom, undefined);
  assert.equal(record.checkpoint, "model-q-d-k-f");
  assert.equal(record.stages.length, 4);
  assert.deepEqual(record.stages.map((s) => s.id), OPTIMIZE_STAGES);
  assert.equal(record.attestationDigest.length, 64);
});

test("a stage that regresses quality rolls the run back to the previous checkpoint", async () => {
  const record = await runOptimizeStages(plan, fakeDeps({
    quantize: ok("model-q", 85),
    drafter: ok("model-q-d", 88),
    kernel: ok("model-q-d-k", 80), // regressed below the drafter's 88
    "fine-tune": ok("never", 99),
  }));
  assert.equal(record.rolledBack, true);
  assert.equal(record.rollbackFrom, "kernel");
  assert.equal(record.checkpoint, "model-q-d");
  assert.equal(record.stages.length, 3); // fine-tune never ran
});

test("a stage that fails parity is rolled back", async () => {
  const record = await runOptimizeStages(plan, fakeDeps({
    quantize: ok("model-q", 85),
    drafter: ok("model-q-d", 88),
    kernel: { id: "kernel", ok: true, metric: 74, budgetUsed: 50, artifact: "model-q-d-k" }, // below baseline 80 - tolerance 5
    "fine-tune": ok("never", 99),
  }));
  assert.equal(record.rolledBack, true);
  assert.equal(record.rollbackFrom, "kernel");
  assert.equal(record.checkpoint, "model-q-d");
});

test("a failed stage is rolled back", async () => {
  const record = await runOptimizeStages(plan, fakeDeps({
    quantize: ok("model-q", 85),
    drafter: { id: "drafter", ok: false, budgetUsed: 50, artifact: "model-q-d", error: "distillation diverged" },
    kernel: ok("never", 99),
    "fine-tune": ok("never", 99),
  }));
  assert.equal(record.rolledBack, true);
  assert.equal(record.rollbackFrom, "drafter");
  assert.equal(record.checkpoint, "model-q");
  assert.equal(record.stages[1].error, "distillation diverged");
});

test("a stage that exceeds its budget is rolled back", async () => {
  const record = await runOptimizeStages(plan, fakeDeps({
    quantize: ok("model-q", 85),
    drafter: { id: "drafter", ok: true, metric: 90, budgetUsed: 500, artifact: "model-q-d" },
    kernel: ok("never", 99),
    "fine-tune": ok("never", 99),
  }));
  assert.equal(record.rolledBack, true);
  assert.equal(record.rollbackFrom, "drafter");
  assert.equal(record.checkpoint, "model-q");
});

test("the competitor matrix marks unrun comparators honestly and never fabricates", () => {
  const matrix = buildCompetitorMatrix({
    our: { variant: "oq4", score: 30, tokensPerSecond: 120.5 },
    externals: [
      { engine: "llama.cpp", score: 29, tokensPerSecond: 95 }, // genuinely measured
      { engine: "vLLM", planned: true },                        // planned but not run
      { engine: "MLC-LLM" },                                     // no local engine
      { engine: "Ollama", score: 31 },                           // score only -> incomplete, treated as unmeasured
    ],
  });
  assert.equal(matrix.length, 5);
  const byEngine = Object.fromEntries(matrix.map((row) => [row.engine, row]));
  assert.equal(byEngine["orvlet-engine"].status, "run");
  assert.equal(byEngine["orvlet-engine"].score, 30);
  assert.equal(byEngine["llama.cpp"].status, "run");
  assert.equal(byEngine["vLLM"].status, "skipped");
  assert.equal(byEngine["MLC-LLM"].status, "unavailable");
  assert.equal(byEngine["Ollama"].status, "unavailable"); // a lone score is not a measurement
  assert.equal(isHonestCompetitorMatrix(matrix), true);
  // Skipped/unavailable rows carry no numbers.
  assert.equal(byEngine["vLLM"].score, undefined);
  assert.equal(byEngine["Ollama"].tokensPerSecond, undefined);
});

test("a dishonest matrix with numbers on a skipped row is refused", () => {
  const dishonest = [{ engine: "orvlet-engine", status: "run", score: 30, tokensPerSecond: 120 }, { engine: "vLLM", status: "skipped", score: 28 }];
  assert.equal(isHonestCompetitorMatrix(dishonest), false);
});
