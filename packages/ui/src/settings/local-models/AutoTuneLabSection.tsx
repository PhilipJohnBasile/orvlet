// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// First-class Auto-tune Lab destination under Settings -> Models -> Engine & lab (specs/engine-model-tuning.md).
// Provides Model Selector & Engine Status Header, two clear tabs (Engine & hardware levers vs. Task & sampling
// levers), live candidate stage feed, A/B & Canary, Tuning History, and the full interactive charts suite.
import { useCallback, useEffect, useState } from "react";
import { Loader2Icon, SlidersHorizontalIcon } from "lucide-react";
import { formatModelDisplayName } from "@orvlet/shared";
import {
  describeTuningKnobs,
  type OrvletEngineTuningBudget,
  type OrvletEngineTuningGoal,
} from "@orvlet/shared/orvlet-engine-tuning";
import type { OrvletEngineModel, OrvletEngineSupervisorState } from "@orvlet/shared/orvlet-engine";
import { Button } from "@/components/ui/button.js";
import { Empty } from "@/components/ui/empty.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { AutoTuneHeader, type HardwareSummary } from "./AutoTuneHeader.js";
import { describe } from "./localModelsShared.js";
import { ModelCardConformanceNotice } from "./ModelCardConformanceNotice.js";
import { TaskPresetsSection } from "./TaskPresetsSection.js";
import { TuningHistoryList } from "./TuningHistoryList.js";
import { TuningStageProgress } from "./TuningV2Parts.js";
import { BUDGET_CHOICES, GOAL_LABELS, hasActiveAdoptedSelfTuning } from "./tuningV2Model.js";
import { TuningExplainabilitySuite } from "./tuning-charts/TuningExplainabilitySuite.js";
import { AB_CANDIDATES, TUNING_GOALS, useModelTuningController } from "./useModelTuningController.js";

export { hasActiveAdoptedSelfTuning };

const STATUS_CHIP_CLASS: Record<string, string> = {
  baseline: "border-border bg-surface text-foreground-subtle",
  passed: "border-success/30 bg-success/10 text-success",
  rejected: "border-warning/30 bg-warning/10 text-warning",
  unsupported: "border-border bg-surface text-foreground-subtlest",
};

export function AutoTuneLabSection() {
  const { providerSettingsService } = useServices();
  const [engineState, setEngineState] = useState<OrvletEngineSupervisorState | undefined>(undefined);
  const [hardware, setHardware] = useState<HardwareSummary | null>(null);
  const [models, setModels] = useState<readonly OrvletEngineModel[]>([]);
  const [selectedModelId, setSelectedModelId] = useState<string>("");
  const [loadingModelId, setLoadingModelId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"engine" | "tasks">("engine");

  const loadedModelId = engineState?.process === "running" ? engineState.status?.model?.id ?? null : null;

  const refreshContext = useCallback(async (forceRefreshModels = false) => {
    setRefreshing(true);
    try {
      const [stateRes, memoryRes, modelsRes] = await Promise.all([
        providerSettingsService.getOrvletEngineState().catch(() => ({ process: "unavailable" as const, generation: 0 })),
        providerSettingsService.getLocalMachineMemory().catch(() => null),
        providerSettingsService.listOrvletEngineModels(forceRefreshModels).catch(() => []),
      ]);
      setEngineState(stateRes);
      if (memoryRes) setHardware({ chipName: memoryRes.chipName, totalBytes: memoryRes.totalBytes });
      setModels(modelsRes);
      const loaded = stateRes.process === "running" ? stateRes.status?.model?.id : undefined;
      setSelectedModelId((current) => {
        if (loaded && (!current || current === loaded)) return loaded;
        if (current && modelsRes.some((m) => m.id === current)) return current;
        return loaded ?? modelsRes.find((m) => m.kind === "chat")?.id ?? "";
      });
    } catch (err) {
      logger.warn("[AutoTuneLab] Reading engine/models context failed", err);
    } finally {
      setRefreshing(false);
    }
  }, [providerSettingsService]);

  useEffect(() => {
    void refreshContext(false);
  }, [refreshContext]);

  const loadSelectedModel = async (modelId: string) => {
    setLoadingModelId(modelId);
    setError(null);
    try {
      const next = await providerSettingsService.loadOrvletEngineModel(modelId);
      setEngineState(next);
      setSelectedModelId(modelId);
    } catch (err) {
      setError(`Orvlet Engine: ${describe(err)}`);
    } finally {
      setLoadingModelId(null);
    }
  };

  // Active tuning target: the loaded model if it matches selection (or any loaded model when selected matches),
  // otherwise we still allow inspecting any saved profile for selectedModelId if loaded, or prompt to load.
  const activeModel = loadedModelId && loadedModelId === selectedModelId ? loadedModelId : loadedModelId;
  const controller = useModelTuningController({
    model: activeModel,
    onBusy: setBusy,
    onError: setError,
  });

  const profile = controller.progress?.profile ?? null;
  const hasAdoptedSetting = hasActiveAdoptedSelfTuning(controller.history);
  const running = controller.running;
  const targetLoaded = Boolean(loadedModelId && loadedModelId === selectedModelId);
  const loadedDisplayName = loadedModelId ? formatModelDisplayName(loadedModelId) : "";

  return (
    <div className="space-y-6 pb-10" data-testid="auto-tune-lab-section">
      <header className="-mt-4">
        <p className="max-w-[38rem] text-ui-base leading-6 text-foreground-subtle">
          Automatically sweep compatible engine load settings and per-task sampling presets on this Mac. Every candidate
          is verified with a greedy token guard and interleaved A/B confirmation—nothing is guessed or uploaded.
        </p>
      </header>

      {error ? (
        <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-sm text-destructive" data-testid="auto-tune-error">
          {error}
        </p>
      ) : null}

      <AutoTuneHeader
        engineState={engineState}
        hardware={hardware}
        models={models}
        selectedModelId={selectedModelId}
        onSelectModelId={(id) => {
          setError(null);
          setSelectedModelId(id);
        }}
        loadingModelId={loadingModelId}
        refreshing={refreshing}
        disabled={busy || running}
        onRefresh={() => void refreshContext(true)}
        onLoadModel={(id) => void loadSelectedModel(id)}
      />

      {!loadedModelId ? (
        <Empty
          icon={<SlidersHorizontalIcon aria-hidden="true" />}
          title="Load a model to start auto-tuning"
          description={
            selectedModelId
              ? `Click "Load & prepare for tuning" above to load ${selectedModelId} and run automated sweeps.`
              : "Install or select an MLX or GGUF chat model above, then load it to sweep engine and sampling settings."
          }
          action={
            selectedModelId ? (
              <Button
                type="button"
                size="sm"
                disabled={loadingModelId !== null}
                onClick={() => void loadSelectedModel(selectedModelId)}
              >
                Load &amp; prepare for tuning
              </Button>
            ) : undefined
          }
          className="rounded-xl border border-card-border bg-card py-8"
        />
      ) : (
        <div className="space-y-5" data-testid="orvlet-engine-tuning">
          {!targetLoaded && selectedModelId ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-ui-xs text-foreground-subtle">
              <span>
                {`Currently showing live tuning for loaded model `}
                <strong className="font-medium text-foreground">{loadedModelId}</strong>
                {`. Load `}
                <strong className="font-medium text-foreground">{selectedModelId}</strong>
                {` to tune it instead.`}
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={running || loadingModelId !== null}
                onClick={() => void loadSelectedModel(selectedModelId)}
              >
                Switch &amp; load
              </Button>
            </div>
          ) : null}

          <Tabs value={tab} onValueChange={(value) => setTab(value as "engine" | "tasks")} className="gap-4">
            <TabsList
              aria-label="Auto-tune workbench sections"
              className="w-full max-w-full flex-wrap items-center justify-start gap-1 rounded-none bg-transparent p-0 group-data-horizontal/tabs:h-auto [&_[role=tab]]:h-7 [&_[role=tab]]:flex-none [&_[role=tab]]:rounded-lg [&_[role=tab]]:border [&_[role=tab]]:border-transparent [&_[role=tab]]:bg-transparent [&_[role=tab]]:px-2.5 [&_[role=tab]]:text-ui-base [&_[role=tab]]:font-normal [&_[role=tab]]:after:hidden [&_[role=tab]]:hover:bg-surface-hover [&_[role=tab]]:hover:text-foreground [&_[role=tab][data-state=active]]:border-input-border [&_[role=tab][data-state=active]]:bg-card-selected [&_[role=tab][data-state=active]]:font-semibold [&_[role=tab][data-state=active]]:text-foreground dark:[&_[role=tab][data-state=active]]:border-input-border dark:[&_[role=tab][data-state=active]]:bg-card-selected"
            >
              <TabsTrigger value="engine" data-testid="auto-tune-tab-engine">
                Engine settings
              </TabsTrigger>
              <TabsTrigger value="tasks" data-testid="auto-tune-tab-tasks">
                Task presets &amp; model card
              </TabsTrigger>
            </TabsList>

            <TabsContent value="engine" className="space-y-5">
              {/* Controls bar */}
              <div className="space-y-4">
                <div className="flex flex-wrap items-end gap-3">
                  <div className="flex flex-col gap-1">
                    <span className="text-ui-base font-medium text-foreground">Optimization goal</span>
                    <Select value={controller.goal} onValueChange={(v) => controller.setGoal(v as OrvletEngineTuningGoal)} disabled={running}>
                      <SelectTrigger aria-label="Tuning goal" className="w-44" data-testid="orvlet-engine-tuning-goal">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {TUNING_GOALS.map((choice) => (
                          <SelectItem key={choice.value} value={choice.value}>{choice.label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="flex flex-col gap-1">
                    <span className="text-ui-base font-medium text-foreground">Time budget</span>
                    <Select value={controller.budget} onValueChange={(v) => controller.setBudget(v as OrvletEngineTuningBudget)} disabled={running}>
                      <SelectTrigger aria-label="Tuning time budget" className="w-56" data-testid="orvlet-engine-tuning-budget">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {BUDGET_CHOICES.map((choice) => (
                          <SelectItem key={choice.value} value={choice.value}>{`${choice.label} (${choice.minutes})`}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <Button
                    type="button"
                    variant={running ? "outline" : "default"}
                    size="default"
                    disabled={busy && !running}
                    data-testid="orvlet-engine-tune"
                    onClick={() => (running ? controller.cancel() : void controller.start())}
                  >
                    {running ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : null}
                    {running ? "Cancel auto-tune" : "Start auto-tune"}
                  </Button>

                  {profile ? (
                    <span
                      className="rounded-md bg-surface px-2 py-1 text-ui-xs text-foreground-subtle"
                      data-testid="orvlet-engine-tuning-badge"
                      title={`Applied whenever this model loads: ${describeTuningKnobs(profile.chosen)}`}
                    >
                      Tuned for this Mac
                    </span>
                  ) : null}
                  {profile ? (
                    <Button type="button" variant="outline" size="default" disabled={running} data-testid="orvlet-engine-tune-revert" onClick={() => void controller.revert()}>
                      Revert
                    </Button>
                  ) : null}
                </div>

                {/* Safe Frozen-State A/B & Canary */}
                <div className="space-y-1.5 border-t border-border pt-3" data-testid="orvlet-engine-self-tuning">
                  <div className="flex flex-wrap items-end gap-2">
                    <div className="flex flex-col gap-1">
                      <span className="text-ui-base font-medium text-foreground">Test one setting</span>
                      <Select value={controller.candidate} onValueChange={(v) => controller.setCandidate(v as typeof controller.candidate)} disabled={running}>
                        <SelectTrigger aria-label="Settings candidate" className="w-64" data-testid="orvlet-engine-ab-candidate">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {AB_CANDIDATES.map((choice) => (
                            <SelectItem key={choice.value} value={choice.value}>{choice.label}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <Button type="button" variant="outline" size="default" disabled={busy || running} data-testid="orvlet-engine-ab-run" onClick={() => void controller.runAB()}>
                      Compare with current
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="default"
                      disabled={busy || running || !hasAdoptedSetting}
                      title={hasAdoptedSetting ? "Re-verify the adopted setting against the live engine" : "Adopt a setting via Compare with current first"}
                      data-testid="orvlet-engine-ab-canary"
                      onClick={() => void controller.runCanary()}
                    >
                      Re-check adopted setting
                    </Button>
                  </div>
                  <p className="text-ui-xs text-foreground-subtle">
                    Compares one change against your current configuration with an interleaved A/B check before adopting it.
                  </p>
                </div>
              </div>

              {/* Live progress + real-time candidate feed */}
              {running && controller.progress ? (
                <div className="space-y-3 rounded-xl border border-card-border bg-card p-4" data-testid="auto-tune-live-feed">
                  <TuningStageProgress progress={controller.progress} />
                  {controller.progress.candidates.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {controller.progress.candidates.map((cand, idx) => (
                        <span
                          key={idx}
                          className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-ui-xs ${STATUS_CHIP_CLASS[cand.status] ?? STATUS_CHIP_CLASS.baseline}`}
                        >
                          <span>{cand.status === "baseline" ? "Baseline" : describeTuningKnobs(cand.knobs)}</span>
                          <span className="font-mono">({cand.status})</span>
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {controller.progress?.phase === "failed" ? (
                <p className="text-ui-sm text-destructive">{controller.progress.error ?? "Tuning failed."}</p>
              ) : null}
              {controller.progress?.phase === "cancelled" ? (
                <p className="text-ui-sm text-foreground-subtle">Tuning was cancelled; the model keeps its previous settings.</p>
              ) : null}

              {profile ? (
                <div className="space-y-4" data-testid="orvlet-engine-tuning-result">
                  {profile.stale ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-ui-sm text-foreground" data-testid="orvlet-engine-tuning-stale">
                      <span>
                        {profile.staleReasons?.length
                          ? `${profile.staleReasons.join(" ")} Tune again to keep the best settings.`
                          : "The engine or model changed since this was tuned."}
                      </span>
                      <Button type="button" variant="outline" size="sm" disabled={running} data-testid="orvlet-engine-retune" onClick={() => void controller.start()}>
                        Re-tune now
                      </Button>
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-card-border bg-card px-4 py-3 text-ui-sm">
                    <div>
                      <span className="font-medium text-foreground">Applied profile: </span>
                      <span className="text-foreground">{describeTuningKnobs(profile.chosen)}</span>
                    </div>
                    <span className="text-ui-xs tabular-nums text-foreground-subtle">
                      {`${GOAL_LABELS[profile.goal] ?? profile.goal} · ${profile.createdAt.slice(0, 10)} · ${profile.key.chip}`}
                    </span>
                  </div>

                  <TuningExplainabilitySuite
                    profile={profile}
                    disabled={running}
                    onApply={(pick) => void controller.apply(pick)}
                  />
                </div>
              ) : running ? null : (
                <div className="border-t border-border pt-4" data-testid="orvlet-engine-tuning-empty">
                  <Empty
                    icon={<SlidersHorizontalIcon aria-hidden="true" />}
                    title="No saved tuning profile yet"
                    description={`Choose a goal and time budget above, then click Start auto-tune to benchmark ${loadedDisplayName} and save optimal settings for this Mac.`}
                    className="py-5"
                  />
                </div>
              )}

              <TuningHistoryList history={controller.history} />
            </TabsContent>

            <TabsContent value="tasks" className="space-y-5">
              <div className="rounded-xl border border-card-border bg-card p-4">
                <TaskPresetsSection
                  model={loadedModelId}
                  disabled={busy || running}
                  onBusy={setBusy}
                  onError={setError}
                />
              </div>

              {controller.sampling.length > 0 ? (
                <div className="space-y-3 rounded-xl border border-card-border bg-card p-4" data-testid="orvlet-engine-sampling-sources">
                  <p className="text-ui-base font-medium text-foreground">Model-card conformance &amp; sampling overrides</p>
                  <p className="text-ui-sm text-foreground-subtle">
                    {`Effective sampling: ${controller.sampling
                      .map((v) => {
                        const val = v.name === "reasoning" ? (v.value ? "always on" : "per request") : (v.value ?? "engine default");
                        const suffix = val === "engine default" && v.source === "default" ? "" : ` (${v.source})`;
                        return `${v.name} ${val}${suffix}`;
                      })
                      .join(" · ")}`}
                  </p>
                  <ModelCardConformanceNotice
                    model={loadedModelId}
                    sampling={controller.sampling}
                    card={controller.card}
                    disabled={busy || running}
                    onApply={(values) => void controller.applyCardDefaults(values)}
                  />
                  <div className="flex flex-wrap items-end gap-2">
                    {(["temperature", "topP", "topK"] as const).map((key) => (
                      <label key={key} className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                        {key === "temperature" ? "Temperature" : key === "topP" ? "Top-p" : "Top-k"}
                        <Input
                          value={controller.override[key]}
                          placeholder="model card"
                          aria-label={`Override ${key}`}
                          data-testid={`orvlet-engine-override-${key}`}
                          className="w-28"
                          onChange={(e) => controller.setOverride((cur) => ({ ...cur, [key]: e.target.value }))}
                        />
                      </label>
                    ))}
                    <Button size="sm" type="button" variant="outline" data-testid="orvlet-engine-override-save" disabled={busy || running} onClick={() => void controller.saveOverride()}>
                      Override for this model
                    </Button>
                    <Button size="sm" type="button" variant="outline" data-testid="orvlet-engine-override-reset" disabled={busy || running} onClick={() => void controller.resetOverride()}>
                      Reset to model card
                    </Button>
                  </div>
                </div>
              ) : null}
            </TabsContent>
          </Tabs>
        </div>
      )}
    </div>
  );
}
