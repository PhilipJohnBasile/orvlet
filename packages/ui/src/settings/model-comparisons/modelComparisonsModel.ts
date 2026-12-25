import { formatModelDisplayName, formatProviderDisplayName } from "@orvlet/shared";
import type {
  ArenaVerdict,
  ComparisonAnswerView,
  ComparisonTurnView,
  CouncilVerdictView,
  ModelComparisonMode,
} from "@orvlet/shared/model-comparisons";

// Presentation helpers of Settings → Compare models (specs/model-comparisons.md). Pure.

export interface ComparisonModelChoice {
  /** `provider/model`. */
  id: string;
  label: string;
  /** Provider display name for brand-mark fallback when the model name is generic. */
  providerName?: string;
  /** Clean model display name for logo matching. */
  modelName?: string;
  /** The model's reasoning levels, lowest first (the configuration's order). */
  reasoningLevels: readonly string[];
}

export function comparisonModelLabel(model: string, choices: readonly ComparisonModelChoice[]): string {
  const choice = choices.find((candidate) => candidate.id === model);
  if (choice) return choice.label;
  const slash = model.indexOf("/");
  return slash > 0
    ? `${formatProviderDisplayName(model.slice(0, slash))} · ${formatModelDisplayName(model.slice(slash + 1))}`
    : formatModelDisplayName(model);
}

/** The column heading of an answer: its slot in blind mode (with the model once revealed). */
export function answerHeading(answer: ComparisonAnswerView, choices: readonly ComparisonModelChoice[], level?: string | null): string {
  const model = answer.model ? comparisonModelLabel(answer.model, choices) : null;
  const withLevel = model && level ? `${model} (${level})` : model;
  if (answer.slot) return withLevel ? `Response ${answer.slot} · ${withLevel}` : `Response ${answer.slot}`;
  return withLevel ?? "Model";
}

const seconds = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const scoreFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

type Metrics = Pick<ComparisonAnswerView, "durationMs" | "inputTokens" | "outputTokens" | "tokensPerSecond">;

/** "2.4 s · 120 in / 480 out · 200.0 tok/s end-to-end", or null before the numbers are known. */
export function answerMetricsLine(answer: Metrics): string | null {
  const parts: string[] = [];
  if (answer.durationMs !== undefined) parts.push(`${seconds.format(answer.durationMs / 1000)} s`);
  if (answer.inputTokens !== undefined || answer.outputTokens !== undefined) {
    parts.push(
      `${answer.inputTokens !== undefined ? integer.format(answer.inputTokens) : "—"} in / ${answer.outputTokens !== undefined ? integer.format(answer.outputTokens) : "—"} out`,
    );
  }
  if (answer.tokensPerSecond !== undefined) parts.push(`${seconds.format(answer.tokensPerSecond)} tok/s end-to-end`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

// ── Council verdict (specs/model-council.md) ────────────────────────────────

export type CouncilPanelState = "absent" | "pending" | "done" | "error";

/** The verdict panel's state for a turn: absent until a council runs, then its stored status. */
export function councilPanelState(turn: ComparisonTurnView): CouncilPanelState {
  return turn.council?.status ?? "absent";
}

/**
 * Whether the panel offers Run council: the turn has settled with at least two completed answers,
 * and a blind turn has its vote (the verdict names the models). The service checks again.
 */
export function canRunCouncil(turn: ComparisonTurnView, mode: ModelComparisonMode): boolean {
  if (mode === "blind" && !turn.vote) return false;
  if (turn.answers.some((answer) => answer.status === "pending")) return false;
  return turn.answers.filter((answer) => answer.status === "done").length >= 2;
}

/** The chair offered first: the previous chair, else the comparison's first model, else any choice. */
export function defaultChairModel(
  turn: ComparisonTurnView,
  models: readonly string[] | null,
  choices: readonly ComparisonModelChoice[],
): string | null {
  const known = (model: string | undefined) => (model && choices.some((choice) => choice.id === model) ? model : null);
  return known(turn.council?.chairModel) ?? known(models?.[0]) ?? choices[0]?.id ?? null;
}

export interface CouncilScoreLine {
  model: string;
  label: string;
  score: string;
  rationale: string;
}

/** One line per scored model: its display label and the score out of 10. */
export function councilScoreLines(verdict: CouncilVerdictView, choices: readonly ComparisonModelChoice[]): CouncilScoreLine[] {
  return (verdict.scores ?? []).map((entry) => ({
    model: entry.model,
    label: comparisonModelLabel(entry.model, choices),
    score: `${scoreFormat.format(entry.score)} / 10`,
    rationale: entry.rationale,
  }));
}

/** "Chair: Cloud · Big · 2.4 s · … tok/s end-to-end" — the chair and its end-to-end numbers. */
export function councilChairLine(verdict: CouncilVerdictView, choices: readonly ComparisonModelChoice[]): string {
  const metrics = answerMetricsLine(verdict);
  const chair = `Chair: ${comparisonModelLabel(verdict.chairModel, choices)}`;
  return metrics ? `${chair} · ${metrics}` : chair;
}

export const VERDICT_LABELS: Record<ArenaVerdict, string> = {
  a: "A is better",
  b: "B is better",
  tie: "Tie",
  both_bad: "Both are bad",
};

/** Default reasoning level of a newly checked model: the first its configuration lists. */
export function defaultLevelFor(choice: ComparisonModelChoice | undefined): string | null {
  return choice?.reasoningLevels[0] ?? null;
}

/** Whether the chosen models can start a comparison in this mode. */
export function comparisonSelectionProblem(mode: "side-by-side" | "blind", models: readonly string[]): string | null {
  if (mode === "blind") return models.length === 2 ? null : "Choose exactly two models for a blind comparison.";
  if (models.length < 2) return "Choose at least two models.";
  if (models.length > 4) return "Choose at most four models.";
  return null;
}
