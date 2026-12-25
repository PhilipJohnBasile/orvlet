// The `orvlet eval` result table (specs/evaluations.md, "CLI").
import type { EvaluationResult } from "@orvlet/shared/evaluations";

function formatDuration(ms: number): string {
  return ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} m ${Math.round((ms % 60_000) / 1000)} s`;
}

function formatCost(costUsd: number | null): string {
  if (costUsd === null) return "—";
  return costUsd < 100 ? `$${costUsd.toFixed(4)}` : `$${costUsd.toFixed(2)}`;
}

export function formatEvaluationTable(results: readonly EvaluationResult[]): string {
  const rows = results.map((result) => [
    result.caseName,
    result.model,
    result.status,
    formatDuration(result.durationMs),
    result.totalTokens === null ? "—" : String(result.totalTokens),
    formatCost(result.costUsd),
  ]);
  const header = ["Case", "Model", "Result", "Duration", "Tokens", "Cost"];
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => row[column]!.length)),
  );
  const line = (cells: readonly string[]) =>
    cells.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd();
  const details = results
    .filter((result) => result.status !== "passed")
    .map((result) => {
      const failed = result.assertions.find((assertion) => !assertion.passed);
      const reason = result.error ?? (failed ? `${failed.description}${failed.detail ? ` — ${failed.detail.split("\n")[0]}` : ""}` : "");
      return reason ? `  ${result.caseName} / ${result.model}: ${reason}` : null;
    })
    .filter((entry): entry is string => entry !== null);
  const passed = results.filter((result) => result.status === "passed").length;
  return [
    line(header),
    line(widths.map((width) => "-".repeat(width))),
    ...rows.map(line),
    "",
    `${passed} of ${results.length} passed.`,
    ...(details.length > 0 ? ["", "Not passed:", ...details] : []),
    "",
  ].join("\n");
}
