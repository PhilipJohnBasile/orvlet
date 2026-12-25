/**
 * Diff review before promotion (row 1596, specs/predictive-router-and-harness-rows1594-1596.md,
 * "Diff review and promotion after the run"): a finished evolution run is reviewed as a
 * separate step. The reviewer sees the cumulative diff of the winner against the incumbent and
 * records a decision bound to that run's content hash, the winner's id and the SHA-256 of the
 * exact diff shown; only then does the existing promotion gate run with `reviewed` set from
 * that decision. Pure: hashing is injected, nothing here writes files or promotes by itself.
 */
import { z } from "zod";
import type { HarnessEvolvableCandidate } from "./harness-evolution.js";
import type { HarnessEvolutionReceipt } from "./harness-evolution-receipt.js";
import { harnessPromotionGate, type HarnessPromotionVerdict } from "./harness-optimizer.js";

export const harnessReviewDecisionSchema = z
  .object({
    schemaVersion: z.literal(1),
    kind: z.literal("harness-review-decision"),
    runId: z.string().trim().min(1).max(200),
    /** The evolution receipt's content hash the reviewer looked at. */
    runContentHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
    candidateId: z.string().trim().min(1).max(400),
    /** SHA-256 (hex) of the exact cumulative diff text shown to the reviewer. */
    diffSha256: z.string().regex(/^[0-9a-f]{64}$/u),
    decision: z.enum(["approve", "reject"]),
    /** Who decided, as the reviewer states it; never derived or invented by tooling. */
    reviewer: z.string().trim().min(1).max(300),
    note: z.string().max(2_000).optional(),
    decidedAt: z.string().datetime(),
    contentHash: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  })
  .strict();
export type HarnessReviewDecision = z.infer<typeof harnessReviewDecisionSchema>;

/** The text the reviewer sees: incumbent → winner text (unified) and params, one document. */
export function harnessCumulativeReviewDiff(receipt: HarnessEvolutionReceipt): string | undefined {
  const incumbent = receipt.incumbentArtifact;
  const winner = receipt.winnerArtifact;
  if (!incumbent || !winner) return undefined;
  const before = incumbent.text.split("\n");
  const after = winner.text.split("\n");
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  )
    suffix++;
  const removed = before.slice(prefix, before.length - suffix);
  const added = after.slice(prefix, after.length - suffix);
  const parts: string[] = [];
  if (removed.length > 0 || added.length > 0) {
    parts.push(
      `--- a/${incumbent.candidateId}\n+++ b/${winner.candidateId}\n@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@\n${[
        ...removed.map((line) => `-${line}`),
        ...added.map((line) => `+${line}`),
      ].join("\n")}\n`,
    );
  }
  const keys = [...new Set([...Object.keys(incumbent.params), ...Object.keys(winner.params)])].sort();
  const changed = keys.filter((key) => incumbent.params[key] !== winner.params[key]);
  if (changed.length > 0) {
    parts.push(
      `--- a/params\n+++ b/params\n${changed
        .flatMap((key) => [`-${key}=${incumbent.params[key] ?? 0}`, `+${key}=${winner.params[key] ?? 0}`])
        .join("\n")}\n`,
    );
  }
  return parts.join("");
}

export interface HarnessReviewOutcome {
  verdict: HarnessPromotionVerdict;
  /** The candidate to apply when the verdict is `promote`. */
  candidate?: HarnessEvolvableCandidate;
}

/**
 * Re-runs the existing promotion gate for a reviewed run. Refuses (never promotes) when the
 * decision is for another run, another candidate or another diff than the one recorded, when
 * the winner was rejected on validation, or when Exam evidence is missing.
 */
export function harnessReviewVerdict(input: {
  receipt: HarnessEvolutionReceipt;
  decision: HarnessReviewDecision;
  sha256Hex: (text: string) => string;
  maxRegression?: number;
  maxMeanLatencyMs?: number;
  maxMeanCostUsd?: number;
}): HarnessReviewOutcome {
  const { receipt, decision } = input;
  const refuse = (reason: string): HarnessReviewOutcome => ({ verdict: { decision: "reject", reasons: [reason] } });
  if (decision.runId !== receipt.runId || decision.runContentHash !== receipt.contentHash)
    return refuse("The review decision is for a different evolution run.");
  if (!receipt.winnerArtifact || receipt.winnerId === null)
    return refuse("The run has no winner to review.");
  if (decision.candidateId !== receipt.winnerArtifact.candidateId)
    return refuse("The review decision names a different candidate than the run's winner.");
  if (receipt.validationRejected)
    return refuse("The winner regressed on validation and is never offered for promotion.");
  const diff = harnessCumulativeReviewDiff(receipt);
  if (diff === undefined) return refuse("The run did not record the incumbent and winner artifacts.");
  if (input.sha256Hex(diff) !== decision.diffSha256)
    return refuse("The review decision was made on a different diff than the one recorded.");
  const candidate: HarnessEvolvableCandidate = {
    id: receipt.winnerArtifact.candidateId,
    version: receipt.runId,
    text: receipt.winnerArtifact.text,
    params: { ...receipt.winnerArtifact.params },
    ...(diff ? { diff } : {}),
  };
  const verdict = harnessPromotionGate({
    candidate,
    sets: { practice: receipt.sets.practice, exam: receipt.sets.exam },
    ...(receipt.exam ? { candidateExam: receipt.exam.winner, incumbentExam: receipt.exam.incumbent } : {}),
    ...(input.maxRegression !== undefined ? { maxRegression: input.maxRegression } : {}),
    ...(input.maxMeanLatencyMs !== undefined ? { maxMeanLatencyMs: input.maxMeanLatencyMs } : {}),
    ...(input.maxMeanCostUsd !== undefined ? { maxMeanCostUsd: input.maxMeanCostUsd } : {}),
    reviewed: decision.decision === "approve",
  });
  return { verdict, ...(verdict.decision === "promote" ? { candidate } : {}) };
}
