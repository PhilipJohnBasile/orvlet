import type {
  ComparisonTurnView,
  CouncilSessionConfig,
  CouncilVerdictView,
} from "@orvlet/shared/model-comparisons";
import { cn } from "@/components/lib/utils.js";

const numeric = "font-mono tabular-nums";
const cell = "border-b border-border px-3 py-2 text-left align-top";

export function formatCouncilScore(score: number): string {
  return Number.isInteger(score) ? score.toFixed(1) : String(score);
}

function minimumForSeat(turn: ComparisonTurnView, model: string): number | undefined {
  const scores = turn.council?.rubricScores?.filter((score) => score.model === model);
  if (!scores?.length || !turn.answers.some((answer) => answer.model === model && answer.status === "done")) return undefined;
  return Math.min(...scores.map(({ score }) => score));
}

export function CouncilScorecard({ turn, config, verdict, modelLabel }: {
  turn: ComparisonTurnView;
  config: CouncilSessionConfig;
  verdict: CouncilVerdictView;
  modelLabel: (model: string) => string;
}) {
  const target = config.targetBar;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-ui-base font-medium">Rubric scorecard</h3>
        {target !== undefined ? (
          <span data-testid="council-bar-result" className={cn("rounded-md border border-border px-2 py-0.5 text-ui-xs",
            verdict.barPassed === false && "text-destructive")}>
            Target <span className={numeric}>{formatCouncilScore(target)}</span> · {verdict.barPassed ? "Cleared" : "Unmet"}
          </span>
        ) : null}
        {verdict.telemetry ? (
          <span
            data-testid="council-effective-votes"
            className="rounded-md border border-border px-2 py-0.5 text-ui-xs text-foreground-subtle"
            title={`Mean pairwise correlation ${verdict.telemetry.meanPairwiseCorrelation.toFixed(2)} · ${verdict.telemetry.familyDiversityCount} ${verdict.telemetry.familyDiversityCount === 1 ? "model family" : "model families"}`}
          >
            Effective votes:{" "}
            <span className={cn(numeric, "text-foreground")}>
              {verdict.telemetry.effectiveVotes.toFixed(1)} / {verdict.telemetry.seatCount}
            </span>
            {" · "}
            <span className={numeric}>{verdict.telemetry.familyDiversityCount}</span>{" "}
            {verdict.telemetry.familyDiversityCount === 1 ? "family" : "families"}
          </span>
        ) : null}
      </div>
      <div className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-ring" tabIndex={0} role="region" aria-label="Rubric scorecard">
        <table className="w-full text-ui-sm">
          <thead className="text-foreground-subtle">
            <tr>
              <th scope="col" className={cell}>Delegate</th>
              <th scope="col" className={cell}>Overall</th>
              {config.rubric.map((criterion) => <th scope="col" key={criterion.id} className={cell} title={criterion.description}>{criterion.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {config.seats.map((seat) => {
              const overall = verdict.scores?.find((score) => score.model === seat.model);
              const completed = turn.answers.some((answer) => answer.model === seat.model && answer.status === "done");
              return (
                <tr key={seat.model}>
                  <th scope="row" className={cn(cell, "font-medium")}>{modelLabel(seat.model)}
                    {seat.role ? <span className="block font-normal text-foreground-subtle">{seat.role}</span> : null}
                    {seat.nonVoting ? <span className="block text-ui-xs font-normal text-foreground-subtle">Non-voting dissenter</span> : null}
                    {!completed ? <span className="block text-ui-xs font-normal text-destructive">No completed answer</span> : null}
                  </th>
                  <td className={cell} title={overall?.rationale}><span className={numeric}>{completed && overall ? formatCouncilScore(overall.score) : "—"}</span></td>
                  {config.rubric.map(({ id }) => {
                    const score = verdict.rubricScores?.find((entry) => entry.model === seat.model && entry.criterionId === id);
                    const passes = score && target !== undefined && completed && !seat.nonVoting ? score.score >= target : undefined;
                    return <td key={id} className={cell} title={score?.rationale}>
                      <span className={numeric}>{completed && score ? formatCouncilScore(score.score) : "—"}</span>
                      {passes === undefined ? null : (
                        <span className={cn("block text-ui-xs", passes ? "text-foreground-subtle" : "text-destructive")}>{passes ? "Pass" : "Unmet"}</span>
                      )}
                    </td>;
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {verdict.rubricScores?.length ? (
        <details className="text-ui-sm">
          <summary className="cursor-pointer rounded-sm text-foreground-subtle focus-visible:outline-ring">Score rationales</summary>
          <div className="divide-y divide-border">
            {config.seats.map(({ model }) => (
              <div className="space-y-1 py-2" key={model}>
                <h4 className="font-medium">{modelLabel(model)}</h4>
                <p>{verdict.scores?.find((score) => score.model === model)?.rationale}</p>
                <dl className="space-y-1 text-foreground-subtle">
                  {config.rubric.map(({ id, label }) => (
                    <div key={id}><dt className="inline font-medium">{label} </dt>
                      <dd className="inline">{verdict.rubricScores?.find((score) => score.model === model && score.criterionId === id)?.rationale}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}

export function CouncilTrajectory({ turns, config, modelLabel }: {
  turns: ComparisonTurnView[];
  config: CouncilSessionConfig;
  modelLabel: (model: string) => string;
}) {
  if (turns.length < 2) return null;
  return (
    <section className="space-y-2" aria-labelledby="council-trajectory-heading">
      <div>
        <h2 id="council-trajectory-heading" className="text-ui-lg font-medium">Round-by-round trajectory</h2>
        <p className="text-ui-sm text-foreground-subtle">Lowest criterion score per seat and lowest voting score per round.</p>
      </div>
      <div className="overflow-x-auto focus-visible:outline-2 focus-visible:outline-ring" tabIndex={0} role="region" aria-label="Round-by-round trajectory">
        <table className="w-full text-ui-sm">
          <thead className="text-foreground-subtle">
            <tr>
              <th scope="col" className={cell}>Round</th>
              {config.seats.map(({ model }) => <th key={model} scope="col" className={cell}>{modelLabel(model)}</th>)}
              <th scope="col" className={cell}>Voting minimum</th>
              <th scope="col" className={cell}>Target</th>
            </tr>
          </thead>
          <tbody>
            {turns.map((turn, index) => {
              const roundConfig = turn.councilConfig ?? config;
              const scores = roundConfig.seats.map(({ model }) => minimumForSeat(turn, model));
              const voting = scores.filter((_, position) => !roundConfig.seats[position]?.nonVoting);
              const minimum = voting.length && voting.every((score): score is number => score !== undefined) ? Math.min(...voting) : undefined;
              const target = roundConfig.targetBar;
              return (
                <tr key={turn.id}>
                  <th scope="row" className={cn(cell, numeric)}>Round {index + 1}</th>
                  {roundConfig.seats.map(({ model, nonVoting }, seat) => {
                    const score = scores[seat];
                    return <td key={model} className={cell}>
                      <span className={numeric}>{score !== undefined ? formatCouncilScore(score) : "—"}</span>
                      {nonVoting ? <span className="block text-ui-xs text-foreground-subtle">Dissenter</span> : null}
                    </td>;
                  })}
                  <td className={cn(cell, numeric)}>{minimum !== undefined ? formatCouncilScore(minimum) : "—"}</td>
                  <td className={cell}>{target !== undefined ? (
                    <>
                      <span className={numeric}>{formatCouncilScore(target)}</span>
                      {turn.council?.barPassed === undefined ? null : <span className={cn("ml-2", !turn.council.barPassed && "text-destructive")}>{turn.council.barPassed ? "Cleared" : "Unmet"}</span>}
                    </>
                  ) : "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
