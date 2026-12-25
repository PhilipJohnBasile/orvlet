import type { ComparisonTurnView, CouncilSessionConfig } from "@orvlet/shared/model-comparisons";

function tableCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll(/\r?\n/gu, " ");
}

export function councilVerdictMarkdown(title: string, turn: ComparisonTurnView, config: CouncilSessionConfig): string {
  const verdict = turn.council;
  if (verdict?.status !== "done") return "";
  const section = (label: string, text?: string) => text?.trim() ? `### ${label}\n\n${text}` : "";
  const list = (items: string[] = []) => items.map((item) => `- ${item}`).join("\n");
  const row = (cells: string[]) => `| ${cells.map(tableCell).join(" | ")} |`;
  const header = ["Delegate", "Overall", ...config.rubric.map(({ label }) => label)];
  const matrix = [
    row(header),
    row(header.map(() => "---")),
    ...config.seats.map(({ model, nonVoting }) => {
      const completed = turn.answers.some((answer) => answer.model === model && answer.status === "done");
      const overall = verdict.scores?.find((score) => score.model === model);
      return row([
        nonVoting ? `${model} (dissenter)` : model,
        completed && overall ? String(overall.score) : "—",
        ...config.rubric.map(({ id }) => {
          const cell = verdict.rubricScores?.find((score) => score.model === model && score.criterionId === id);
          return completed && cell ? String(cell.score) : "—";
        }),
      ]);
    }),
  ].join("\n");
  const target = config.targetBar === undefined ? "" : `\n\nTarget ${config.targetBar} · ${verdict.barPassed ? "Cleared" : "Unmet"}`;
  const effectiveVotes = verdict.telemetry
    ? `\n\nEffective votes: ${verdict.telemetry.effectiveVotes.toFixed(1)} / ${verdict.telemetry.seatCount} (${verdict.telemetry.familyDiversityCount} ${verdict.telemetry.familyDiversityCount === 1 ? "family" : "families"})`
    : "";
  const sentinelNote = verdict.minoritySentinel
    ? `Status: ${verdict.minoritySentinel.status} (signal ${Math.round(verdict.minoritySentinel.overrideConfidence * 100)}%, advisory only)\n\n${list(verdict.minoritySentinel.rationaleFactors)}`
    : "";
  return [
    `## Council verdict · ${title}`,
    section("Recommendation", verdict.recommendation),
    section("Consensus", verdict.consensus),
    section("Disagreements", list(verdict.disagreements)),
    section("Dissenter highlights", list(verdict.dissenterHighlights)),
    section("Minority sentinel (advisory)", sentinelNote),
    section("Rubric scorecard", matrix + target + effectiveVotes),
  ].filter(Boolean).join("\n\n");
}
