import { useState } from "react";
import { Loader2Icon } from "lucide-react";
import type { ArenaVerdict, ComparisonTurnView as TurnView, ModelComparisonMode } from "@orvlet/shared/model-comparisons";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { ModelMark } from "@/components/ui/ModelMark.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import {
  VERDICT_LABELS,
  answerHeading,
  answerMetricsLine,
  canRunCouncil,
  councilChairLine,
  councilPanelState,
  councilScoreLines,
  defaultChairModel,
  type ComparisonModelChoice,
} from "@/settings/model-comparisons/modelComparisonsModel.js";

const VERDICTS: ArenaVerdict[] = ["a", "b", "tie", "both_bad"];

/**
 * One prompt and every model's answer side by side (specs/model-comparisons.md). In blind mode the
 * answers are Response A and B until the vote; the service withholds names and numbers until then.
 */
export function ComparisonTurnView({
  turn,
  mode = "side-by-side",
  models,
  reasoningLevels,
  choices,
  onVote,
  onRunCouncil,
}: {
  turn: TurnView;
  mode?: ModelComparisonMode;
  models: string[] | null;
  reasoningLevels: Array<string | null> | null;
  choices: readonly ComparisonModelChoice[];
  onVote?: (verdict: ArenaVerdict, note: string) => void;
  onRunCouncil?: (chairModel: string) => void;
}) {
  const [note, setNote] = useState("");
  return (
    <div className="space-y-2 border-b border-border pb-4 last:border-b-0" data-comparison-turn={turn.id}>
      <div className="whitespace-pre-wrap break-words rounded-md bg-surface px-3 py-2 text-ui-base text-foreground">
        {turn.prompt}
      </div>
      <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${turn.answers.length}, minmax(0, 1fr))` }}>
        {turn.answers.map((answer, index) => {
          const modelIndex = answer.model && models ? models.indexOf(answer.model) : -1;
          const level = modelIndex >= 0 ? (reasoningLevels?.[modelIndex] ?? null) : null;
          const metrics = answerMetricsLine(answer);
          return (
            <div
              key={answer.slot ?? `${answer.model ?? "answer"}-${index}`}
              className="min-w-0 space-y-1 rounded-md border border-border p-2"
              data-comparison-answer={answer.slot ?? answer.model ?? String(index)}
              data-comparison-answer-status={answer.status}
            >
              <div
                className="flex min-w-0 items-center gap-1.5 text-ui-sm font-medium text-foreground"
                title={answer.model ?? undefined}
              >
                {answer.model ? (
                  <ModelMark
                    label={answer.model.includes("/") ? answer.model.slice(answer.model.indexOf("/") + 1) : answer.model}
                    providerLabel={answer.model.includes("/") ? answer.model.slice(0, answer.model.indexOf("/")) : undefined}
                    className="size-4"
                  />
                ) : null}
                <span className="min-w-0 truncate">{answerHeading(answer, choices, level)}</span>
              </div>
              {answer.status === "pending" ? (
                <div className="flex items-center gap-1.5 text-ui-sm text-foreground-subtle">
                  <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
                  Waiting for the answer…
                </div>
              ) : null}
              {answer.status === "error" ? (
                <div className="break-words text-ui-sm text-destructive">{answer.error ?? "The request failed."}</div>
              ) : null}
              {answer.text ? (
                <div className="max-h-96 overflow-auto whitespace-pre-wrap break-words text-ui-sm text-foreground">{answer.text}</div>
              ) : null}
              {metrics ? <div className="font-mono text-ui-xs text-foreground-subtle">{metrics}</div> : null}
            </div>
          );
        })}
      </div>
      {turn.vote ? (
        <div className="text-ui-sm text-foreground-subtle" data-comparison-vote={turn.vote.verdict}>
          Your vote: {VERDICT_LABELS[turn.vote.verdict]}
          {turn.vote.note ? ` — ${turn.vote.note}` : ""}
        </div>
      ) : null}
      {onVote && turn.canVote ? (
        <div className="flex flex-wrap items-center gap-2" data-comparison-vote-controls="">
          {VERDICTS.map((verdict) => (
            <Button key={verdict} type="button" size="sm" variant="outline" onClick={() => onVote(verdict, note)}>
              {VERDICT_LABELS[verdict]}
            </Button>
          ))}
          <Input
            className="h-7 min-w-40 flex-1"
            placeholder="Note (optional)"
            maxLength={500}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </div>
      ) : null}
      {onRunCouncil && (turn.council || canRunCouncil(turn, mode)) ? (
        <CouncilVerdictPanel turn={turn} models={models} choices={choices} onRunCouncil={onRunCouncil} />
      ) : null}
    </div>
  );
}

/**
 * The council verdict under a finished turn (specs/model-council.md): a chair picker and Run
 * council / Run again, then the chair's consensus, disagreements, scores and recommendation.
 */
function CouncilVerdictPanel({
  turn,
  models,
  choices,
  onRunCouncil,
}: {
  turn: TurnView;
  models: string[] | null;
  choices: readonly ComparisonModelChoice[];
  onRunCouncil: (chairModel: string) => void;
}) {
  const [pickedChair, setPickedChair] = useState<string | null>(null);
  const verdict = turn.council;
  const state = councilPanelState(turn);
  const chairModel = pickedChair ?? defaultChairModel(turn, models, choices) ?? "";
  return (
    <div className="space-y-2 rounded-md border border-border p-2" data-comparison-council="" data-comparison-council-status={state}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-ui-sm font-medium text-foreground">Council verdict</span>
        <Select value={chairModel} onValueChange={setPickedChair} disabled={state === "pending"}>
          <SelectTrigger className="h-7 w-56" aria-label="Chair model" data-comparison-council-chair="">
            <SelectValue placeholder="Chair model" />
          </SelectTrigger>
          <SelectContent>
            {choices.map((choice) => (
              <SelectItem key={choice.id} value={choice.id}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!chairModel || state === "pending"}
          data-comparison-council-run=""
          onClick={() => onRunCouncil(chairModel)}
        >
          {verdict ? "Run again" : "Run council"}
        </Button>
      </div>
      {state === "pending" ? (
        <div className="flex items-center gap-1.5 text-ui-sm text-foreground-subtle">
          <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
          The council chair is reading the answers…
        </div>
      ) : null}
      {state === "error" && verdict ? (
        <div className="break-words text-ui-sm text-destructive">{verdict.error ?? "The council could not reach a verdict."}</div>
      ) : null}
      {state === "done" && verdict ? (
        <div className="space-y-2">
          <div className="font-mono text-ui-xs text-foreground-subtle">{councilChairLine(verdict, choices)}</div>
          {verdict.consensus ? (
            <div className="space-y-0.5">
              <div className="text-ui-sm font-medium text-foreground">Consensus</div>
              <div className="whitespace-pre-wrap break-words text-ui-sm text-foreground" data-comparison-council-consensus="">
                {verdict.consensus}
              </div>
            </div>
          ) : null}
          {verdict.disagreements && verdict.disagreements.length > 0 ? (
            <div className="space-y-0.5">
              <div className="text-ui-sm font-medium text-foreground">Disagreements</div>
              <ul className="list-disc space-y-0.5 pl-5 text-ui-sm text-foreground">
                {verdict.disagreements.map((disagreement, index) => (
                  <li key={index} className="whitespace-pre-wrap break-words">
                    {disagreement}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {verdict.scores && verdict.scores.length > 0 ? (
            <div className="space-y-0.5">
              <div className="text-ui-sm font-medium text-foreground">Scores</div>
              <ul className="space-y-0.5 text-ui-sm text-foreground" data-comparison-council-scores="">
                {councilScoreLines(verdict, choices).map((line) => (
                  <li key={line.model} className="break-words" data-comparison-council-score={line.model}>
                    <span className="font-medium">
                      {line.score} · {line.label}
                    </span>
                    {line.rationale ? ` — ${line.rationale}` : ""}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {verdict.recommendation ? (
            <div className="space-y-0.5">
              <div className="text-ui-sm font-medium text-foreground">Recommendation</div>
              <div className="whitespace-pre-wrap break-words text-ui-sm text-foreground">{verdict.recommendation}</div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
