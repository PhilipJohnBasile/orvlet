// One result cell of Settings → Evaluations (specs/evaluations.md): status, duration, tokens, cost,
// the first failure and Open transcript.
import { FileText } from "lucide-react";
import type { EvaluationResult } from "@orvlet/shared/evaluations";
import type { EvaluationScore } from "@orvlet/shared/evaluation-insights";
import { formatCostUsd } from "@orvlet/shared/model-cost";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  formatEvaluationDuration,
  formatJudgeScore,
  type EvaluationTableCell,
} from "@/settings/evaluationsModel.js";

export function EvaluationResultCell({
  cell,
  scores = [],
  onOpenTranscript,
}: {
  cell: EvaluationTableCell;
  /** Judge scores of this result (specs/post-run-model-scorers.md). */
  scores?: readonly EvaluationScore[];
  onOpenTranscript: () => void;
}) {
  const { intl } = useOrvletIntl();
  const result: EvaluationResult = cell.result;
  const passed = result.status === "passed";
  return (
    <div className="min-w-40 space-y-1">
      <div className={passed ? "font-medium text-success" : "font-medium text-warning"}>
        {intl.formatMessage({ id: `agentLayer.evals.status.${result.status}` })}
      </div>
      <div className="text-foreground-subtle">
        {[
          formatEvaluationDuration(result.durationMs),
          result.totalTokens === null
            ? null
            : intl.formatMessage({ id: "agentLayer.evals.tokens" }, { tokens: result.totalTokens }),
          formatCostUsd(result.costUsd ?? undefined),
        ]
          .filter(Boolean)
          .join(" · ")}
      </div>
      {cell.failure ? <div className="line-clamp-3 break-words text-foreground-subtle">{cell.failure}</div> : null}
      {scores.map((score) => (
        <div
          key={score.scorerId}
          className={score.passed === false || score.status === "error" ? "text-warning" : "text-foreground-subtle"}
          title={score.status === "error" ? (score.error ?? undefined) : (score.reasoning ?? undefined)}
          data-evaluation-score={score.scorerName}
        >
          {formatJudgeScore(score)}
          {score.status === "error" && score.error ? (
            <span className="line-clamp-3 block break-words" data-evaluation-score-error="">{score.error}</span>
          ) : null}
        </div>
      ))}
      {result.transcriptPath ? (
        <Button size="sm" variant="ghost" className="h-6 px-1.5" onClick={onOpenTranscript}>
          <FileText className="size-3.5" />
          {intl.formatMessage({ id: "agentLayer.evals.openTranscript" })}
        </Button>
      ) : null}
    </div>
  );
}
