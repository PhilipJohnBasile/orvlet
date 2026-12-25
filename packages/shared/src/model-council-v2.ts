// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Council 2.0 pure contracts and PDR prompt distillation (specs/model-council.md):
// - TrajectorySummary + RTV bracket provenance (arXiv:2604.16529)
// - Kish effective sample size telemetry (arXiv:2605.29800)
// - Calibrated Minority Sentinel debate fingerprint & advisory schema (arXiv:2606.29270)
import { z } from "zod";
import {
  COUNCIL_MAX_SEATS,
  comparisonModelIdSchema,
  councilChairStrategySchema,
  type CouncilChairStrategy,
} from "./model-council-config.js";

export const RTV_AUTO_SUGGEST_MIN_SEATS = 4;
export const RTV_AUTO_SUGGEST_MIN_TOTAL_WORDS = 1200;
export const RTV_AUTO_SUGGEST_MIN_MAX_CHARS = 2400;
export const COUNCIL_TRAJECTORY_HYPOTHESIS_MAX = 1000;
export const COUNCIL_TRAJECTORY_ITEM_MAX = 400;
export const COUNCIL_TRAJECTORY_REF_MAX = 240;
export const COUNCIL_BRACKET_RATIONALE_MAX = 500;

export const councilTrajectorySummarySchema = z
  .object({
    seatId: z.string().min(1).max(64),
    modelId: comparisonModelIdSchema,
    coreHypothesis: z.string().max(COUNCIL_TRAJECTORY_HYPOTHESIS_MAX),
    keyClaims: z.array(z.string().max(COUNCIL_TRAJECTORY_ITEM_MAX)).max(8),
    evidenceRefs: z.array(z.string().max(COUNCIL_TRAJECTORY_REF_MAX)).max(16),
    unresolvedRisks: z.array(z.string().max(COUNCIL_TRAJECTORY_ITEM_MAX)).max(8),
    confidence: z.number().min(0).max(1),
    wordCount: z.number().int().nonnegative(),
  })
  .strict();
export type CouncilTrajectorySummary = z.infer<typeof councilTrajectorySummarySchema>;

export const councilBracketMatchSchema = z
  .object({
    matchId: z.string().min(1).max(64),
    entrantSeatIds: z.array(z.string().min(1).max(64)).min(2).max(3),
    winnerSeatId: z.string().min(1).max(64),
    rationale: z.string().max(COUNCIL_BRACKET_RATIONALE_MAX),
    carriedForwardRisks: z.array(z.string().max(COUNCIL_TRAJECTORY_ITEM_MAX)).max(6),
  })
  .strict();
export type CouncilBracketMatch = z.infer<typeof councilBracketMatchSchema>;

export const councilBracketRoundSchema = z
  .object({
    roundIndex: z.number().int().min(1),
    matches: z.array(councilBracketMatchSchema).min(1).max(COUNCIL_MAX_SEATS),
    advancingSeatIds: z.array(z.string().min(1).max(64)).min(1).max(COUNCIL_MAX_SEATS),
  })
  .strict();
export type CouncilBracketRound = z.infer<typeof councilBracketRoundSchema>;

export const councilTelemetrySchema = z
  .object({
    seatCount: z.number().int().min(1).max(COUNCIL_MAX_SEATS),
    meanPairwiseCorrelation: z.number().min(-1).max(1),
    effectiveVotes: z.number().min(1).max(COUNCIL_MAX_SEATS),
    familyDiversityCount: z.number().int().min(1).max(COUNCIL_MAX_SEATS),
    pairwiseCorrelationMatrix: z
      .array(z.array(z.number().min(-1).max(1)).max(COUNCIL_MAX_SEATS))
      .max(COUNCIL_MAX_SEATS)
      .optional(),
    chairStrategy: councilChairStrategySchema,
    suggestedRtvBracket: z.boolean().optional(),
  })
  .strict();
export type CouncilTelemetry = z.infer<typeof councilTelemetrySchema>;

export const councilDebateFingerprintSchema = z
  .object({
    verdictEntropy: z.number().min(0).max(1),
    minoritySpecificityRatio: z.number().nonnegative(),
    majorityHomogeneity: z.number().min(0).max(1),
    dissenterEvidenceDensity: z.number().min(0).max(1),
    selfCorrectionSignals: z.number().min(0).max(1),
  })
  .strict();
export type CouncilDebateFingerprint = z.infer<typeof councilDebateFingerprintSchema>;

export const councilMinoritySentinelSchema = z
  .object({
    status: z.enum(["aligned", "majority-supported", "inspect-minority"]),
    overrideConfidence: z.number().min(0).max(1),
    rationaleFactors: z.array(z.string().max(300)).max(6),
    advisoryOnly: z.literal(true),
    minoritySeatIds: z.array(z.string().min(1).max(64)).max(COUNCIL_MAX_SEATS).optional(),
    fingerprint: councilDebateFingerprintSchema.optional(),
  })
  .strict();
export type CouncilMinoritySentinel = z.infer<typeof councilMinoritySentinelSchema>;

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/u).length;
}

/**
 * Recommends Recursive Tournament Voting (`rtv-bracket`) when at least 4 delegates completed
 * and their combined or peak output is long enough that single-pass chair synthesis risks
 * position or length dilution (arXiv:2604.16529).
 */
export function shouldSuggestRtvBracket(
  answers: ReadonlyArray<{ status: string; text: string }>,
): boolean {
  const completed = answers.filter((answer) => answer.status === "done");
  if (completed.length < RTV_AUTO_SUGGEST_MIN_SEATS) return false;
  let totalWords = 0;
  let maxChars = 0;
  for (const answer of completed) {
    totalWords += countWords(answer.text);
    if (answer.text.length > maxChars) maxChars = answer.text.length;
  }
  return totalWords >= RTV_AUTO_SUGGEST_MIN_TOTAL_WORDS || maxChars >= RTV_AUTO_SUGGEST_MIN_MAX_CHARS;
}

export interface PdrRefinePromptInput {
  prompt?: string;
  recommendation?: string;
  consensus?: string;
  disagreements?: readonly string[];
  dissenterHighlights?: readonly string[];
  trajectorySummaries?: readonly CouncilTrajectorySummary[];
  bracketRounds?: readonly CouncilBracketRound[];
  minoritySentinel?: CouncilMinoritySentinel;
  telemetry?: CouncilTelemetry;
  chairStrategy?: CouncilChairStrategy;
}

function dedupeItems(items: readonly string[], limit: number): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
    if (result.length >= limit) break;
  }
  return result;
}

/**
 * Parallel-Distill-Refine (PDR, arXiv:2604.16529): distills the winning hypothesis, verified
 * agreements, and unresolved dissenting risks from a council verdict into a clean next-round
 * refinement prompt without leaking delegate identities or numeric scores.
 */
export function buildPdrRefinePrompt(input: PdrRefinePromptInput): string {
  const championSeatId = input.bracketRounds?.at(-1)?.advancingSeatIds[0];
  const championSummary = championSeatId
    ? input.trajectorySummaries?.find((summary) => summary.seatId === championSeatId)
    : undefined;

  const winningHypothesis =
    input.recommendation?.trim() ||
    championSummary?.coreHypothesis?.trim() ||
    "Synthesize the strongest verified recommendation from the prior round.";

  const agreements = dedupeItems(
    [
      ...(input.consensus?.trim() ? [input.consensus.trim()] : []),
      ...(championSummary?.keyClaims ?? []),
    ],
    6,
  );

  const carriedRisks =
    input.bracketRounds?.flatMap((round) =>
      round.matches.flatMap((match) => match.carriedForwardRisks),
    ) ?? [];
  const trajectoryRisks =
    input.trajectorySummaries?.flatMap((summary) => summary.unresolvedRisks) ?? [];
  const unresolvedRisks = dedupeItems(
    [
      ...(input.disagreements ?? []),
      ...(input.dissenterHighlights ?? []),
      ...carriedRisks,
      ...trajectoryRisks,
    ],
    8,
  );

  const sections: string[] = [
    "Refine the candidate below using the distilled findings from the previous independent review round.",
  ];

  if (input.prompt?.trim()) {
    sections.push(`Original candidate:\n${input.prompt.trim()}`);
  }

  sections.push(`Winning hypothesis to build on:\n${winningHypothesis}`);

  if (agreements.length > 0) {
    sections.push(`Verified agreements to preserve:\n${agreements.map((item) => `- ${item}`).join("\n")}`);
  }

  if (unresolvedRisks.length > 0) {
    sections.push(
      `Unresolved risks and dissenting concerns to address:\n${unresolvedRisks.map((item) => `- ${item}`).join("\n")}`,
    );
  }

  if (input.minoritySentinel?.status === "inspect-minority") {
    const factors = dedupeItems(input.minoritySentinel.rationaleFactors, 4);
    sections.push(
      [
        "Advisory minority check:",
        "A minority critique carried concrete counter-evidence relative to the majority. Verify and explicitly resolve its claims before finalizing.",
        ...factors.map((factor) => `- ${factor}`),
      ].join("\n"),
    );
  }

  sections.push(
    "Instructions:\nProduce an updated, self-contained candidate that preserves the verified agreements, directly resolves each open risk with concrete evidence or explicit trade-offs, and states any remaining assumptions.",
  );

  return sections.join("\n\n");
}
