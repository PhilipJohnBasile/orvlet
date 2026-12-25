// Text of the completion model comparison (row 1716; specs/inline-completion-comparison.md). Pure.
import type { FimComparisonResults, FimInterval } from "@orvlet/shared";

const BIN_LABELS: Record<string, string> = {
  "8_token_ish": "~8 tokens",
  "16_token_ish": "~16 tokens",
  "32_token_ish": "~32 tokens",
  "64_token_ish": "~64 tokens",
};

export function fimModelKey(model: { providerId: string; modelId: string }): string {
  return `${model.providerId}/${model.modelId}`;
}

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;

/** "42.0% (35.0–49.0%)" */
export function fimIntervalText(interval: FimInterval): string {
  return `${percent(interval.estimate)} (${percent(interval.low)}–${percent(interval.high)})`;
}

export function fimComparisonRows(results: FimComparisonResults): Array<{ model: string; cells: Array<{ label: string; text: string }> }> {
  return results.models.map((score) => ({
    model: score.model.modelId,
    cells: [
      ...Object.entries(score.bins).map(([bin, value]) => ({ label: BIN_LABELS[bin] ?? bin, text: `${fimIntervalText(value)} · ${value.exact}/${value.holes}` })),
      { label: "All lengths", text: fimIntervalText(score.overall) },
      { label: "Failed", text: String(score.failedRequests) },
    ],
  }));
}

export function fimDecisionText(results: FimComparisonResults): string {
  return results.decision.changed
    ? `Registered decision: use ${results.decision.adopt.modelId}. ${results.decision.reason}`
    : `Registered decision: keep ${results.decision.adopt.modelId}. ${results.decision.reason}`;
}
