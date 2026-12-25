// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Loaded model header, action bar (Benchmark, Auto-tune, Unload, Use in chat), and tuning disclosure inside OrvletEngineCard.
import { ChevronRightIcon, GaugeIcon, Loader2Icon, SlidersHorizontalIcon } from "lucide-react";
import type { OrvletEngineModel, OrvletEngineStatus, OrvletEngineSupervisorState } from "@orvlet/shared/orvlet-engine";
import { formatModelDisplayName } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import { EngineW4a8Receipt } from "./EngineW4a8Receipt.js";
import { DraftTreeCalibrateButton } from "./DraftTreeCalibrateButton.js";
import { loadedModelDetails } from "./engineRuntimeShared.js";
import { describe } from "./localModelsShared.js";
import { ModelTuningPanel } from "./ModelTuningPanel.js";
import { formatBinaryBytes, formatTokens } from "./orvletEngineShared.js";

export type LoadedEngineModel = NonNullable<OrvletEngineStatus["model"]>;

export function OrvletEngineLoadedModelRow({
  loaded,
  chatModels,
  busy,
  mtpTuning,
  mtpApplying,
  onUseInChat,
  onUseModelInChat,
  onToggleMtpTune,
  onBenchmark,
  onUnload,
  onCalibrateBusy,
  onState,
  onCalibration,
  onError,
}: {
  readonly loaded: LoadedEngineModel;
  readonly chatModels: readonly OrvletEngineModel[];
  readonly busy: string | null;
  readonly mtpTuning: boolean;
  readonly mtpApplying: boolean;
  readonly onUseInChat?: ((providerId: string, modelId: string, label: string) => void) | undefined;
  readonly onUseModelInChat: (modelId: string, label: string, options?: { model?: OrvletEngineModel }) => void;
  readonly onToggleMtpTune: () => void;
  readonly onBenchmark: () => void;
  readonly onUnload: () => void;
  readonly onCalibrateBusy: (value: boolean) => void;
  readonly onState: (state: OrvletEngineSupervisorState) => void;
  readonly onCalibration: (result: string | null) => void;
  readonly onError: (message: string) => void;
}) {
  const displayName = formatModelDisplayName(loaded.name || loaded.id);
  const details = loadedModelDetails(loaded).filter((detail) => !detail.startsWith("unloads after "));
  const matchedModel = chatModels.find((candidate) => candidate.id === loaded.id);

  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 space-y-0.5">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="font-mono text-ui-base font-semibold text-foreground">{displayName}</span>
          {loaded.name && loaded.name !== displayName ? (
            <span className="truncate font-mono text-ui-xs text-foreground-subtlest" title={loaded.id}>
              {loaded.name.replace(/--/g, "/")}
            </span>
          ) : null}
        </div>
        <p className="text-ui-sm tabular-nums text-foreground-subtle">
          {loaded.format.toUpperCase()}
          {` · ${formatBinaryBytes(loaded.weightsBytes)} · ${formatTokens(loaded.contextTokens)} context · loaded in ${loaded.loadSeconds.toFixed(1)}s`}
          {loaded.supportsTools ? "" : " · no tool calling"}
          {details.map((detail) => ` · ${detail}`).join("")}
        </p>
        <EngineW4a8Receipt receipt={loaded.w4a8Prefill} />
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {loaded.mtpDepth != null ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy !== null || mtpApplying}
            data-testid="orvlet-engine-mtp-tune"
            onClick={onToggleMtpTune}
          >
            {mtpTuning ? "Cancel MTP tuning" : "Tune MTP depth"}
          </Button>
        ) : null}
        {loaded.format === "mlx" && loaded.mtpAssistant ? (
          <DraftTreeCalibrateButton
            model={loaded.id}
            disabled={busy !== null || mtpTuning}
            onBusy={onCalibrateBusy}
            onState={onState}
            onResult={onCalibration}
            onError={(error) => onError(`Orvlet Engine: ${describe(error)}`)}
          />
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy !== null || mtpTuning}
          data-testid="orvlet-engine-benchmark"
          title="Runs three requests of 512 prompt tokens at temperature 0 and saves a receipt. Preparation may verify downloaded model files; large models can take several minutes before timing begins."
          onClick={onBenchmark}
        >
          {busy === "benchmark" ? (
            <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
          ) : (
            <GaugeIcon className="size-3.5 shrink-0" aria-hidden="true" />
          )}
          Benchmark
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="orvlet-engine-open-autotune"
          title="Open the dedicated Auto-tune Lab with interactive charts and task presets"
          onClick={() => setPendingSettingsSection("autoTune")}
        >
          <SlidersHorizontalIcon className="size-3.5 shrink-0" aria-hidden="true" />
          Auto-tune
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy !== null}
          data-testid="orvlet-engine-unload"
          onClick={onUnload}
        >
          Unload
        </Button>
        {onUseInChat ? (
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={busy !== null || mtpTuning}
            data-testid="orvlet-engine-loaded-use-in-chat"
            onClick={() =>
              onUseModelInChat(
                loaded.id,
                displayName,
                matchedModel ? { model: matchedModel } : undefined,
              )
            }
          >
            {busy === `use:${loaded.id}` ? (
              <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
            ) : null}
            Use in chat
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function OrvletEngineTuningDisclosure({
  model,
  disabled,
  onBusy,
  onError,
}: {
  readonly model: string;
  readonly disabled: boolean;
  readonly onBusy: (busy: boolean) => void;
  readonly onError: (message: string) => void;
}) {
  return (
    <details className="group border-t border-border pt-2.5" data-testid="orvlet-engine-tuning-disclosure">
      <summary className="-ml-1 flex cursor-pointer list-none items-center gap-1.5 text-ui-base font-medium text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon className="size-4 shrink-0 text-foreground-subtle transition-transform group-open:rotate-90" aria-hidden="true" />
        <span>Performance tuning &amp; task presets</span>
      </summary>
      <p className="mt-1.5 flex flex-wrap items-center gap-2 text-ui-xs text-foreground-subtle">
        <span>Explore full decision waterfalls, context scaling, and candidate audits in the dedicated workbench.</span>
        <button
          type="button"
          data-testid="orvlet-engine-autotune-hint"
          className="font-medium text-brand hover:underline"
          onClick={() => setPendingSettingsSection("autoTune")}
        >
          Open Auto-tune Lab →
        </button>
      </p>
      <ModelTuningPanel model={model} disabled={disabled} onBusy={onBusy} onError={onError} />
    </details>
  );
}
