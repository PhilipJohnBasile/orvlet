// Settings → Evaluations (specs/evaluations.md, "Settings → Evaluations"). Cases come from the
// project's evals folders through the Local Host; runs are started, cancelled and read through
// IEvaluationService. Results are a table: one row per case, one column per model.
import { SettingsNoProjectNotice } from "@/settings/SettingsNoProjectNotice.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Play, RefreshCw, Square } from "lucide-react";
import { formatModelDisplayName, formatProviderDisplayName } from "@orvlet/shared";
import type {
  EvaluationCasesResult,
  EvaluationRunDetail,
  EvaluationRunSummary,
} from "@orvlet/shared/evaluations";
import type { EvaluationScorer } from "@orvlet/shared/evaluation-insights";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { ModelMark } from "@/components/ui/ModelMark.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useModelSelectionView } from "@/hooks/useModelSelectionView.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { middleTruncatePath } from "@/lib/formatPath.js";
import { logger } from "@/logger.js";
import { evaluationWorkspaceUnavailableReason, type EvaluationTableCell } from "@/settings/evaluationsModel.js";
import { EvaluationResultsSubsection } from "@/settings/evaluations/EvaluationResultsSubsection.js";
import { EvaluationSuitesRow } from "@/settings/evaluations/EvaluationSuitesRow.js";
import { EvaluationJudgesSubsection } from "@/settings/evaluations/EvaluationJudgesSubsection.js";
import { EvaluationExperimentsSubsection } from "@/settings/evaluations/EvaluationExperimentsSubsection.js";
import { EvaluationFailurePatterns } from "@/settings/evaluations/EvaluationFailurePatterns.js";
import { EvaluationToolProtocolSubsection } from "@/settings/evaluations/EvaluationToolProtocolSubsection.js";

export function EvaluationsSection({
  workspacePath,
  workspaceIdentity,
  workspacePurpose,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  workspacePurpose?: "project" | "conversation";
}) {
  const { intl } = useOrvletIntl();
  const reason = evaluationWorkspaceUnavailableReason({
    workspacePath,
    workspaceIdentity,
    workspacePurpose,
  });
  if (reason || !workspacePath) {
    return (
      <SettingsNoProjectNotice testId="evaluations-unavailable">
        {intl.formatMessage({ id: `agentLayer.evals.unavailable.${reason ?? "noProject"}` })}
      </SettingsNoProjectNotice>
    );
  }
  return <EvaluationsEditor workspacePath={workspacePath} />;
}

function EvaluationsEditor({ workspacePath }: { workspacePath: string }) {
  const { intl } = useOrvletIntl();
  const services = useOptionalServices();
  const platform = usePlatform();
  const service = services?.evaluationService ?? null;
  const modelRead = useModelSelectionView(workspacePath);
  const [cases, setCases] = useState<EvaluationCasesResult | null>(null);
  const [casesError, setCasesError] = useState<string | null>(null);
  const [runs, setRuns] = useState<EvaluationRunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [detail, setDetail] = useState<EvaluationRunDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const selectedRunIdRef = useRef<string | null>(null);
  selectedRunIdRef.current = selectedRunId;
  const runRequestGenRef = useRef(0);
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [scorers, setScorers] = useState<EvaluationScorer[]>([]);
  const [parallel, setParallel] = useState(false);
  const [busy, setBusy] = useState(false);

  const handleScorersChange = useCallback((next: EvaluationScorer[]) => {
    setScorers(next);
  }, []);

  const models = useMemo(() => {
    if (modelRead.state.status !== "ready") return [];
    return modelRead.state.view.providers.flatMap((provider) => {
      const providerName = formatProviderDisplayName(provider.providerName?.trim() || provider.providerId);
      return provider.models.map((model) => {
        const modelName = formatModelDisplayName(model.modelId);
        return { id: `${provider.providerId}/${model.modelId}`, label: `${providerName} · ${modelName}`, providerName, modelName };
      });
    });
  }, [modelRead.state]);

  const loadCases = useCallback(async () => {
    if (!service) return;
    setCasesError(null);
    try {
      setCases(await service.listCases({ workspacePath }));
    } catch (error) {
      setCases(null);
      setCasesError(error instanceof Error ? error.message : String(error));
    }
  }, [service, workspacePath]);

  const loadRuns = useCallback(async () => {
    if (!service) return;
    try {
      const next = await service.listRuns({ workspacePath });
      setRuns(next);
      setSelectedRunId((current) => current ?? next[0]?.runId ?? null);
    } catch (error) {
      logger.warn("[evaluations] Could not list runs", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, [service, workspacePath]);

  useEffect(() => {
    setScorers([]);
    if (!service?.listScorers) return;
    let disposed = false;
    void service
      .listScorers({ workspacePath })
      .then((next) => {
        if (!disposed) handleScorersChange(next);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
    };
  }, [handleScorersChange, service, workspacePath]);

  useEffect(() => {
    void loadCases();
    void loadRuns();
  }, [loadCases, loadRuns]);

  useEffect(() => {
    setDetail(null);
    setDetailError(null);
    if (!service) return;
    let disposed = false;
    const targetRunId = selectedRunId;
    const read = () => {
      if (!targetRunId) return;
      const ticket = ++runRequestGenRef.current;
      void service
        .getRun({ runId: targetRunId })
        .then((run) => {
          if (disposed || ticket !== runRequestGenRef.current || selectedRunIdRef.current !== targetRunId) return;
          setDetail(run);
          setDetailError(null);
        })
        .catch((error: unknown) => {
          if (disposed || ticket !== runRequestGenRef.current || selectedRunIdRef.current !== targetRunId) return;
          setDetail(null);
          setDetailError(error instanceof Error ? error.message : String(error));
        });
    };
    read();
    const subscription = service.onDidChangeRun((change) => {
      if (targetRunId && change.runId === targetRunId) read();
      void loadRuns();
    });
    return () => {
      disposed = true;
      runRequestGenRef.current += 1;
      subscription.dispose();
    };
  }, [loadRuns, selectedRunId, service]);

  const start = useCallback(
    async (caseNames: string[], modelIds: string[], runInParallel: boolean) => {
      if (!service) return;
      setBusy(true);
      try {
        const run = await service.startRun({
          workspacePath,
          cases: caseNames,
          models: modelIds,
          parallel: runInParallel,
        });
        setSelectedRunId(run.runId);
        await loadRuns();
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error));
      } finally {
        setBusy(false);
      }
    },
    [loadRuns, service, workspacePath],
  );

  if (!service) {
    return (
      <div className="text-ui-base text-foreground-subtle">
        {intl.formatMessage({ id: "agentLayer.evals.unavailable.host" })}
      </div>
    );
  }

  const activeDetail = detail && detail.runId === selectedRunId ? detail : null;
  const running = runs.some((run) => run.status === "running");
  const caseNames = cases?.cases.map((entry) => entry.name) ?? [];

  const openTranscript = (cell: EvaluationTableCell) => openTranscriptPath(cell.result.transcriptPath);
  const openTranscriptPath = (path: string | null) => {
    if (!path) return;
    const open = platform.openExternalFile ?? platform.openInFileManager;
    void open(path).then((result) => {
      if (!result.success) toast(result.error ?? intl.formatMessage({ id: "agentLayer.evals.openFailed" }));
    });
  };

  const shortWorkspacePath = workspacePath.replace(/^\/Users\/[^/]+/u, "~");
  const displayWorkspacePath = middleTruncatePath(shortWorkspacePath, 52);
  const formatEvalError = (message: string) => {
    const withoutPrefix = message.replace(/^Error:\s*/u, "");
    return workspacePath ? withoutPrefix.replaceAll(workspacePath, shortWorkspacePath) : withoutPrefix;
  };
  const needsGitInit = Boolean(
    casesError &&
      services?.gitService &&
      /not a git repository|git repository/iu.test(casesError),
  );
  const handleInitRepository = () => {
    if (!services?.gitService) return;
    setBusy(true);
    void services.gitService
      .initializeRepository({ workspacePath })
      .then((result) => {
        if (result.initialized) void loadCases();
      })
      .catch((error: unknown) => toast(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false));
  };

  return (
    <div className="min-w-0 space-y-6" data-testid="evaluations-settings">
      <p className="-mt-4 max-w-[70ch] text-ui-sm leading-5 text-foreground-subtle">
        {intl.formatMessage({ id: "agentLayer.evals.intro" })}
      </p>

      <SettingsSubsection
        title={intl.formatMessage({ id: "agentLayer.evals.cases" })}
        description={<span className="inline-block max-w-full truncate font-mono text-ui-sm text-foreground-subtle" title={workspacePath}>{displayWorkspacePath}</span>}
      >
        {casesError ? (
          <div className="py-2.5">
            <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/45 bg-warning/10 px-3.5 py-3">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="inline-flex items-center gap-1.5 text-ui-base font-medium text-foreground">
                  <AlertTriangle className="size-4 shrink-0 text-warning" aria-hidden="true" />
                  <span>{intl.formatMessage({ id: "agentLayer.evals.casesFailed" })}</span>
                </div>
                <p className="max-w-[70ch] break-words text-ui-sm text-foreground-subtle" title={casesError}>
                  {needsGitInit
                    ? "Evaluations require a Git repository so runs can snapshot and compare changes."
                    : formatEvalError(casesError)}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {needsGitInit ? (
                  <Button size="sm" variant="outline" disabled={busy} onClick={handleInitRepository}>
                    {intl.formatMessage({ id: "git.initializeRepository.button" })}
                  </Button>
                ) : (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void loadCases()}>
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    {intl.formatMessage({ id: "agentLayer.evals.retry" })}
                  </Button>
                )}
              </div>
            </div>
          </div>
        ) : !cases ? (
          <SettingsRow label={intl.formatMessage({ id: "agentLayer.evals.loading" })} control={null} />
        ) : cases.cases.length === 0 && cases.problems.length === 0 ? (
          <SettingsRow
            label={intl.formatMessage({ id: "agentLayer.evals.noCases" })}
            description={intl.formatMessage({ id: "agentLayer.evals.noCasesHint" })}
            control={<Button size="sm" variant="outline" onClick={() => void loadCases()}><RefreshCw className="size-3.5" />{intl.formatMessage({ id: "agentLayer.evals.reload" })}</Button>}
          />
        ) : (
          <>
            {cases.cases.map((entry) => (
              <SettingsRow key={entry.name} label={entry.name} description={`${entry.file} · ${entry.assertions.length} ${entry.assertions.length === 1 ? "check" : "checks"}`} control={null} />
            ))}
            {cases.problems.map((problem) => (
              <SettingsRow
                key={`${problem.file}:${problem.message}`}
                label={<span className="font-mono text-ui-sm">{problem.file}</span>}
                description={<span className="inline-flex items-center gap-1.5 text-[var(--color-warning)]"><AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" /><span>{problem.message}</span></span>}
                control={null}
              />
            ))}
          </>
        )}
        {cases ? <EvaluationSuitesRow service={service} workspacePath={workspacePath} existingCaseNames={caseNames} onAdded={() => void loadCases()} /> : null}
      </SettingsSubsection>

      <SettingsSubsection title={intl.formatMessage({ id: "agentLayer.evals.models" })}>
        {models.length === 0 ? (
          <SettingsRow label={intl.formatMessage({ id: modelRead.state.status === "loading" ? "agentLayer.evals.modelsLoading" : "agentLayer.evals.noModels" })} control={null} />
        ) : (
          models.map((model) => (
            <label key={model.id} className="flex cursor-pointer items-center gap-3 border-t border-border py-2.5 first:border-t-0">
              <Checkbox
                aria-label={model.label}
                checked={selectedModels.includes(model.id)}
                onCheckedChange={(checked) => setSelectedModels((current) => (checked === true ? [...current, model.id] : current.filter((id) => id !== model.id)))}
              />
              <ModelMark label={model.modelName} providerLabel={model.providerName} className="size-4 shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-mono text-ui-base font-medium text-foreground" title={model.id}>{model.modelName}</span>
                <span className="block truncate text-ui-sm text-foreground-subtle">{model.providerName}</span>
              </span>
            </label>
          ))
        )}
        <SwitchRow label={intl.formatMessage({ id: "agentLayer.evals.parallel" })} description={intl.formatMessage({ id: "agentLayer.evals.parallelHint" })} checked={parallel} onChange={setParallel} />
        <SettingsRow
          label={intl.formatMessage({ id: "agentLayer.evals.runLabel" })}
          description={intl.formatMessage({ id: "agentLayer.evals.runDescription" }, { cases: caseNames.length, models: selectedModels.length })}
          control={
            running ? (
              <Button size="sm" variant="outline" onClick={() => { const current = runs.find((run) => run.status === "running"); if (current) void service.cancelRun({ runId: current.runId }); }}>
                <Square className="size-3.5" />
                {intl.formatMessage({ id: "agentLayer.evals.cancel" })}
              </Button>
            ) : (
              <Button size="sm" disabled={busy || caseNames.length === 0 || selectedModels.length === 0} onClick={() => void start(caseNames, selectedModels, parallel)} data-testid="evaluations-run">
                <Play className="size-3.5" />
                {intl.formatMessage({ id: "agentLayer.evals.run" })}
              </Button>
            )
          }
        />
      </SettingsSubsection>

      <EvaluationResultsSubsection
        service={service}
        workspacePath={workspacePath}
        runs={runs}
        selectedRunId={selectedRunId}
        onSelectRunId={setSelectedRunId}
        activeDetail={activeDetail}
        detailError={detailError}
        formatEvalError={formatEvalError}
        scorers={scorers}
        busy={busy}
        running={running}
        onRerun={(evalCases, evalModels, runParallel) => void start(evalCases, evalModels, runParallel)}
        onOpenTranscript={openTranscript}
      />

      <EvaluationExperimentsSubsection service={service} workspacePath={workspacePath} onOpenFile={(path) => openTranscriptPath(path)} />
      <EvaluationToolProtocolSubsection service={service} defaultModel={selectedModels[0] ?? models[0]?.id} />
      <EvaluationJudgesSubsection service={service} workspacePath={workspacePath} models={models} onScorersChange={handleScorersChange} />
      <EvaluationFailurePatterns service={service} workspacePath={workspacePath} models={models} onOpenTranscript={(path) => openTranscriptPath(path)} />
    </div>
  );
}
