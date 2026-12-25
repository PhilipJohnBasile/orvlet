// The results table of Settings → Evaluations (specs/evaluations.md): one row per case, one column
// per model, with each result's judge scores (specs/post-run-model-scorers.md).
import type { EvaluationScore } from "@orvlet/shared/evaluation-insights";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { EvaluationResultCell as ResultCell } from "@/settings/EvaluationResultCell.js";
import type { EvaluationTable, EvaluationTableCell } from "@/settings/evaluationsModel.js";

export function EvaluationResultsTable({
  table,
  running,
  scores,
  onOpenTranscript: openTranscript,
}: {
  table: EvaluationTable;
  running: boolean;
  scores: readonly EvaluationScore[];
  onOpenTranscript: (cell: EvaluationTableCell) => void;
}) {
  const { intl } = useOrvletIntl();
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-ui-sm" data-testid="evaluations-table">
        <thead>
          <tr>
            <th className="border-b border-border px-2 py-1.5 text-left font-medium text-foreground-subtle">
              {intl.formatMessage({ id: "agentLayer.evals.case" })}
            </th>
            {table.models.map((model) => (
              <th
                key={model}
                className="border-b border-border px-2 py-1.5 text-left font-medium text-foreground-subtle"
              >
                <span className="font-mono">{model}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((row) => (
            <tr key={row.caseName}>
              <td className="border-b border-border px-2 py-1.5 align-top text-foreground">
                {row.caseName}
              </td>
              {row.cells.map((cell, index) =>
                cell ? (
                  <td key={table.models[index]} className="border-b border-border px-2 py-1.5 align-top">
                    <ResultCell
                      cell={cell}
                      scores={scores.filter((score) => score.resultSeq === cell.seq)}
                      onOpenTranscript={() => openTranscript(cell)}
                    />
                  </td>
                ) : (
                  <td
                    key={table.models[index]}
                    className="border-b border-border px-2 py-1.5 align-top text-foreground-subtle"
                  >
                    {running
                      ? intl.formatMessage({ id: "agentLayer.evals.pending" })
                      : "—"}
                  </td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
