// Judge-model scorecards and synthesis in the compare view (specs/compare-judge-scorecards.md, row
// 2703): pick a judge model and a rubric, score every finished attempt blind, then merge the best
// attempts into one proposed diff. The proposal is only applied when the user presses Apply.
import { useEffect, useMemo, useState } from "react";
import { LoaderIcon } from "lucide-react";
import {
  COMPARE_RUBRIC_PRESETS,
  formatModelDisplayName,
  type AttemptSetSnapshot,
  type AttemptSnapshot,
  type CompareJudgeSynthesis,
  type ModelSelection,
} from "@orvlet/shared";
import type { IAttemptService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { LightweightDiffPreview } from "@/components/ui/lightweight-diff-preview.js";
import { toast } from "@/components/ui/toast.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { splitRunnerTaskPatch } from "@/runner-tasks/runnerTaskLabels.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";
import { attemptModelOptions } from "@/attempts/RunAttemptsDialog.js";

const HOST_MODEL = "__host__";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A scorecard's weighted mean as the panel shows it. */
export function judgeScoreText(weightedMean: number): string {
  return `${weightedMean.toFixed(2)} / 10`;
}

/** The synthesis the panel shows, or null when there is nothing proposed. */
export function proposedSynthesis(synthesis: CompareJudgeSynthesis | undefined): CompareJudgeSynthesis | null {
  return synthesis && synthesis.status === "proposed" ? synthesis : null;
}

export function AttemptJudgePanel({
  service,
  set,
  disabled,
  onChanged,
}: {
  service: IAttemptService;
  set: AttemptSetSnapshot;
  disabled: boolean;
  onChanged: (set: AttemptSetSnapshot) => void;
}) {
  const services = useOptionalBaseWorkspaceServices();
  const modelRead = useModelSelectionServiceView(services?.modelSelectionService ?? null);
  const view = modelRead.state.status === "ready" ? modelRead.state.view : null;
  const options = useMemo(() => attemptModelOptions(view), [view]);
  const codePreviewSettings = useOrvletStoreWithDefault(
    (state) => state.codePreviewSettings,
    DEFAULT_CODE_PREVIEW_SETTINGS,
  );
  const [judgeModel, setJudgeModel] = useState<string>(HOST_MODEL);
  const [rubricId, setRubricId] = useState<string>(set.judge?.rubricId ?? COMPARE_RUBRIC_PRESETS[0].id);
  const [busy, setBusy] = useState<"judge" | "merge" | "apply" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chosenIds, setChosenIds] = useState<string[]>(() => set.judge?.synthesis?.fromAttempts ?? []);

  const finished = set.attempts.filter((attempt) => attempt.status === "completed");
  const judge = set.judge;
  const scorecards = judge?.scorecards ?? [];
  const synthesis = proposedSynthesis(judge?.synthesis);
  const labelOf = (attempt: AttemptSnapshot) =>
    `Attempt ${attempt.index}${attempt.modelSelection ? ` · ${formatModelDisplayName(attempt.modelSelection.modelId)}` : ""}`;

  // Once the judge has scored, preselect the two best attempts for the merge.
  useEffect(() => {
    if (chosenIds.length >= 2 || scorecards.length < 2) return;
    const best = [...scorecards].sort((left, right) => right.weightedMean - left.weightedMean).slice(0, 2);
    setChosenIds(best.map((entry) => entry.attemptId));
  }, [chosenIds.length, scorecards]);

  const selection = (): ModelSelection | undefined =>
    judgeModel === HOST_MODEL ? undefined : options.find((option) => option.value === judgeModel)?.selection;

  const runJudge = async () => {
    setBusy("judge");
    setError(null);
    try {
      const chosen = selection();
      const next = await service.judgeAttemptSet({
        setId: set.setId,
        rubricId,
        ...(chosen ? { judgeModel: chosen } : {}),
      });
      onChanged(next);
      setChosenIds([]);
      if (next.judge?.status === "failed") setError(next.judge.error ?? "The judge did not answer with valid scores.");
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusy(null);
    }
  };

  const merge = async () => {
    setBusy("merge");
    setError(null);
    try {
      const next = await service.synthesizeAttemptSet({ setId: set.setId, attemptIds: chosenIds });
      onChanged(next);
      if (next.judge?.synthesis?.status !== "proposed") {
        setError(next.judge?.error ?? "The judge did not return a usable diff.");
      }
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusy(null);
    }
  };

  const apply = async (proposal: CompareJudgeSynthesis) => {
    setBusy("apply");
    setError(null);
    try {
      const result = await service.applyJudgeSynthesis({ setId: set.setId, expectedPatchHash: proposal.patchHash });
      if (result.set) onChanged(result.set);
      toast(result.message, { variant: result.status === "applied" ? "info" : "warning" });
      if (result.status !== "applied" && result.status !== "conflict") setError(result.message);
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusy(null);
    }
  };

  const dismiss = async () => {
    setBusy("apply");
    try {
      onChanged(await service.dismissJudgeSynthesis({ setId: set.setId }));
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusy(null);
    }
  };

  const toggle = (attemptId: string) => {
    setChosenIds((current) =>
      current.includes(attemptId) ? current.filter((id) => id !== attemptId) : [...current, attemptId],
    );
  };

  const files = useMemo(() => (synthesis ? splitRunnerTaskPatch(synthesis.diff) : []), [synthesis]);

  return (
    <section className="flex flex-col gap-2 rounded-xl border border-card-border bg-card p-3" aria-label="Judge attempts" data-testid="attempt-judge">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-ui-base font-medium text-foreground">Judge attempts</h3>
        <Select value={judgeModel} onValueChange={setJudgeModel}>
          <SelectTrigger className="w-64" aria-label="Judge model" data-testid="judge-model">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={HOST_MODEL}>Host reviewer model</SelectItem>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={rubricId} onValueChange={setRubricId}>
          <SelectTrigger className="w-48" aria-label="Rubric" data-testid="judge-rubric">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {COMPARE_RUBRIC_PRESETS.map((preset) => (
              <SelectItem key={preset.id} value={preset.id}>
                {preset.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          type="button"
          size="sm"
          disabled={disabled || busy !== null || finished.length < 2}
          onClick={() => void runJudge()}
          data-testid="judge-run"
        >
          {busy === "judge" ? <LoaderIcon className="animate-spin" /> : null}
          Score attempts
        </Button>
        {judge ? (
          <span className="text-ui-sm text-foreground-subtle" data-testid="judge-status">
            {judge.status === "running"
              ? "Judging…"
              : judge.status === "failed"
                ? "The judge failed."
                : `Scored by ${judge.model ? formatModelDisplayName(judge.model.modelId) : "the judge"}${judge.usage ? ` · ${judge.usage.totalTokens.toLocaleString("en-US")} tokens` : ""}`}
          </span>
        ) : null}
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        Attempts are shown to the judge as anonymous letters in a shuffled order; it never sees which model wrote which.
      </p>
      {error ? <p className="text-ui-sm text-destructive" data-testid="judge-error">{error}</p> : null}
      {scorecards.length > 0 ? (
        <ol className="flex flex-col gap-1.5" data-testid="judge-scorecards">
          {[...scorecards]
            .sort((left, right) => left.rank - right.rank)
            .map((scorecard) => {
              const attempt = set.attempts.find((candidate) => candidate.attemptId === scorecard.attemptId);
              return (
                <li
                  key={scorecard.attemptId}
                  className="flex flex-col gap-1 rounded-lg border border-border bg-card px-3 py-2"
                  data-testid={`judge-score-${attempt?.index ?? 0}`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-ui-base font-medium text-foreground">
                      #{scorecard.rank} · {attempt ? labelOf(attempt) : scorecard.attemptId}
                    </span>
                    <span className="text-ui-base tabular-nums text-foreground" data-testid={`judge-score-mean-${attempt?.index ?? 0}`}>
                      {judgeScoreText(scorecard.weightedMean)}
                    </span>
                    {scorecard.judgedBySelf ? (
                      <span className="rounded-sm bg-warning/15 px-1.5 py-0.5 text-ui-caption text-warning" data-testid="judge-self-flag">
                        judged by itself
                      </span>
                    ) : null}
                  </div>
                  <ul className="flex flex-col gap-0.5">
                    {Object.entries(scorecard.byCriterion).map(([criterion, entry]) => (
                      <li key={criterion} className="text-ui-sm text-foreground-subtle" data-testid={`judge-criterion-${attempt?.index ?? 0}-${criterion}`}>
                        <span className="text-foreground">{criterion}: {entry.score}/10</span>
                        {entry.reason ? ` — ${entry.reason}` : ""}
                      </li>
                    ))}
                  </ul>
                </li>
              );
            })}
        </ol>
      ) : null}
      {scorecards.length >= 2 ? (
        <div className="flex flex-col gap-1.5">
          <span className="text-ui-sm font-medium text-foreground-subtle">Merge the best ideas of</span>
          <div className="flex flex-wrap gap-3">
            {finished.map((attempt) => (
              <label key={attempt.attemptId} className="flex items-center gap-1.5 text-ui-sm text-foreground" data-testid={`judge-merge-choice-${attempt.index}`}>
                <Checkbox
                  checked={chosenIds.includes(attempt.attemptId)}
                  onCheckedChange={() => toggle(attempt.attemptId)}
                  aria-label={`Merge ${labelOf(attempt)}`}
                />
                {labelOf(attempt)}
              </label>
            ))}
          </div>
          <div>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={disabled || busy !== null || chosenIds.length < 2}
              onClick={() => void merge()}
              data-testid="judge-merge"
            >
              {busy === "merge" ? <LoaderIcon className="animate-spin" /> : null}
              Merge into one proposal
            </Button>
          </div>
        </div>
      ) : null}
      {synthesis ? (
        <div className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-2" data-testid="judge-proposal">
          <p className="text-ui-base font-medium text-foreground">Proposed change</p>
          {synthesis.note ? <p className="text-ui-sm text-foreground">{synthesis.note}</p> : null}
          <div className="flex max-h-64 flex-col gap-2 overflow-auto">
            {files.length === 0 ? (
              <p className="text-ui-sm text-foreground-subtle">The proposal has no diff hunks.</p>
            ) : (
              files.map((file) => (
                <div key={file.path} className="flex min-w-0 flex-col gap-1">
                  <p className="min-w-0 truncate font-mono text-ui-sm text-foreground" title={file.path}>{file.path}</p>
                  <LightweightDiffPreview lines={file.lines} codePreviewSettings={codePreviewSettings} />
                </div>
              ))
            )}
          </div>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              disabled={disabled || busy !== null}
              onClick={() => void apply(synthesis)}
              data-testid="judge-apply"
            >
              {busy === "apply" ? <LoaderIcon className="animate-spin" /> : null}
              Apply to my checkout
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={disabled || busy !== null} onClick={() => void dismiss()} data-testid="judge-dismiss">
              Discard proposal
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
