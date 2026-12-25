// Suggest the right AI for the next turn (specs/multi-ai-chat.md, row 3233). Covers every AI a task can use,
// external agents included. It only ranks and explains: it never switches, and the user can turn it off.
import type { AiAttribution } from "./ai-participants.js";

export interface AiSuggestionOutcomes {
  /** Runs of this AI on this Mac for this task type. */
  samples: number;
  successes: number;
  meanLatencyMs?: number;
  /** Known mean cost per run in USD; undefined means unknown, which is never treated as free. */
  meanCostUsd?: number;
}

export interface AiSuggestionCandidate {
  ai: AiAttribution;
  outcomes?: AiSuggestionOutcomes;
  /** Local models only: whether memory admission says the model fits right now. */
  localFit?: "fits" | "tight" | "does-not-fit";
  /** The AI cannot take this turn (offline, restricted profile, not signed in). */
  unavailableReason?: string;
}

export interface AiSuggestionInput {
  enabled: boolean;
  taskType: string;
  currentAiId: string;
  candidates: readonly AiSuggestionCandidate[];
  /** Fewer samples than this means the history is too thin to recommend a different AI. */
  minSamples?: number;
}

export type AiSuggestion =
  | { state: "off" }
  | { state: "none"; reason: string }
  | { state: "suggest"; aiId: string; title: string; reason: string; switchesAutomatically: false };

/** The per-task switch (a session entry); suggestions are on unless the user turned them off. */
export const AI_SUGGESTIONS_ENTRY_TYPE = "ai_suggestions";

const DEFAULT_MIN_SAMPLES = 3;

export function suggestAi(input: AiSuggestionInput): AiSuggestion {
  if (!input.enabled) return { state: "off" };
  const minSamples = input.minSamples ?? DEFAULT_MIN_SAMPLES;
  const usable = input.candidates.filter(
    (candidate) => !candidate.unavailableReason && candidate.localFit !== "does-not-fit",
  );
  const scored = usable
    .map((candidate) => {
      const outcomes = candidate.outcomes;
      if (!outcomes || outcomes.samples < minSamples) return undefined;
      const rate = outcomes.successes / outcomes.samples;
      const speed = outcomes.meanLatencyMs === undefined ? 0 : -outcomes.meanLatencyMs / 600_000;
      const cost = outcomes.meanCostUsd === undefined ? 0 : -Math.min(outcomes.meanCostUsd, 5) / 50;
      const fit = candidate.localFit === "tight" ? -0.1 : 0;
      return { candidate, outcomes, rate, score: rate + speed + cost + fit };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
    .sort((left, right) => right.score - left.score);
  const best = scored[0];
  if (!best) return { state: "none", reason: `Not enough past ${input.taskType} runs on this Mac to suggest an AI yet.` };
  if (best.candidate.ai.id === input.currentAiId)
    return { state: "none", reason: `${best.candidate.ai.title} is already the best fit for ${input.taskType} from past runs.` };
  const current = scored.find((entry) => entry.candidate.ai.id === input.currentAiId);
  if (current && best.score - current.score < 0.1)
    return { state: "none", reason: `No clear difference from ${current.candidate.ai.title} for ${input.taskType}.` };
  const parts = [`${best.outcomes.successes} of ${best.outcomes.samples} past ${input.taskType} runs succeeded`];
  if (best.outcomes.meanLatencyMs !== undefined) parts.push(`${(best.outcomes.meanLatencyMs / 1000).toFixed(0)}s average`);
  parts.push(best.outcomes.meanCostUsd === undefined ? "cost unknown" : `$${best.outcomes.meanCostUsd.toFixed(2)} average`);
  if (best.candidate.localFit === "fits") parts.push("fits in memory now");
  if (best.candidate.localFit === "tight") parts.push("a tight fit in memory");
  // The runner-up shows why it did not win (cost, speed, a worse record), so the choice can be checked.
  const runnerUp = scored.find((entry) => entry !== best && entry.candidate.ai.id !== input.currentAiId);
  if (runnerUp) {
    const cost = runnerUp.outcomes.meanCostUsd === undefined ? "cost unknown" : `$${runnerUp.outcomes.meanCostUsd.toFixed(2)} average`;
    parts.push(`ahead of ${runnerUp.candidate.ai.title} (${runnerUp.outcomes.successes} of ${runnerUp.outcomes.samples}, ${cost})`);
  }
  const tooLarge = input.candidates.filter((candidate) => candidate.localFit === "does-not-fit" && !candidate.unavailableReason);
  if (tooLarge.length > 0) parts.push(`not suggested, it does not fit this Mac: ${tooLarge.map((candidate) => candidate.ai.title).join(", ")}`);
  if (current) parts.push(`${current.candidate.ai.title}: ${current.outcomes.successes} of ${current.outcomes.samples}`);
  return {
    state: "suggest",
    aiId: best.candidate.ai.id,
    title: best.candidate.ai.title,
    reason: `${parts.join("; ")}.`,
    switchesAutomatically: false,
  };
}
