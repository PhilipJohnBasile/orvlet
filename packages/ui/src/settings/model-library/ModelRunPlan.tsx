import { useEffect, useState } from "react";
import type { OrvletEngineModelDetails, OrvletEngineDownloadPlan } from "@orvlet/shared";
import { ggufKvCacheBytes, isGgufKvCacheGeometry, type GgufExpertGeometry } from "@orvlet/shared/gguf-geometry";
import { measuredQuantFamilyForRepository } from "@orvlet/shared/measured-quant-choice";
import { planModelRun, type PlanVariant } from "@orvlet/shared/model-run-plan";
import { useOptionalServices } from "@/hooks/useServices.js";
import { ModelPlanCalibrationAction } from "./ModelPlanCalibrationAction.js";
import { modelPlanMeasurements, modelPlanCalibrations } from "./modelPlanMeasurements.js";
import { MEASURED_QUANT_FAMILIES } from "./measuredQuantChoiceData.js";
import { detailsFitInput, servingContext } from "./modelLibraryShared.js";
import type { EstimateContext } from "./modelLibraryShared.js";

export interface ModelRunPlanSelection { key: string; runPlan: OrvletEngineDownloadPlan | null }
export function modelRunPlanSelectionKey(details: OrvletEngineModelDetails, variant: string | undefined,
  context: EstimateContext, memory?: number, budget?: number, disk?: number, download?: number): string {
  return JSON.stringify([details.source ?? "huggingface", details.id, details.revision, variant ?? null, context, memory, budget, disk, download]);
}

/** Model details → "How it will run on this Mac" (specs/model-run-plan.md, row 2760). Shown before the Download button. */
export function ModelRunPlan({ details, variantName, totalMemoryBytes, budgetBytes, freeDiskBytes, estimateContext, engineGeneration, onPlanChange, downloadBytes, onDetailsUpdated }: {
  details: OrvletEngineModelDetails;
  variantName?: string;
  totalMemoryBytes?: number;
  budgetBytes?: number;
  freeDiskBytes?: number;
  estimateContext: EstimateContext;
  engineGeneration?: number;
  onPlanChange?: (selection: ModelRunPlanSelection) => void;
  downloadBytes?: number;
  onDetailsUpdated?: (details: OrvletEngineModelDetails) => void;
}) {
  const geometryService = useOptionalServices()?.modelGeometryService;
  const available = details.variants.filter(entry => !entry.unavailableReason);
  const selected = details.format === "gguf"
    ? variantName ? available.find(entry => entry.name === variantName) : available.toSorted((left, right) => right.totalBytes - left.totalBytes)[0]
    : undefined;
  const source = details.source ?? "huggingface";
  const geometryKey = JSON.stringify([source, details.id, details.revision, selected?.name, selected?.files.map(file => [file.path, file.size])]);
  const [reading, setReading] = useState<{ key: string; geometry: GgufExpertGeometry | null; pending: boolean } | null>(null);
  const geometry = reading?.key === geometryKey ? reading.geometry : null;
  const canRead = Boolean(geometryService && source === "huggingface" && selected?.files.length);
  const geometryPending = canRead && (reading?.key !== geometryKey || reading.pending);
  useEffect(() => {
    if (!geometryService || source !== "huggingface" || !selected?.files.length) return;
    const requestId = crypto.randomUUID(); let active = true;
    setReading({ key: geometryKey, geometry: null, pending: true });
    void geometryService.read({ source, repositoryId: details.id, revision: details.revision, files: selected.files, requestId })
      .then(next => { if (active) setReading({ key: geometryKey, geometry: next, pending: false }); })
      .catch(() => { if (active) setReading({ key: geometryKey, geometry: null, pending: false }); });
    return () => { active = false; void geometryService.cancel(requestId).catch(() => {}); };
  }, [geometryService, geometryKey]);
  const variants: PlanVariant[] =
    details.format === "gguf"
      ? available.filter(entry => !variantName || entry.name === variantName).map((entry) => {
          const fit = detailsFitInput(details, entry, totalMemoryBytes, estimateContext);
          const useGeometry = geometry && selected && entry.name === selected.name;
          const headerCache = useGeometry ? geometry.kvCache : undefined;
          const cache = isGgufKvCacheGeometry(headerCache) ? headerCache : undefined;
          const context = cache ? servingContext("gguf", cache.contextTokens, estimateContext) : fit.contextTokens;
          const perToken = headerCache !== undefined && !cache ? undefined : cache?.bytesPerToken ?? fit.kvCacheBytesPerToken;
          return {
            name: entry.name, format: "gguf" as const, quantization: entry.quantization ?? "unknown", totalBytes: entry.totalBytes, downloadBytes: downloadBytes ?? entry.totalBytes,
            contextTokens: context,
            ...(cache && context !== undefined
              ? { kvBytes: ggufKvCacheBytes(cache, context) }
              : perToken !== undefined && context !== undefined
                ? { kvBytes: perToken * context }
                : {}),
            ...(useGeometry && geometry.routedExpertBytes > 0
              ? { denseBytes: geometry.denseBytes, routedExpertBytes: geometry.routedExpertBytes, largestLayerExpertBytes: geometry.largestLayerExpertBytes }
              : {}),
          };
        })
      : (() => {
          const fit = detailsFitInput(details, undefined, totalMemoryBytes, estimateContext);
          return [{ name: details.id, format: "mlx" as const, quantization: details.quantization ?? "unknown",
            totalBytes: details.weightBytes ?? details.totalBytes, downloadBytes: downloadBytes ?? details.totalBytes, contextTokens: fit.contextTokens,
            ...(fit.kvCacheBytesPerToken !== undefined && fit.contextTokens !== undefined ? { kvBytes: fit.kvCacheBytesPerToken * fit.contextTokens } : {}) }];
        })();
  const family = measuredQuantFamilyForRepository(MEASURED_QUANT_FAMILIES, details.id);
  const measured = modelPlanMeasurements(details, engineGeneration);
  const plan = planModelRun(
    { repositoryId: details.id, variants, mixtureOfExperts: geometry ? geometry.routedExpertBytes > 0 : undefined, ...(geometry && geometry.routedExpertBytes > 0 ? { streamingRoute: "gguf-moe" as const } : {}) },
    { ...(totalMemoryBytes !== undefined ? { totalMemoryBytes } : {}), ...(budgetBytes !== undefined ? { budgetBytes } : {}), ...(freeDiskBytes !== undefined ? { freeDiskBytes } : {}) },
    { measured, calibrated: modelPlanCalibrations(details, engineGeneration), ...(family ? { family } : {}) },
  );
  const selectionKey = modelRunPlanSelectionKey(details, variantName, estimateContext, totalMemoryBytes, budgetBytes, freeDiskBytes, downloadBytes);
  const selection = JSON.stringify({ key: selectionKey, runPlan: plan.loadOptions && plan.variant?.contextTokens && plan.variant.contextTokens >= 512
    ? { revision: details.revision, ...(details.format === "gguf" ? { variant: plan.variant.name } : {}),
      contextTokens: plan.variant.contextTokens, budgetBytes: plan.loadOptions.budgetBytes, expectedResidency: plan.loadOptions.expectResidency }
    : null });
  useEffect(() => { onPlanChange?.(JSON.parse(selection) as ModelRunPlanSelection); }, [selection, onPlanChange]);
  return (
    <section
      className="space-y-1 rounded-lg border border-border px-3 py-2"
      aria-label="How it will run on this Mac"
      data-testid="model-library-run-plan"
      data-speed-kind={plan.speed.kind}
      data-residency={plan.residency}
      data-memory-residency={plan.memory?.residency}
      data-required-bytes={plan.memory?.requiredBytes}
      data-kv-bytes={plan.memory?.kvBytes}
      data-context-tokens={plan.memory?.contextTokens}
      data-runtime-allowance-bytes={plan.memory?.runtimeAllowanceBytes}
      data-budget-bytes={plan.memory?.budgetBytes}
      data-download-bytes={plan.memory?.downloadBytes}
    >
      <h3 className="text-ui-sm font-medium text-foreground">How it will run on this Mac</h3>
      <p className="text-ui-sm text-foreground-subtle">The Engine validates architecture and tensors when loading. Speed is shown only for matching benchmark evidence; a memory fit does not qualify model correctness.</p>
      {geometryPending ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="model-run-plan-reading-headers">
          Reading the selected variant’s expert layout from bounded file-header prefixes…
        </p>
      ) : null}
      {plan.lines.map((line) => (
        <p key={line} className="text-ui-sm text-foreground-subtle">
          {line}
        </p>
      ))}
      {onDetailsUpdated && plan.residency === "resident" ? <ModelPlanCalibrationAction details={details} generation={engineGeneration}
        context={plan.variant?.contextTokens} budget={budgetBytes} onDetailsUpdated={onDetailsUpdated} /> : null}
    </section>
  );
}
