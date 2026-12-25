/**
 * The Orvlet Engine card on Settings → Local models (specs/orvlet-engine.md, "Local models page").
 *
 * The engine is Orvlet's own local inference helper. Opening the page reads Main's view of it and
 * never starts it. Start, Stop, Load, Unload, listing the models on this Mac and adding the engine
 * as a provider are each one click; nothing here retries on its own. Load options, Benchmark and
 * Presets are specified in specs/orvlet-engine-runtime-parity.md.
 */
import { useCallback, useEffect, useState } from "react";
import { AlertTriangleIcon, Loader2Icon, PlayIcon, PlusIcon, SlidersHorizontalIcon, SquareIcon } from "lucide-react";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import {
  ORVLET_ENGINE_TEMPLATE_ID,
  formatModelDisplayName,
  type OrvletEngineModel,
  type OrvletEngineSupervisorState,
} from "@orvlet/shared";
import { type OrvletEngineBenchmarkReceipt } from "@orvlet/shared/orvlet-engine-runtime";
import { Button } from "@/components/ui/button.js";
import { getProviderFormLabel, type ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";
import { ProviderLogo } from "@/settings/model-provider-section/ProviderLogo.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { activateOrvletEngineModelForChat } from "@/lib/localModelHandoff.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { OptionalEngineNotice, formatEngineUnavailableText, isEngineMissingFromBuild, plainEngineText, useOptionalEngineNotice } from "@/settings/OptionalEngineNotice.js";
import { OrvletEngineLoadedModelRow, OrvletEngineTuningDisclosure } from "./OrvletEngineLoadedModelRow.js";
import { OrvletEngineModelRow } from "./OrvletEngineModelRow.js";
import { describe, openProvider } from "./localModelsShared.js";
import { describeEngineLoad, engineHeadline, formatBytes } from "./orvletEngineShared.js";
import { OrvletEngineResidentSlots, OrvletEngineStatusDiagnostics } from "./OrvletEngineResidentSlots.js";
import { EngineLoadProgress } from "./EngineLoadProgress.js";
import { DEFAULT_ENGINE_LOAD_CHOICES, speculationSelectionChanged, type EngineLoadChoices } from "./engineRuntimeShared.js";
import { engineLoadRequestWithBudget } from "./engineMemoryBudget.js";
import { EngineStatusLine } from "./EngineStatusLine.js";
import { EngineLoadOptions } from "./EngineLoadOptions.js";
import { OrvletEngineRuntimeDefaults } from "./OrvletEngineRuntimeDefaults.js";
import { MtplxDepthAutotuneDialog } from "./MtplxDepthAutotuneDialog.js";
import { useMtpDepthTuning } from "./useMtpDepthTuning.js";
import { GgufTopologyControls } from "./GgufTopologyTuning.js";
import { QuantizationTradeoffMatrix } from "./QuantizationTradeoffMatrix.v153Row1336.js";
import { SpeedQualityFrontier } from "./SpeedQualityFrontier.js";
import { UnifiedMemoryStackedBar } from "./UnifiedMemoryStackedBar.js";
import { publishObservedEngineState } from "@/status-bar/engineStateBroadcast.js";

export function OrvletEngineCard({
  providers, memoryTotalBytes, onAddAsProvider, onUseInChat, creating, onError, refreshKey, showFrontier = true, isNativeMacShell = false,
}: {
  /** Changes when the page is refreshed, so the card reads the engine state again. */
  refreshKey?: number;
  /** Providers made from the Orvlet Engine template. */
  providers: readonly ProviderSettingsFormProvider[];
  memoryTotalBytes?: number;
  onAddAsProvider: () => void;
  onUseInChat?: (providerId: string, modelId: string, label: string) => void;
  creating: boolean;
  onError: (message: string) => void;
  showFrontier?: boolean;
  /** True in the native OrvletMac WKWebView shell where Electron's Orvlet Engine port is absent. */
  isNativeMacShell?: boolean;
}) {
  const { providerSettingsService } = useServices();
  const { locale } = useOrvletIntl();
  const [state, setState] = useState<OrvletEngineSupervisorState | undefined>(undefined);
  const [models, setModels] = useState<readonly OrvletEngineModel[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [choices, setChoices] = useState<EngineLoadChoices>(DEFAULT_ENGINE_LOAD_CHOICES);
  const [benchmark, setBenchmark] = useState<OrvletEngineBenchmarkReceipt | null>(null);
  const [loadNote, setLoadNote] = useState<string | null>(null);
  const [calibration, setCalibration] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const mtp = useMtpDepthTuning({ state, onState: setState, onError });

  const readState = useCallback(async () => {
    try {
      const next = await providerSettingsService.getOrvletEngineState();
      setState(next);
      publishObservedEngineState(next);
    } catch (error) {
      logger.warn("[OrvletEngineCard] Reading the engine state failed", error);
      setState({ process: "unavailable", detail: describe(error), generation: 0 });
    }
  }, [providerSettingsService]);

  useEffect(() => {
    void readState();
  }, [readState, refreshKey]);

  const run = async (label: string, action: () => Promise<OrvletEngineSupervisorState | void>) => {
    setBusy(label);
    try {
      const next = await action();
      if (next) setState(next);
    } catch (error) {
      onError(`Orvlet Engine: ${describe(error)}`);
      void readState();
    } finally {
      setBusy(null);
    }
  };

  const listModels = () =>
    run("models", async () => {
      setModels(await providerSettingsService.listOrvletEngineModels(true));
      return providerSettingsService.getOrvletEngineState();
    });

  const useModelInChat = (
    modelId: string,
    label: string,
    options?: { model?: OrvletEngineModel; contextTokens?: number; loadOptions?: Parameters<typeof providerSettingsService.loadOrvletEngineModel>[2] },
  ) =>
    void run(`use:${modelId}`, async () => {
      const activated = await activateOrvletEngineModelForChat({
        service: providerSettingsService,
        modelId,
        ...(options?.model ? { engineModel: options.model } : {}),
        currentEngineState: state,
        ...(options?.contextTokens !== undefined ? { contextTokens: options.contextTokens } : {}),
        ...(options?.loadOptions ? { loadOptions: options.loadOptions } : {}),
        locale,
      });
      onUseInChat?.(activated.providerId, activated.modelId, label);
      return activated.engineState;
    });

  const headline = engineHeadline(state);
  const status = state?.process === "running" ? state.status : undefined;
  // Load progress (specs/orvlet-engine-load-progress.md): read every 500 ms only while a load runs.
  const loadView = describeEngineLoad(state?.process === "running" ? state.loadProgress : undefined);
  const loadRunning = loadView?.active === true || (busy?.startsWith("load:") ?? false);
  useEffect(() => {
    if (!loadRunning) return;
    const timer = setInterval(() => void readState(), 500);
    return () => clearInterval(timer);
  }, [loadRunning, readState]);
  const cancelLoad = () =>
    void (async () => {
      setCancelling(true);
      try {
        // Names the model on screen: a view up to 500 ms old never cancels a newer load of another model.
        setState(await providerSettingsService.cancelOrvletEngineLoad(loadView?.model));
      } catch (error) {
        onError(`Orvlet Engine: ${describe(error)}`);
      } finally {
        setCancelling(false);
        void readState();
      }
    })();
  const loaded = status?.model;
  const running = state?.process === "running" || state?.process === "starting";
  const available = state !== undefined && state.process !== "unavailable";
  const missingFromBuild = state?.process === "unavailable" && isEngineMissingFromBuild(state.detail);
  const showOptionalNotice = useOptionalEngineNotice("local-models", missingFromBuild);
  const chatModels = (models ?? []).filter((model) => model.kind === "chat");
  // Row 2200: a model whose trained window reaches past 256K (Flint) unlocks the extended choices.
  const contextModel = chatModels.find((model) => (model.extendedContextTokens ?? model.contextTokens ?? 0) > 262_144) ?? chatModels[0];
  const otherModels = (models ?? []).filter((model) => model.kind !== "chat");

  return (
    <section className="space-y-4" data-testid="orvlet-engine-card" aria-label="Orvlet Engine">
      <MtplxDepthAutotuneDialog result={mtp.result} open={mtp.open} applying={mtp.applying}
        canApply={mtp.canApply} onOpenChange={mtp.setOpen} onApply={() => void mtp.apply()} />
      <div className="space-y-2">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="flex items-center gap-2 text-ui-lg font-medium text-foreground">
            <ProviderLogo templateId={ORVLET_ENGINE_TEMPLATE_ID} label="Orvlet Engine" className="size-5" />
            <span>Orvlet Engine</span>
            {state?.version ? <span className="font-mono text-ui-sm font-normal text-foreground-subtle">v{state.version}</span> : null}
          </h2>
          <p className="mt-1 max-w-[70ch] text-ui-sm text-foreground-subtle">
            Runs local MLX and GGUF models. Listens on loopback only with a fresh key on each start.
          </p>
          {missingFromBuild && showOptionalNotice ? (
            <div className="mt-2.5" data-testid="orvlet-engine-headline"><OptionalEngineNotice /></div>
          ) : missingFromBuild ? (
            <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-ui-sm text-foreground-subtle" data-testid="orvlet-engine-headline">
              <StatusDot tone={headline.tone} /><span>Not included in this build.</span>
            </p>
          ) : state?.process === "unavailable" ? (
            <div role="status" data-testid="orvlet-engine-headline" className="mt-2.5 flex w-full flex-wrap items-center justify-between gap-3 rounded-xl border border-warning/72 bg-[color-mix(in_srgb,var(--color-card)_92%,var(--color-warning)_8%)] px-3.5 py-2.5 text-ui-sm text-foreground dark:border-warning/60 dark:bg-[color-mix(in_srgb,var(--color-card)_84%,var(--color-warning)_16%)]">
              <span className="flex min-w-0 flex-1 items-start gap-2"><AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" /><span>{formatEngineUnavailableText(headline.text, { isNativeMacShell })}</span></span>
              <Button type="button" variant="outline" size="sm" onClick={() => setPendingSettingsSection("modelProvider")}>Choose a model provider</Button>
            </div>
          ) : (
            <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-ui-sm text-foreground-subtle">
              <StatusDot tone={headline.tone} spinning={state?.process === "starting"} />
              <span data-testid="orvlet-engine-headline">
                {plainEngineText(headline.text).split(/(127\.0\.0\.1:[^\s)]+)/g).map((part, idx) =>
                  part.startsWith("127.0.0.1:") ? <span key={idx} className="font-mono text-foreground">{part}</span> : part,
                )}
              </span>
              <span aria-hidden="true" className="text-foreground-subtlest">·</span>
              <span>
                {providers.length > 0
                  ? providers.length === 1 && getProviderFormLabel(providers[0]!).startsWith("Orvlet Engine")
                    ? "Connected as a local provider"
                    : `Used by ${providers.map((provider) => getProviderFormLabel(provider)).join(", ")}`
                  : "No provider uses the engine yet."}
              </span>
            </p>
          )}
        </div>
        {available ? (
          <div className="flex flex-wrap items-center gap-2">
            {running ? (
              <Button type="button" variant="outline" size="default" disabled={busy !== null} data-testid="orvlet-engine-stop"
                onClick={() => void run("stop", () => providerSettingsService.stopOrvletEngine())}>
                {busy === "stop" ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : <SquareIcon data-icon="inline-start" aria-hidden="true" />}
                Stop
              </Button>
            ) : (
              <Button type="button" variant="outline" size="default" disabled={busy !== null} data-testid="orvlet-engine-start"
                onClick={() => void run("start", () => providerSettingsService.startOrvletEngine())}>
                {busy === "start" ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : <PlayIcon data-icon="inline-start" aria-hidden="true" />}
                Start
              </Button>
            )}
            {providers.map((provider) => (
              <Button key={provider.providerId} type="button" variant="outline" size="default" onClick={() => openProvider(provider.providerId)}>
                <SlidersHorizontalIcon data-icon="inline-start" aria-hidden="true" />
                Open provider
              </Button>
            ))}
            {providers.length === 0 ? (
              <Button type="button" size="default" disabled={creating} data-testid={`local-runtime-add-provider-${ORVLET_ENGINE_TEMPLATE_ID}`} onClick={onAddAsProvider}>
                {creating ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : <PlusIcon data-icon="inline-start" aria-hidden="true" />}
                Add as provider
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {available ? (
        <SettingsGroupCard>
          {status ? (
            <div className="space-y-1 border-b border-border py-2 text-ui-sm" data-testid="orvlet-engine-status">
              {loaded ? (
                <OrvletEngineLoadedModelRow
                  loaded={loaded}
                  chatModels={chatModels}
                  busy={busy}
                  mtpTuning={mtp.tuning}
                  mtpApplying={mtp.applying}
                  onUseInChat={onUseInChat}
                  onUseModelInChat={useModelInChat}
                  onToggleMtpTune={() => void (mtp.tuning ? mtp.cancel() : mtp.tune())}
                  onBenchmark={() =>
                    void run("benchmark", async () => {
                      const view = await providerSettingsService.benchmarkOrvletEngineModel({});
                      setBenchmark(view.receipt);
                      return view.state;
                    })
                  }
                  onUnload={() => void run("unload", () => providerSettingsService.unloadOrvletEngineModel(loaded.id))}
                  onCalibrateBusy={(value) => setBusy(value ? "calibrate" : null)}
                  onState={setState}
                  onCalibration={setCalibration}
                  onError={onError}
                />
              ) : loadView?.active ? null : status.loadingModel ? (
                <p className="text-foreground-subtle">Loading {status.loadingModel}…</p>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-foreground-subtle">No model loaded. A request that names a model loads it.</p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="orvlet-engine-open-autotune-unloaded"
                    onClick={() => setPendingSettingsSection("autoTune")}
                  >
                    <SlidersHorizontalIcon data-icon="inline-start" aria-hidden="true" />
                    Open Auto-tune Lab
                  </Button>
                </div>
              )}
              {status.residentSlots ? (
                <OrvletEngineResidentSlots
                  slots={status.residentSlots}
                  primaryLoadedId={loaded?.id}
                  busy={busy}
                  onUnloadSlot={(modelId) =>
                    void run(`unload:${modelId}`, () => providerSettingsService.unloadOrvletEngineModel(modelId))
                  }
                  onUnloadAll={() => void run("unload:all", () => providerSettingsService.unloadOrvletEngineModel())}
                />
              ) : null}
              <EngineStatusLine status={status} />
              <div className="pt-1">
                <UnifiedMemoryStackedBar
                  budgetBytes={status.memory.budgetBytes}
                  processFootprintBytes={status.memory.processFootprintBytes}
                  modelTensorBytes={status.memory.modelTensorBytes}
                  kvCacheBytes={status.memory.kvCacheBytes}
                  reservedBytes={status.memory.reservedBytes}
                  availableBytes={status.memory.availableBytes}
                  mlxPeakBytes={status.memory.mlxPeakBytes}
                  memoryPressure={status.conditions.memoryPressure}
                />
              </div>
              {loadView ? <EngineLoadProgress view={loadView} cancelling={cancelling} onCancel={cancelLoad} /> : null}
              {status.promptCachePressure && status.promptCachePressure.releases > 0 ? (
                <p className="tabular-nums text-foreground-subtle">
                  {`Prompt cache gave back ${formatBytes(status.promptCachePressure.lastReleasedBytes)} on the last memory-pressure ${status.promptCachePressure.lastLevel === 2 ? "critical" : "warning"} (${status.promptCachePressure.releases} release${status.promptCachePressure.releases === 1 ? "" : "s"}, ${formatBytes(status.promptCachePressure.totalReleasedBytes)} total).`}
                </p>
              ) : null}
              {status.promptReuse && status.retainedPromptTokens > 0 ? (
                <p className="tabular-nums text-foreground-subtle">
                  {`Keeps ${status.retainedPromptTokens.toLocaleString()} prompt tokens for the next request (last request reused ${status.lastReusedPromptTokens.toLocaleString()}).`}
                </p>
              ) : null}
              {loaded ? (
                <OrvletEngineTuningDisclosure
                  model={loaded.id}
                  disabled={busy !== null || mtp.tuning}
                  onBusy={(value) => setBusy(value ? "tune" : null)}
                  onError={onError}
                />
              ) : null}
              <GgufTopologyControls state={state} loaded={loaded} disabled={busy !== null || mtp.tuning}
                onState={setState} onError={onError} />
              <OrvletEngineStatusDiagnostics benchmark={benchmark} calibration={calibration} lastError={status.lastError} />
            </div>
          ) : null}
          {models === null ? (
            <div className="flex flex-wrap items-center justify-between gap-2 py-2 text-ui-sm text-foreground-subtle">
              <span>
                {running
                  ? "Installed chat models are listed on request."
                  : "Installed chat models are listed on request; listing starts the engine."}
              </span>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy !== null}
                data-testid="orvlet-engine-list-models"
                onClick={() => void listModels()}
              >
                {busy === "models" ? (
                  <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
                ) : null}
                Show installed models
              </Button>
            </div>
          ) : chatModels.length === 0 ? (
            <p className="py-3 text-ui-sm text-foreground-subtle">
              No MLX or GGUF chat model was found in the Hugging Face cache, LM Studio, Ollama or Orvlet's models
              folder.
            </p>
          ) : (
            <>
            {chatModels.map((model) => {
              const speculationChanged = speculationSelectionChanged(loaded, model.id, choices, models ?? []);
              const handleRowLoad = (action: "load" | "chat") => {
                if (action === "chat" && loaded?.id === model.id && !speculationChanged) {
                  useModelInChat(model.id, formatModelDisplayName(model.name || model.id), { model });
                  return;
                }
                const request = engineLoadRequestWithBudget(model, choices, models ?? []);
                if (request.refusal) { setLoadNote(request.refusal); return; }
                setLoadNote(request.note ?? null);
                if (action === "chat") {
                  useModelInChat(model.id, formatModelDisplayName(model.name || model.id), { model, contextTokens: request.contextTokens, loadOptions: request.options });
                } else {
                  void run(`load:${model.id}`, () => providerSettingsService.loadOrvletEngineModel(model.id, request.contextTokens, request.options));
                }
              };
              return (
                <OrvletEngineModelRow key={model.id} model={model} isLoaded={loaded?.id === model.id || (status?.residentSlots?.some((slot) => slot.id === model.id) ?? false)}
                  canReload={speculationChanged}
                  loading={busy === `load:${model.id}`} usingInChat={busy === `use:${model.id}`} disabled={busy !== null}
                  memoryTotalBytes={memoryTotalBytes} choices={choices}
                  onUseInChat={onUseInChat ? () => handleRowLoad("chat") : undefined}
                  onLoad={() => handleRowLoad("load")} />
              );
            })}
            <EngineLoadOptions choices={choices} model={contextModel!} installedModels={models ?? []} loadNote={loadNote} onChange={setChoices} />
            </>
          )}
          {otherModels.length > 0 ? (
            <p className="py-2 text-ui-sm text-foreground-subtle">
              {`${otherModels.length} other ${otherModels.length === 1 ? "model is" : "models are"} not chat models the engine can run (embedding encoders are served by /v1/embeddings; vision and unsupported architectures are skipped).`}
            </p>
          ) : null}
        </SettingsGroupCard>
      ) : null}
      </div>
      {available ? (
        <OrvletEngineRuntimeDefaults
          models={models}
          memoryTotalBytes={memoryTotalBytes}
          status={status}
          disabled={busy !== null}
          onState={setState}
          onError={onError}
        />
      ) : null}
      {models !== null && chatModels.length > 0 ? (
        // specs/quantization-matrix-v153-row-1097.md: explicit, engine-measured, never starts the engine.
        <QuantizationTradeoffMatrix
          models={models}
          engineRunning={state?.process === "running"}
          disabled={busy !== null || loadRunning || mtp.tuning || mtp.applying}
          onCompare={async (selection) => {
            const view = await providerSettingsService.compareOrvletEngineQuantizations({
              modelIds: [selection.Q4_K_M, selection.Q8_0, selection.BF16],
            });
            setState(view.state);
            return view.receipt;
          }}
        />
      ) : null}
      {/* specs/speed-quality-frontier-row-2926.md: the recorded same-Mac frontier; never starts the engine. */}
      {showFrontier ? <SpeedQualityFrontier /> : null}
    </section>
  );
}
