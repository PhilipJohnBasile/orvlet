/**
 * Train → Model registry (specs/model-lab-lifecycle-rows-1614-1616.md, row 1615):
 * a projection over Main's immutable adapter records with side-by-side
 * experiment comparison, canary assessment, promotion and rollback. Stage
 * records are append-only and kept in Main's lifecycle store; Main's adapter
 * records are never edited. Loading an adapter stays a separate click
 * through the existing engine load owner.
 */
import { useMemo, useState } from "react";
import {
  assessCanary,
  compareExperiments,
  demoteActiveOnRegression,
  evaluationsForArtifact,
  lineageChainForArtifact,
  projectRegistryStages,
  promoteToActive,
  rollbackToArtifact,
  type RegistryStageRecord,
  type TrainingStateView,
} from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { buildRegistryExperiments, parseStageRecords, type RegistryExperimentRow } from "./modelLabLifecycleModel.js";
import { LinkedPapersLine } from "./researchPaperLinks.js";
import { useAction } from "./trainShared.js";
import { TrainRegistryEvaluation } from "./TrainRegistryEvaluation.js";
import { TrainLocalRetrainPanel } from "./TrainLocalRetrainPanel.js";
import type { TrainCall } from "./trainCall.js";

/** Pre-persistence builds kept stage records here; they can be imported into Main once, explicitly. */
const LEGACY_STORAGE_KEY = "orvlet.model-registry-stage-records.v1";

function loadLegacyRecords(): { records: RegistryStageRecord[]; problem: string | null } {
  try {
    const parsed = parseStageRecords(window.localStorage.getItem(LEGACY_STORAGE_KEY));
    return parsed.status === "parsed" ? { records: parsed.records, problem: null } : { records: [], problem: parsed.reason };
  } catch {
    return { records: [], problem: "Stage records from this window's local storage could not be read." };
  }
}

const metricText = (row: RegistryExperimentRow) =>
  row.experiment.metric.status === "measured"
    ? `${row.experiment.metricName} ${row.experiment.metric.value.toFixed(4)} (${row.experiment.metricDirection === "lower" ? "lower is better" : "higher is better"})`
    : `${row.experiment.metricName}: missing — ${row.experiment.metric.reason}`;

export function TrainRegistryCard({ state, call }: { state: TrainingStateView; call: TrainCall }) {
  const platform = usePlatform();
  // Optional so the card renders where no service accessor is mounted; loading then stays disabled.
  const providerSettingsService = useOptionalServices()?.providerSettingsService ?? null;
  const action = useAction();
  const { busy, error, note, run } = action;
  const [legacy, setLegacy] = useState(loadLegacyRecords);
  const records: readonly RegistryStageRecord[] = state.lifecycle?.stageRecords ?? [];
  const lineageRecords = state.lifecycle?.lineageRecords ?? [];
  const evaluationRecords = state.lifecycle?.evaluationRecords ?? [];
  const [selected, setSelected] = useState<string[]>([]);
  const [toleranceText, setToleranceText] = useState("0");

  const projection = useMemo(() => buildRegistryExperiments(state.adapters, state.jobs), [state.adapters, state.jobs]);
  const experiments = useMemo(() => projection.rows.map((row) => row.experiment), [projection]);
  const stages = useMemo(() => projectRegistryStages(experiments, records), [experiments, records]);
  const activeRows = projection.rows.filter((row) => stages.get(row.experiment.artifactId) === "active");
  const tolerance = Number(toleranceText);
  const toleranceValid = toleranceText.trim().length > 0 && Number.isFinite(tolerance) && tolerance >= 0;

  const selectedRows = projection.rows.filter((row) => selected.includes(row.experiment.artifactId));
  const comparison =
    selectedRows.length === 2 ? compareExperiments(selectedRows[0]!.experiment, selectedRows[1]!.experiment) : null;
  const canaryRow = selectedRows.length === 1 ? selectedRows[0]! : null;
  const canary =
    canaryRow && toleranceValid
      ? assessCanary({ experiments, records, candidateArtifactId: canaryRow.experiment.artifactId, tolerance })
      : null;

  const toggleSelected = (artifactId: string) =>
    setSelected((current) =>
      current.includes(artifactId) ? current.filter((id) => id !== artifactId) : [...current.slice(-1), artifactId].slice(-2),
    );

  const promote = (row: RegistryExperimentRow) =>
    run(`promote-${row.experiment.artifactId}`, async () => {
      if (!toleranceValid) throw new Error("Promotion tolerance must be a finite non-negative number.");
      const decision = promoteToActive({
        experiments,
        records,
        candidateArtifactId: row.experiment.artifactId,
        at: Date.now(),
        tolerance,
      });
      if (decision.status === "refused") throw new Error(decision.reason);
      await call({ op: "appendRegistryStageRecords", records: decision.records });
      return `${row.name} is now the active artifact on ${row.experiment.lineId}. The previous active artifact was retired, not deleted.`;
    });

  const demote = (row: RegistryExperimentRow) =>
    run(`demote-${row.experiment.artifactId}`, async () => {
      if (!toleranceValid) throw new Error("Demotion regression bound must be a finite non-negative number.");
      const monitored = evaluationsForArtifact(evaluationRecords, row.experiment.artifactId);
      const fresh = monitored[monitored.length - 1];
      if (!fresh) throw new Error("No monitoring evaluation is recorded for this artifact; demotion needs measured evidence.");
      const decision = demoteActiveOnRegression({
        experiments,
        records,
        artifactId: row.experiment.artifactId,
        at: Date.now(),
        freshMetricName: fresh.metricName,
        freshEvaluationSetSHA256: fresh.evaluationSetSHA256,
        freshMetricDirection: fresh.metricDirection,
        freshMetric: fresh.metric,
        maxRegression: tolerance,
      });
      if (decision.status === "refused") throw new Error(decision.reason);
      await call({ op: "appendRegistryStageRecords", records: decision.records });
      return decision.restoredArtifactId
        ? `${row.name} was demoted on measured regression; the prior champion is active again. The demoted artifact was retired, not deleted.`
        : `${row.name} was demoted on measured regression; the line has no prior champion to restore. The demoted artifact was retired, not deleted.`;
    });

  const rollback = (row: RegistryExperimentRow) =>
    run(`rollback-${row.experiment.artifactId}`, async () => {
      const decision = rollbackToArtifact({ experiments, records, artifactId: row.experiment.artifactId, at: Date.now() });
      if (decision.status === "refused") throw new Error(decision.reason);
      await call({ op: "appendRegistryStageRecords", records: decision.records });
      return `Rolled back ${row.experiment.lineId} to ${row.name}. The previous active artifact was retired, not deleted.`;
    });

  const loadInEngine = (row: RegistryExperimentRow) =>
    run(`load-${row.experiment.artifactId}`, async () => {
      if (!providerSettingsService) throw new Error("The engine load service is not available in this window.");
      await providerSettingsService.loadOrvletEngineModel(row.experiment.baseModel, undefined, {
        adapter: row.experiment.artifactId,
      });
      return `Loaded ${row.experiment.baseModel} with ${row.name} in the Orvlet Engine.`;
    });

  const importLegacy = () =>
    run("import-legacy-records", async () => {
      for (let start = 0; start < legacy.records.length; start += 100) {
        await call({ op: "appendRegistryStageRecords", records: legacy.records.slice(start, start + 100) });
      }
      try {
        window.localStorage.removeItem(LEGACY_STORAGE_KEY);
      } catch {
        // The records are in Main either way; a stale local copy is offered again next open.
      }
      setLegacy({ records: [], problem: null });
      return "Stage records from this window's local storage are now stored by Main.";
    });

  const exportRecords = () =>
    run("export-records", async () => {
      if (!platform.saveFile) throw new Error("Saving files is unavailable on this platform.");
      const data = new TextEncoder().encode(`${JSON.stringify(records, null, 2)}\n`);
      const result = await platform.saveFile({ data: data.buffer as ArrayBuffer, suggestedName: "model-registry-stage-records.json" });
      if (!result.success && !result.canceled) throw new Error(result.error || "The stage records could not be saved.");
    });

  return (
    <div className="space-y-2" data-testid="train-registry">
      <div className="text-ui-sm font-medium text-foreground">Model registry</div>
      <SettingsGroupCard>
        <div className="space-y-3 px-4 py-3">
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
            Experiments projected from trained adapter records, grouped by base model. Registry stages are a projection
            only: stage records are append-only, stored by Main across restarts, and never change Main's adapter
            records. Promotion needs the held-out gate below; a missing metric stays missing and is never ranked as zero.
          </p>
          {legacy.problem ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {legacy.problem}
            </p>
          ) : null}
          {legacy.records.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-ui-sm text-foreground-subtle">
                {legacy.records.length} stage record{legacy.records.length === 1 ? "" : "s"} from this window's local storage (older builds) can move to Main's store.
              </p>
              <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="train-registry-import-legacy" onClick={() => void importLegacy()}>
                Import into Main
              </Button>
            </div>
          ) : null}
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Promotion / canary tolerance, demotion regression bound (metric units)
              <Input value={toleranceText} aria-label="Promotion tolerance" className="w-36" onChange={(event) => setToleranceText(event.target.value)} />
            </label>
            <Button type="button" size="sm" variant="outline" disabled={busy !== null || records.length === 0 || !platform.saveFile} data-testid="train-registry-export" onClick={() => void exportRecords()}>
              Export stage records
            </Button>
          </div>
          {projection.rows.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="train-registry-empty">
              No registry experiments yet. Finished fine-tunes with a listed job or a verified evaluation report appear here.
            </p>
          ) : (
            <ul className="space-y-2">
              {projection.rows.map((row) => {
                const stage = stages.get(row.experiment.artifactId) ?? "candidate";
                const evaluations = evaluationsForArtifact(evaluationRecords, row.experiment.artifactId);
                return (
                  <li key={row.experiment.artifactId} className="space-y-1 rounded-lg border border-border p-3" data-testid="train-registry-row" data-artifact-id={row.experiment.artifactId} data-stage={stage}>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-ui-sm font-medium text-foreground">{row.name}</span>
                      <Badge variant={stage === "active" ? "secondary" : "outline"} data-testid="train-registry-stage">{stage}</Badge>
                      <Badge variant="outline">{row.experiment.recipe}</Badge>
                      <Badge variant="outline">seed {row.experiment.seed}</Badge>
                    </div>
                    <p className="text-ui-xs text-foreground-subtle">
                      Line: {row.experiment.lineId} · {metricText(row)} · source: {row.metricSource}
                    </p>
                    <p className="break-all font-mono text-ui-xs text-foreground-subtle">
                      dataset {row.experiment.datasetSHA256.slice(0, 12)}… · evaluation {row.experiment.evaluationSetSHA256.slice(0, 12)}…
                    </p>
                    {(() => {
                      const chain = lineageChainForArtifact(lineageRecords, evaluationRecords, row.experiment.artifactId);
                      return chain.status === "found" ? (
                        <p className="text-ui-xs text-foreground-subtle" data-testid="train-registry-lineage">
                          Lineage: run {chain.lineage.jobId} · dataset {chain.lineage.datasetSHA256.slice(0, 12)}… ({chain.lineage.datasetRows} rows) ·{" "}
                          {chain.evaluations.length} monitored evaluation{chain.evaluations.length === 1 ? "" : "s"}
                        </p>
                      ) : null;
                    })()}
                    {/* Papers linked to this artifact's evaluation results (row 1613). */}
                    {evaluations.map((evaluation) => (
                      <LinkedPapersLine key={evaluation.id} links={state.researchLinks} targetKind="evaluation" targetId={evaluation.id} />
                    ))}
                    <TrainRegistryEvaluation
                      adapterId={row.experiment.artifactId}
                      lineId={row.experiment.lineId}
                      lastEvaluation={evaluations.findLast((evaluation) => evaluation.provenance === "main-measured")}
                      call={call}
                      action={action}
                      available={state.addon.assessment?.training.ok === true}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <Button type="button" size="sm" variant={selected.includes(row.experiment.artifactId) ? "secondary" : "ghost"} data-testid="train-registry-select" onClick={() => toggleSelected(row.experiment.artifactId)}>
                        {selected.includes(row.experiment.artifactId) ? "Selected" : "Select to compare"}
                      </Button>
                      {stage === "candidate" || stage === "approved" ? (
                        <Button type="button" size="sm" variant="outline" disabled={busy !== null || !toleranceValid} data-testid="train-registry-promote" onClick={() => void promote(row)}>
                          Promote to active
                        </Button>
                      ) : null}
                      {stage === "retired" ? (
                        <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="train-registry-rollback" onClick={() => void rollback(row)}>
                          Roll back to this artifact
                        </Button>
                      ) : null}
                      {stage === "active" ? (
                        <Button type="button" size="sm" variant="outline" disabled={busy !== null || !toleranceValid} data-testid="train-registry-demote" onClick={() => void demote(row)}>
                          Demote on regression
                        </Button>
                      ) : null}
                      {stage === "active" ? (
                        <Button type="button" size="sm" variant="outline" disabled={busy !== null || !state.engineAvailable || !providerSettingsService} data-testid="train-registry-load" onClick={() => void loadInEngine(row)}>
                          Load active in engine
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          {projection.skipped.length ? (
            <ul className="space-y-1 text-ui-xs text-foreground-subtle" data-testid="train-registry-skipped">
              {projection.skipped.map((item) => (
                <li key={item.adapterId}>Not projected ({item.adapterId}): {item.reason}</li>
              ))}
            </ul>
          ) : null}
          {comparison ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="train-registry-comparison">
              {comparison.status === "incomparable"
                ? `Incomparable: ${comparison.reason}`
                : comparison.winnerArtifactId === null
                  ? "Comparable: the held-out metrics are equal."
                  : `Comparable: ${projection.rows.find((row) => row.experiment.artifactId === comparison.winnerArtifactId)?.name ?? comparison.winnerArtifactId} is ahead (delta ${comparison.delta.toFixed(4)}).`}
            </p>
          ) : null}
          {canary && canaryRow ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="train-registry-canary">
              Canary for {canaryRow.name} against the active artifact on its line:{" "}
              {canary.status === "incomparable"
                ? `incomparable — ${canary.reason}`
                : canary.status === "pass"
                  ? `pass (regression ${canary.regression.toFixed(4)} within tolerance ${tolerance})`
                  : `fail — ${canary.reason} (regression ${canary.regression.toFixed(4)})`}
            </p>
          ) : null}
          <TrainLocalRetrainPanel state={state} active={activeRows} call={call} action={action} />
          {note ? <p role="status" className="text-ui-sm text-foreground-subtle">{note}</p> : null}
          {error ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error}
            </p>
          ) : null}
        </div>
      </SettingsGroupCard>
    </div>
  );
}
