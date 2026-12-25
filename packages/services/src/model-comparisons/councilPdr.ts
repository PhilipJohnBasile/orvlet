// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Parallel-Distill-Refine (PDR, arXiv:2604.16529) handoff helpers for Council 2.0.
import {
  buildPdrRefinePrompt,
  type ComparisonTurnView,
  type PdrRefinePromptInput,
} from "@orvlet/shared/model-comparisons";

export { buildPdrRefinePrompt, type PdrRefinePromptInput };

/** Builds a PDR next-round refinement prompt directly from a completed Council turn view. */
export function buildPdrRefinePromptFromTurn(turn: Pick<ComparisonTurnView, "prompt" | "council">): string {
  const verdict = turn.council;
  return buildPdrRefinePrompt({
    prompt: turn.prompt,
    recommendation: verdict?.recommendation,
    consensus: verdict?.consensus,
    disagreements: verdict?.disagreements,
    dissenterHighlights: verdict?.dissenterHighlights,
    trajectorySummaries: verdict?.trajectorySummaries,
    bracketRounds: verdict?.bracketRounds,
    minoritySentinel: verdict?.minoritySentinel,
    telemetry: verdict?.telemetry,
    chairStrategy: verdict?.chairStrategy,
  });
}
