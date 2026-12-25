// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2925: the missing four-stage Optimize pipeline orchestrator (specs/one-click-optimize-v830.md).
// Sequences `quantize` -> `drafter` -> `kernel` -> `fine-tune` with bounded time/step budgets, rolls the
// run back to the last good checkpoint when a stage fails, exceeds its budget, regresses quality or
// breaks parity, and emits a structured competitor matrix that never fabricates numbers for comparators
// that were not measured. Pure TypeScript over injected stage executors, so it is hermetic-tested
// without the engine, a model or the network.
import { createHash } from "node:crypto";

export const OPTIMIZE_STAGES = ["quantize", "drafter", "kernel", "fine-tune"] as const;
export type StageId = (typeof OPTIMIZE_STAGES)[number];

export type StageBudget = { kind: "steps" | "millis"; limit: number };

export type StageSpec = { id: StageId; budget: StageBudget };

export type StageResult = {
  id: StageId;
  ok: boolean;
  /** Parity metric after the stage (higher is better); absent when the stage could not be measured. */
  metric?: number;
  /** Steps or millis actually consumed, in the budget's unit. */
  budgetUsed: number;
  /** The artifact (checkpoint/folder) this stage produced. */
  artifact: string;
  error?: string;
};

export type OptimizeStagesDeps = {
  runStage(id: StageId, budget: StageBudget, checkpoint: string): Promise<StageResult>;
  now(): number;
};

export type OptimizeStagesRecord = {
  format: "orvlet.optimize-stages-record";
  stages: StageResult[];
  /** The last good checkpoint; the run's final result after any rollback. */
  checkpoint: string;
  rolledBack: boolean;
  /** The stage whose failure/regression triggered the rollback, when any. */
  rollbackFrom?: StageId;
  matrix: CompetitorRow[];
  at: number;
  attestationDigest: string;
};

export type CompetitorStatus = "run" | "skipped" | "unavailable";

export type CompetitorRow = {
  engine: string;
  status: CompetitorStatus;
  variant?: string;
  /** Present only when status is "run"; never fabricated for skipped/unavailable comparators. */
  score?: number;
  tokensPerSecond?: number;
  note?: string;
};

export const EXTERNAL_BASELINES = ["llama.cpp", "vLLM", "MLC-LLM", "Ollama"] as const;

/**
 * Runs the stages in order. A stage is kept only when it ran, stayed within its budget, met the parity
 * floor and did not regress below the previous good metric; otherwise the run rolls back to the last
 * good checkpoint and stops. The record binds every stage result into a SHA-256 attestation.
 */
export async function runOptimizeStages(
  plan: { stages: readonly StageSpec[]; parity: { baseline: number; tolerance: number } },
  deps: OptimizeStagesDeps,
): Promise<OptimizeStagesRecord> {
  const floor = plan.parity.baseline - plan.parity.tolerance;
  let checkpoint = "original";
  let bestMetric = plan.parity.baseline;
  const stages: StageResult[] = [];
  let rolledBack = false;
  let rollbackFrom: StageId | undefined;
  for (const spec of plan.stages) {
    const result = await deps.runStage(spec.id, spec.budget, checkpoint);
    stages.push(result);
    const withinBudget = result.budgetUsed <= spec.budget.limit;
    const passesParity = result.ok && result.metric !== undefined && result.metric >= floor;
    const noRegression = result.ok && result.metric !== undefined && result.metric >= bestMetric;
    if (!result.ok || !withinBudget || !passesParity || !noRegression) {
      rolledBack = true;
      rollbackFrom = spec.id;
      break;
    }
    checkpoint = result.artifact;
    bestMetric = Math.max(bestMetric, result.metric!);
  }
  const record: Omit<OptimizeStagesRecord, "attestationDigest"> = {
    format: "orvlet.optimize-stages-record",
    stages,
    checkpoint,
    rolledBack,
    ...(rollbackFrom ? { rollbackFrom } : {}),
    matrix: [],
    at: deps.now(),
  };
  return { ...record, attestationDigest: attest(record) };
}

function attest(record: Omit<OptimizeStagesRecord, "attestationDigest">): string {
  return createHash("sha256").update(JSON.stringify({
    format: "orvlet.optimize-stages-attestation",
    version: 1,
    checkpoint: record.checkpoint,
    rolledBack: record.rolledBack,
    rollbackFrom: record.rollbackFrom ?? null,
    stages: record.stages.map((s) => ({ id: s.id, ok: s.ok, metric: s.metric, budgetUsed: s.budgetUsed, artifact: s.artifact })),
  })).digest("hex");
}

/**
 * Builds the competitor comparison. The `orvlet-engine` row is always `run`. An external baseline is
 * `run` only when both its score and throughput were genuinely measured; otherwise it is `skipped` when
 * it was planned for this run and `unavailable` when no local engine/weights can run it. Numbers appear
 * only on `run` rows — never fabricated.
 */
export function buildCompetitorMatrix(args: {
  our: { variant?: string; score?: number; tokensPerSecond?: number };
  externals: ReadonlyArray<{ engine: string; score?: number; tokensPerSecond?: number; planned?: boolean }>;
}): CompetitorRow[] {
  const our: CompetitorRow = {
    engine: "orvlet-engine",
    status: "run",
    ...(args.our.variant ? { variant: args.our.variant } : {}),
    ...(args.our.score !== undefined ? { score: args.our.score } : {}),
    ...(args.our.tokensPerSecond !== undefined ? { tokensPerSecond: args.our.tokensPerSecond } : {}),
  };
  const rows: CompetitorRow[] = [our];
  for (const external of args.externals) {
    const measured = external.score !== undefined && external.tokensPerSecond !== undefined;
    if (measured) {
      rows.push({ engine: external.engine, status: "run", score: external.score, tokensPerSecond: external.tokensPerSecond });
    } else if (external.planned) {
      rows.push({ engine: external.engine, status: "skipped", note: "planned but not run in this version." });
    } else {
      rows.push({ engine: external.engine, status: "unavailable", note: "no local engine or weights to run this comparator." });
    }
  }
  return rows;
}

/** True when a row never carries a number it has no right to (skipped/unavailable rows are empty of metrics). */
export function isHonestCompetitorMatrix(rows: readonly CompetitorRow[]): boolean {
  return rows.every((row) => {
    if (row.status === "run") return row.score !== undefined && row.tokensPerSecond !== undefined;
    return row.score === undefined && row.tokensPerSecond === undefined;
  });
}
