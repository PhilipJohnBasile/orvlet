/**
 * Golden good/bad anchors for a model-judged evaluation (row 2732). Ported from the owner's earlier project's
 * instrument: every run also judges a committed good and a committed bad anchor, and the run fails when the
 * good-minus-bad margin is below a set value, proving the judge can still tell good from bad (golden good 9.75
 * vs golden bad 0.50 against a required margin of 2.0).
 */
export const DEFAULT_ANCHOR_MARGIN = 2;

export interface AnchorScores {
  good: number;
  bad: number;
}

export interface AnchorVerdict {
  passed: boolean;
  margin: number;
  required: number;
  /** One short sentence for the run's report. */
  summary: string;
}

export function judgeAnchors(scores: AnchorScores, requiredMargin = DEFAULT_ANCHOR_MARGIN): AnchorVerdict {
  if (!Number.isFinite(scores.good) || !Number.isFinite(scores.bad)) {
    return { passed: false, margin: Number.NaN, required: requiredMargin, summary: "An anchor was not scored, so the instrument is not proven: the run fails." };
  }
  const margin = Math.round((scores.good - scores.bad) * 1000) / 1000;
  const passed = margin >= requiredMargin;
  return {
    passed,
    margin,
    required: requiredMargin,
    summary: passed
      ? `The judge separates the anchors: good ${scores.good} vs bad ${scores.bad} (margin ${margin}, needs ${requiredMargin}).`
      : `The judge cannot tell the anchors apart: good ${scores.good} vs bad ${scores.bad} (margin ${margin}, needs ${requiredMargin}). Scores from this run are not trusted.`,
  };
}

export interface AnchorRunResult<T> {
  anchors: AnchorVerdict;
  /** The run's own results, returned only when the anchors passed. */
  results: T | null;
}

/**
 * Runs an evaluation together with its two anchors. `scoreAnchor` judges one committed conversation; the
 * evaluation results are withheld when the judge fails the anchor check.
 */
export async function evaluateWithAnchors<T>(
  anchors: { good: string; bad: string },
  scoreAnchor: (conversation: string) => Promise<number>,
  runEvaluation: () => Promise<T>,
  requiredMargin = DEFAULT_ANCHOR_MARGIN,
): Promise<AnchorRunResult<T>> {
  const [good, bad] = await Promise.all([scoreAnchor(anchors.good), scoreAnchor(anchors.bad)]);
  const verdict = judgeAnchors({ good, bad }, requiredMargin);
  return { anchors: verdict, results: verdict.passed ? await runEvaluation() : null };
}
