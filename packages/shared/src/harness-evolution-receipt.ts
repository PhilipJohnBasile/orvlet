/**
 * Evolution run receipt (row 1596, specs/predictive-router-and-harness-rows1594-1596.md,
 * "Live evolution consumer"): the persisted round history for one consumer run. Pure schema
 * and canonical form only; the node store layer owns hashing and file I/O. Receipts carry
 * ids, numbers and hashes only — never model output text.
 */
import { z } from "zod";
import type { HarnessEvolvableCandidate } from "./harness-evolution.js";
import type { HarnessTaskSet } from "./harness-optimizer.js";
import { canonicalJson } from "./qualification-receipt.js";
import {
  harnessDiffReviewSchema,
  harnessOutcomeSourceSchema,
  type HarnessConsumerRun,
  type HarnessOutcomeSource,
} from "./harness-evolution-consumer.js";

// ── Evolution receipt ──

const evaluationSchema = z
  .object({
    success: z.number(),
    meanLatencyMs: z.number(),
    meanCostUsd: z.number(),
    evaluatedTasks: z.number().int().nonnegative(),
  })
  .strict();

export const harnessEvolutionReceiptSchema = z
  .object({
    schemaVersion: z.literal(1),
    kind: z.literal("harness-evolution"),
    runId: z.string().trim().min(1).max(200),
    outcomeSource: harnessOutcomeSourceSchema,
    /** Endpoint and model identifiers; never credentials. */
    endpoint: z.string().max(500),
    modelId: z.string().trim().min(1).max(400),
    /**
     * How the harness text reached the model: as the request system prompt, or prefixed to the
     * task prompt (for local models whose template drops system prompts). Absent on older runs,
     * which used the system prompt.
     */
    harnessDelivery: z.enum(["system", "prompt-prefix"]).optional(),
    seed: z.string().max(200),
    sets: z
      .object({
        practice: z.array(z.string().max(200)).max(200),
        exam: z.array(z.string().max(200)).max(200),
        train: z.array(z.string().max(200)).max(200),
        validation: z.array(z.string().max(200)).max(200),
      })
      .strict(),
    incumbentId: z.string().max(400),
    winnerId: z.string().max(400).nullable(),
    validationRejected: z.boolean(),
    rejectionReasons: z.array(z.string().max(500)).max(16),
    validation: z
      .object({ best: evaluationSchema.optional(), incumbent: evaluationSchema.optional() })
      .strict(),
    promotion: z
      .object({
        decision: z.enum(["promote", "reject", "needs-exam"]),
        reasons: z.array(z.string().max(500)).max(16),
      })
      .strict()
      .optional(),
    promoted: z.boolean(),
    /** Held-out Exam evaluations recorded when the Exam gate ran (inputs for a later review). */
    exam: z.object({ winner: evaluationSchema, incumbent: evaluationSchema }).strict().optional(),
    /**
     * The winner's versioned harness artifact (system-prompt text and generation params), so a
     * later diff review can apply exactly what was evaluated. Harness text, never model output.
     */
    incumbentArtifact: z
      .object({
        candidateId: z.string().trim().min(1).max(400),
        text: z.string().max(40_000),
        params: z.record(z.string(), z.number()),
      })
      .strict()
      .optional(),
    winnerArtifact: z
      .object({
        candidateId: z.string().trim().min(1).max(400),
        text: z.string().max(40_000),
        params: z.record(z.string(), z.number()),
      })
      .strict()
      .optional(),
    stoppedReason: z.enum(["max-rounds", "no-new-candidates", "no-candidates"]),
    rounds: z
      .array(
        z
          .object({
            round: z.number().int().nonnegative(),
            populationIds: z.array(z.string().max(400)).max(64),
            parentIds: z.array(z.string().max(400)).max(64),
          })
          .strict(),
      )
      .max(16),
    lineage: z
      .array(
        z
          .object({
            candidateId: z.string().max(400),
            parentId: z.string().max(400).nullable(),
            round: z.number().int().nonnegative(),
            seed: z.string().max(400).nullable(),
            appliedHunkIds: z.array(z.string().max(400)).max(64),
            paramDeltas: z.record(z.string(), z.number()),
            practiceSuccess: z.number().optional(),
          })
          .strict(),
      )
      .max(512),
    diffReviews: z.array(harnessDiffReviewSchema).max(512),
    seedTraces: z
      .array(
        z
          .object({
            id: z.string().max(200),
            taskId: z.string().max(200),
            split: z.enum(["practice", "exam"]),
            outcome: z.enum(["pass", "fail", "error"]),
            failureKind: z.string().max(200).optional(),
          })
          .strict(),
      )
      .max(512),
    outcomeCounts: z
      .object({
        total: z.number().int().nonnegative(),
        passed: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
      })
      .strict(),
    /** `sha256:<hex>` over the canonical JSON of this receipt without this field. */
    contentHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  })
  .strict();
export type HarnessEvolutionReceipt = z.infer<typeof harnessEvolutionReceiptSchema>;
export type HarnessEvolutionReceiptWithoutHash = Omit<HarnessEvolutionReceipt, "contentHash">;

/** Canonical form of an evolution receipt with the hash field removed (the hash input). */
export function canonicalHarnessEvolutionReceiptJson(
  receipt: HarnessEvolutionReceipt | HarnessEvolutionReceiptWithoutHash,
): string {
  const { contentHash: _contentHash, ...withoutHash } = receipt as HarnessEvolutionReceipt;
  return canonicalJson(withoutHash);
}

/** Builds the (hashless) receipt body for one consumer run; the store layer adds the hash. */
export function buildHarnessEvolutionReceiptBody(input: {
  runId: string;
  outcomeSource: HarnessOutcomeSource;
  endpoint: string;
  modelId: string;
  harnessDelivery?: "system" | "prompt-prefix";
  seed: string | number;
  sets: HarnessTaskSet;
  run: HarnessConsumerRun;
  /** The incumbent artifact, recorded so a later review can diff the winner against it. */
  incumbent?: HarnessEvolvableCandidate;
}): HarnessEvolutionReceiptWithoutHash {
  const { run } = input;
  const passed = run.outcomes.filter((outcome) => outcome.pass).length;
  return {
    schemaVersion: 1,
    kind: "harness-evolution",
    runId: input.runId,
    outcomeSource: input.outcomeSource,
    endpoint: input.endpoint,
    modelId: input.modelId,
    ...(input.harnessDelivery ? { harnessDelivery: input.harnessDelivery } : {}),
    seed: String(input.seed),
    sets: {
      practice: [...input.sets.practice],
      exam: [...input.sets.exam],
      train: run.split.train,
      validation: run.split.validation,
    },
    incumbentId: run.result.lineage[0]?.candidateId ?? "",
    winnerId: run.winner?.candidate.id ?? null,
    validationRejected: run.validationRejected,
    rejectionReasons: run.rejectionReasons,
    validation: {
      ...(run.result.validation.best ? { best: run.result.validation.best } : {}),
      ...(run.result.validation.incumbent ? { incumbent: run.result.validation.incumbent } : {}),
    },
    ...(run.result.promotion ? { promotion: run.result.promotion } : {}),
    promoted: run.result.promoted,
    ...(run.exam ? { exam: run.exam } : {}),
    ...(input.incumbent
      ? {
          incumbentArtifact: {
            candidateId: input.incumbent.id,
            text: input.incumbent.text,
            params: { ...input.incumbent.params },
          },
        }
      : {}),
    ...(run.winner
      ? {
          winnerArtifact: {
            candidateId: run.winner.candidate.id,
            text: run.winner.candidate.text,
            params: { ...run.winner.candidate.params },
          },
        }
      : {}),
    stoppedReason: run.result.stoppedReason,
    rounds: run.result.rounds,
    lineage: run.result.lineage,
    diffReviews: run.diffReviews,
    seedTraces: run.seedTraces,
    outcomeCounts: {
      total: run.outcomes.length,
      passed,
      failed: run.outcomes.length - passed,
    },
  };
}
