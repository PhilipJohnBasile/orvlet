// Per-capability scoreboard of the selected run (specs/post-run-model-scorers.md, "Scoreboard", row 2730): one row per case with the
// mean judge score on a 0-10 scale and how many results had a hard failure (capped at 1).
import { scoreboardFromJudgments } from "@orvlet/shared/assistant-scoreboard";
import type { EvaluationScore } from "@orvlet/shared/evaluation-insights";
import type { EvaluationResult } from "@orvlet/shared/evaluations";

export function EvaluationScoreboard({ results, scores }: { results: ReadonlyArray<Pick<EvaluationResult, "caseName">>; scores: readonly EvaluationScore[] }) {
  const rows = scoreboardFromJudgments(results, scores);
  if (rows.length === 0) return null;
  return (
    <div className="space-y-1" data-testid="evaluation-scoreboard">
      <div className="text-ui-sm font-medium text-foreground">Scoreboard</div>
      <table className="w-full text-ui-sm">
        <thead className="text-left text-foreground-subtle">
          <tr>
            <th className="py-0.5 pr-3 font-normal">Capability</th>
            <th className="py-0.5 pr-3 font-normal">Judged</th>
            <th className="py-0.5 pr-3 font-normal">Mean (0–10)</th>
            <th className="py-0.5 font-normal">Hard failures</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.capability} data-scoreboard-capability={row.capability} className={row.hardFailures > 0 ? "text-warning" : "text-foreground"}>
              <td className="py-0.5 pr-3">{row.capability}</td>
              <td className="py-0.5 pr-3">{row.cases}</td>
              <td className="py-0.5 pr-3">{row.mean.toFixed(1)}</td>
              <td className="py-0.5">{row.hardFailures}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
