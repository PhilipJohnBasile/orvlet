import type { ReactNode } from "react";
import type { OrvletEngineModel, OrvletEngineSupervisorState } from "@orvlet/shared";
import {
  engineThermalState,
  recommendInstalledQuantizations,
  recommendQuantizationTarget,
  type MacQuantizationProfile,
} from "./modelQuantizationRecommendation-v153-row-1241.js";
import type { EstimateContext } from "./modelLibraryShared.js";
import { UnslothDynamicBadge } from "./QuantAdvisorV3Panel.js";

export function InstalledQuantizationRecommendation({ models, memoryTotalBytes, logicalCoreCount, engine, estimateContext, headerControl }: {
  models: readonly OrvletEngineModel[];
  memoryTotalBytes?: number;
  logicalCoreCount?: number;
  engine?: OrvletEngineSupervisorState;
  estimateContext: EstimateContext;
  headerControl?: ReactNode;
}) {
  const profile: MacQuantizationProfile = {
    totalMemoryBytes: memoryTotalBytes,
    logicalCoreCount,
    thermalState: engineThermalState(engine),
  };
  const target = recommendQuantizationTarget(profile);
  const recommendations = recommendInstalledQuantizations(models, profile, estimateContext);
  return (
    <section
      className="space-y-2 border-t border-border pt-4"
      aria-label="Installed quantization advice"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-ui-base font-medium text-foreground">Quantization advice</h3>
        {headerControl}
      </div>
      {!target ? (
        <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
          Advice needs memory, logical cores and a thermal reading from the refreshed running
          Engine.
        </p>
      ) : (
        <>
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
            Target: MLX {target.mlx} / GGUF {target.gguf}. {target.explanation} Uses the latest
            refreshed Engine reading and the selected estimate context.
          </p>
          {recommendations.length === 0 ? (
            <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
              No installed chat artifact has a known comfortable fit at or below this target.
            </p>
          ) : (
            <ul className="space-y-1 text-ui-sm text-foreground">
              {recommendations.map(({ model, fit }) => (
                <li key={model.id} title={fit.explanation}>
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    <span>
                      {model.format.toUpperCase()} {model.quantization}:{" "}
                      <span className="font-mono">{model.id}</span>
                    </span>
                    <UnslothDynamicBadge quantization={model.quantization} variantName={model.id} />
                  </span>
                  <span className="block text-ui-xs text-foreground-subtle">{fit.explanation}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
