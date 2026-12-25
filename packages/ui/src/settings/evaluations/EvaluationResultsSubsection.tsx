// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useEffect, useMemo, useRef, useState } from "react";
import { Gavel, RotateCcw } from "lucide-react";
import type { EvaluationRunDetail, EvaluationRunSummary } from "@orvlet/shared/evaluations";
import type { EvaluationScorer } from "@orvlet/shared/evaluation-insights";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import type { IEvaluationService } from "@orvlet/services";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { buildEvaluationTable, type EvaluationTableCell } from "@/settings/evaluationsModel.js";
import { EvaluationResultsTable } from "./EvaluationResultsTable.js";
import { EvaluationScoreboard } from "./EvaluationScoreboard.js";
import { useEvaluationRunScores } from "./useEvaluationRunScores.js";

const RUN_DATE_FORMAT = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

/** Evaluations run results selector, judge-subset scoring controls, agreement warnings, scoreboard, and table. */
export function EvaluationResultsSubsection({
  service,
  workspacePath,
  runs,
  selectedRunId,
  onSelectRunId,
  activeDetail,
  detailError,
  formatEvalError,
  scorers,
  busy,
  running,
  onRerun,
  onOpenTranscript,
}: {
  service: IEvaluationService;
  workspacePath: string;
  runs: readonly EvaluationRunSummary[];
  selectedRunId: string | null;
  onSelectRunId: (runId: string | null) => void;
  activeDetail: EvaluationRunDetail | null;
  detailError: string | null;
  formatEvalError: (message: string) => string;
  scorers: readonly EvaluationScorer[];
  busy: boolean;
  running: boolean;
  onRerun: (cases: string[], models: string[], parallel: boolean) => void;
  onOpenTranscript: (cell: EvaluationTableCell) => void;
}) {
  const { intl } = useOrvletIntl();
  const confirm = useConfirmDialog();
  const runScores = useEvaluationRunScores(service, workspacePath, selectedRunId);
  const [selectedScorerIds, setSelectedScorerIds] = useState<string[]>([]);
  const knownEnabledScorersRef = useRef<Set<string>>(new Set());
  const hasInitializedScorersRef = useRef(false);

  useEffect(() => {
    hasInitializedScorersRef.current = false;
    knownEnabledScorersRef.current = new Set();
    setSelectedScorerIds([]);
  }, [workspacePath]);

  useEffect(() => {
    const enabledIds = scorers.filter((scorer) => scorer.enabled).map((scorer) => scorer.id);
    const enabledSet = new Set(enabledIds);
    setSelectedScorerIds((current) => {
      if (!hasInitializedScorersRef.current && scorers.length > 0) {
        hasInitializedScorersRef.current = true;
        knownEnabledScorersRef.current = enabledSet;
        return enabledIds;
      }
      const kept = current.filter((id) => enabledSet.has(id));
      const newlyEnabled = enabledIds.filter((id) => !knownEnabledScorersRef.current.has(id));
      knownEnabledScorersRef.current = enabledSet;
      return Array.from(new Set([...kept, ...newlyEnabled]));
    });
  }, [scorers]);

  const enabledScorers = useMemo(() => scorers.filter((scorer) => scorer.enabled), [scorers]);
  const chosenScorerIds = useMemo(
    () => enabledScorers.map((scorer) => scorer.id).filter((id) => selectedScorerIds.includes(id)),
    [enabledScorers, selectedScorerIds],
  );

  const toggleScorer = (scorerId: string, checked: boolean) => {
    setSelectedScorerIds((current) =>
      checked
        ? current.includes(scorerId)
          ? current
          : [...current, scorerId]
        : current.filter((id) => id !== scorerId),
    );
  };

  const scoreRun = () => {
    if (!activeDetail) return;
    const scorerIds = enabledScorers.length > 0 ? chosenScorerIds : undefined;
    if (scorerIds !== undefined && scorerIds.length === 0) return;
    // A paid scoring job above the cap shows its worst-case cost first and runs only once confirmed (row 2738).
    void (async () => {
      const estimate = await service.estimateScoreRun({
        workspacePath,
        runId: activeDetail.runId,
        ...(scorerIds !== undefined ? { scorerIds } : {}),
      });
      let confirmAmountUsd: number | undefined;
      if (estimate.needsConfirmation) {
        const ok = await confirm({
          title: "Scoring may cost more than the cap",
          description: `Scoring this run with ${estimate.judges.map((judge) => judge.name).join(", ")} could cost up to $${estimate.worstCaseUsd.toFixed(2)} at your model prices (worst case: every request at the longest prompt and the full output), above the $${estimate.capUsd.toFixed(2)} cap.`,
          confirmLabel: `Score for up to $${estimate.worstCaseUsd.toFixed(2)}`,
          testId: "evaluation-score-cost-confirm",
        });
        if (!ok) return;
        confirmAmountUsd = estimate.worstCaseUsd;
      }
      await service.scoreRun({
        workspacePath,
        runId: activeDetail.runId,
        ...(scorerIds !== undefined ? { scorerIds } : {}),
        ...(confirmAmountUsd !== undefined ? { confirmAmountUsd } : {}),
      });
    })().catch((error: unknown) => toast(error instanceof Error ? error.message : String(error)));
  };

  const table = activeDetail ? buildEvaluationTable(activeDetail) : null;
  const visibleScores = runScores.scores.filter((score) => !score.scorerId.endsWith("::audit"));

  return (
    <SettingsSubsection title={intl.formatMessage({ id: "agentLayer.evals.results" })}>
      {runs.length === 0 ? (
        <p className="py-3 text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "agentLayer.evals.noRuns" })}
        </p>
      ) : (
        <div className="space-y-3 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-ui-sm text-foreground-subtle" htmlFor="evaluation-run-select">{intl.formatMessage({ id: "agentLayer.evals.runSelect" })}</label>
            <Select value={selectedRunId ?? ""} onValueChange={(value) => onSelectRunId(value || null)}>
              <SelectTrigger id="evaluation-run-select" className="h-7 w-auto min-w-[min(14rem,100%)] max-w-full text-ui-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {runs.map((run) => (
                  <SelectItem key={run.runId} value={run.runId}>
                    {`${RUN_DATE_FORMAT.format(run.startedAt)} · ${run.status} · ${run.passed}/${run.total}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {activeDetail && activeDetail.status !== "running" ? (
              <Button size="sm" variant="outline" disabled={busy || running} onClick={() => onRerun(activeDetail.cases, activeDetail.models, activeDetail.parallel)}>
                <RotateCcw className="size-3.5" />
                {intl.formatMessage({ id: "agentLayer.evals.rerun" })}
              </Button>
            ) : null}
            {activeDetail && activeDetail.status !== "running" && activeDetail.results.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2">
                {enabledScorers.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2.5" data-testid="evaluation-score-judge-selector" role="group" aria-label="Judges for this scoring run">
                    {enabledScorers.map((scorer) => (
                      <label key={scorer.id} className="inline-flex items-center gap-1.5 text-ui-sm text-foreground">
                        <Checkbox
                          checked={selectedScorerIds.includes(scorer.id)}
                          aria-label={`Include judge ${scorer.name}`}
                          data-testid={`evaluation-score-judge:${scorer.id}`}
                          onCheckedChange={(checked) => toggleScorer(scorer.id, checked === true)}
                        />
                        <span>{scorer.name}</span>
                      </label>
                    ))}
                  </div>
                ) : null}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={runScores.scoring || (enabledScorers.length > 0 && chosenScorerIds.length === 0)}
                  onClick={scoreRun}
                  data-evaluation-score-run=""
                >
                  <Gavel className="size-3.5" />
                  {runScores.scoring ? "Scoring…" : "Score run"}
                </Button>
              </div>
            ) : null}
          </div>
          {detailError ? (
            <p role="alert" data-testid="evaluation-run-error" className="text-ui-sm text-destructive">
              {formatEvalError(detailError)}
            </p>
          ) : null}
          {activeDetail?.error ? <p className="text-ui-sm text-warning">{activeDetail.error}</p> : null}
          {runScores.agreement.map((line) => (
            <p key={line.scorerId} className={line.alarm ? "text-ui-sm text-warning" : "text-ui-sm text-foreground-subtle"} data-testid="evaluation-judge-agreement" data-alarm={line.alarm ? "true" : "false"}>
              {`Judge agreement · ${line.scorerName}: ${line.auditModel} also scored ${line.n} ${line.n === 1 ? "result" : "results"}; mean score difference ${line.meanDelta.toFixed(2)} (alarm above ${line.threshold})${line.alarm ? " · ALARM: the judges disagree, so trust these scores less" : ""}`}
            </p>
          ))}
          {activeDetail ? <EvaluationScoreboard results={activeDetail.results} scores={visibleScores} /> : null}
          {table ? <EvaluationResultsTable table={table} running={activeDetail?.status === "running"} scores={visibleScores} onOpenTranscript={onOpenTranscript} /> : null}
        </div>
      )}
    </SettingsSubsection>
  );
}
