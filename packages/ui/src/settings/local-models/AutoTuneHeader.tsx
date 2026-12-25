// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Model Selector & Engine Status Header for the Auto-tune Lab (specs/engine-model-tuning.md).
import { CheckCircle2Icon, CpuIcon, Loader2Icon, PlayIcon, RefreshCwIcon } from "lucide-react";
import { formatModelDisplayName } from "@orvlet/shared";
import type { OrvletEngineModel, OrvletEngineSupervisorState } from "@orvlet/shared/orvlet-engine";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { engineHeadline, formatBinaryBytes, formatTokens } from "./orvletEngineShared.js";

export interface HardwareSummary {
  chipName?: string;
  totalBytes: number;
}

export function AutoTuneHeader({
  engineState,
  hardware,
  models,
  selectedModelId,
  onSelectModelId,
  loadingModelId,
  refreshing,
  disabled,
  onRefresh,
  onLoadModel,
}: {
  readonly engineState: OrvletEngineSupervisorState | undefined;
  readonly hardware: HardwareSummary | null;
  readonly models: readonly OrvletEngineModel[];
  readonly selectedModelId: string;
  readonly onSelectModelId: (modelId: string) => void;
  readonly loadingModelId: string | null;
  readonly refreshing: boolean;
  readonly disabled: boolean;
  readonly onRefresh: () => void;
  readonly onLoadModel: (modelId: string) => void;
}) {
  const headline = engineHeadline(engineState);
  const loaded = engineState?.process === "running" ? engineState.status?.model : undefined;
  const chatModels = models.filter((m) => m.kind === "chat");
  const selectedIsLoaded = loaded?.id === selectedModelId && Boolean(selectedModelId);
  const selectedModel = chatModels.find((m) => m.id === selectedModelId);
  const unavailable = engineState?.process === "unavailable";

  return (
    <section
      className="space-y-3 border-t border-border pt-4"
      data-testid="auto-tune-header"
      aria-label="Model selector and engine status"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-ui-sm text-foreground-subtle">
            <StatusDot tone={headline.tone} spinning={engineState?.process === "starting"} />
            <span className="font-medium text-foreground">Orvlet Engine</span>
            {engineState?.version ? (
              <span className="font-mono text-ui-xs text-foreground-subtle">{engineState.version}</span>
            ) : null}
            <span aria-hidden="true" className="text-foreground-subtlest">·</span>
            {engineState?.process === "running" ? (
              <span>
                Running on this Mac only (
                <span className="font-mono text-ui-xs text-foreground" data-testid="auto-tune-endpoint">
                  127.0.0.1:{engineState.port ?? "?"}
                </span>
                )
                {engineState.status?.state === "busy" ? " · answering a request" : ""}
                {engineState.status?.batching && engineState.status.batching.running > 1
                  ? ` · ${engineState.status.batching.running} requests together`
                  : ""}
                {engineState.status && engineState.status.requestsWaiting > 0
                  ? ` · ${engineState.status.requestsWaiting} waiting`
                  : ""}
              </span>
            ) : (
              <span>{headline.text}</span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-xs text-foreground-subtle">
            {hardware ? (
              <span className="inline-flex items-center gap-1.5 tabular-nums">
                <CpuIcon className="size-3.5 text-foreground-subtlest" aria-hidden="true" />
                {`${hardware.chipName ?? "Apple Silicon"} · ${formatBinaryBytes(hardware.totalBytes)} unified RAM`}
              </span>
            ) : null}
            {loaded ? (
              <span className="tabular-nums text-foreground" data-testid="auto-tune-loaded-summary">
                {"Loaded: "}
                <span className="font-mono font-medium">{formatModelDisplayName(loaded.name || loaded.id)}</span>
                {` (${loaded.format.toUpperCase()} · ${formatTokens(loaded.contextTokens)} context)`}
              </span>
            ) : (
              <span>No model loaded yet</span>
            )}
          </div>
        </div>

        <Button
          type="button"
          variant="outline"
          size="default"
          className="shrink-0"
          disabled={refreshing || disabled}
          data-testid="auto-tune-refresh"
          onClick={onRefresh}
        >
          {refreshing ? (
            <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
          ) : (
            <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
          )}
          Refresh models
        </Button>
      </div>

      {unavailable ? (
        <p className="text-ui-sm text-foreground-subtle">
          Orvlet Engine is not available in this build. Auto-tune requires the local Orvlet Engine runtime.
        </p>
      ) : (
        <div className="flex flex-wrap items-end gap-2.5 border-t border-border pt-3">
          <div className="flex min-w-0 flex-[1_1_18rem] flex-col gap-1">
            <span className="text-ui-base font-medium text-foreground">Target local model (MLX or GGUF)</span>
            <Select
              value={selectedModelId}
              onValueChange={onSelectModelId}
              disabled={disabled || chatModels.length === 0}
            >
              <SelectTrigger aria-label="Target model for auto-tuning" className="w-full" data-testid="auto-tune-model-select">
                <SelectValue placeholder={chatModels.length === 0 ? "No local MLX or GGUF chat models found" : "Choose a local model"} />
              </SelectTrigger>
              <SelectContent>
                {chatModels.map((model) => {
                  const isLoaded = loaded?.id === model.id;
                  const bytes = isLoaded && loaded.weightsBytes ? loaded.weightsBytes : model.sizeBytes;
                  return (
                    <SelectItem key={model.id} value={model.id}>
                      <span className="font-mono">{formatModelDisplayName(model.id)}</span>
                      {` (${model.format.toUpperCase()} · ${formatBinaryBytes(bytes)})${isLoaded ? " · loaded" : ""}`}
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          </div>

          {selectedModelId && !selectedIsLoaded ? (
            <Button
              type="button"
              variant="default"
              size="default"
              disabled={disabled || loadingModelId !== null}
              data-testid="auto-tune-load-model"
              onClick={() => onLoadModel(selectedModelId)}
            >
              {loadingModelId === selectedModelId ? (
                <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
              ) : (
                <PlayIcon data-icon="inline-start" aria-hidden="true" />
              )}
              {loadingModelId === selectedModelId ? "Loading…" : "Load & prepare for tuning"}
            </Button>
          ) : selectedIsLoaded && selectedModel ? (
            <span className="inline-flex h-7 items-center gap-1.5 px-1 text-ui-xs font-medium text-success" data-testid="auto-tune-ready-badge">
              <CheckCircle2Icon className="size-3.5 shrink-0 text-success" aria-hidden="true" />
              Ready to tune
            </span>
          ) : null}
        </div>
      )}
    </section>
  );
}
