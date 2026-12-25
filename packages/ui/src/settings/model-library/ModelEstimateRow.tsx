/**
 * The memory estimate row of a model in Model library (specs/orvlet-engine.md, "Memory estimate"):
 * weights + KV cache at the chosen context + the engine's overhead, against this Mac's memory, with
 * the fit verdict. The verdict comes from the same `estimateModelFit` as every fit badge.
 */
import type { ReactNode } from "react";
import { estimateModelFit, type ModelFitInput, type OrvletEngineModel } from "@orvlet/shared";
import { ModelFitBadge } from "@/settings/local-models/ModelFitBadge.js";
import { estimateRowText, formatBytes } from "./modelLibraryShared.js";
import { ModelHeadroomEstimator } from "./ModelHeadroomEstimator.js";
import { ModelFiveAxisStrip, type ModelRatingAxis, type ModelRatingScores } from "./ModelFiveAxisStrip.js";

/** With `headroomModel` (a Library model), Memory by context follows the row. */
export function ModelEstimateRow({
  fit,
  headroomModel,
  scores,
  highlightAxis,
  specSummary,
  extraDetails,
}: {
  fit: ModelFitInput;
  headroomModel?: OrvletEngineModel;
  scores?: ModelRatingScores;
  highlightAxis?: ModelRatingAxis | null;
  specSummary?: ReactNode;
  extraDetails?: ReactNode;
}) {
  const estimate = estimateModelFit(fit);
  const fullBreakdown = estimateRowText(estimate, fit);
  const displaySummary =
    headroomModel && estimate.requiredBytes !== undefined ? (
      <>
        <span className="font-semibold text-foreground">~{formatBytes(estimate.requiredBytes)}</span>
        <span className="text-foreground-subtle"> RAM</span>
      </>
    ) : (
      fullBreakdown
    );
  const specLine = specSummary ? (
    <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-ui-xs tabular-nums text-foreground-subtlest">
      {specSummary}
    </div>
  ) : null;
  const compactFitSummary = (
    <span
      className="inline-flex shrink-0 items-center gap-2.5"
      data-testid="model-estimate-row"
      data-fit={estimate.level}
    >
      <span className="inline-flex w-[6.75rem] shrink-0 items-center">
        <ModelFitBadge fit={fit} />
      </span>
      {displaySummary ? (
        <>
          <span aria-hidden="true" className="h-3 w-px shrink-0 bg-border" />
          <span
            className="inline-flex min-w-[6.5rem] items-baseline gap-1 font-mono text-ui-xs tabular-nums text-foreground-subtle"
            data-testid="model-estimate-ram"
            title={fullBreakdown ? `${fullBreakdown} — ${estimate.explanation}` : estimate.explanation}
          >
            {displaySummary}
          </span>
        </>
      ) : null}
    </span>
  );
  const combinedDecisionStrip = (
    <ModelFiveAxisStrip
      fit={fit}
      estimate={estimate}
      model={headroomModel}
      scores={scores}
      highlightAxis={highlightAxis}
      mode="headline"
      showMemorySummary={false}
      afterPrimary={compactFitSummary}
    />
  );
  if (!headroomModel || !fit.totalMemoryBytes) {
    return (
      <div className="space-y-1">
        {specLine}
        {combinedDecisionStrip}
      </div>
    );
  }
  const fullRatingsDetails = (
    <div className="space-y-2.5">
      <div className="space-y-1">
        <p className="text-ui-sm font-medium text-foreground-subtle">All rating axes (0–100)</p>
        <ModelFiveAxisStrip
          fit={fit}
          estimate={estimate}
          model={headroomModel}
          scores={scores}
          highlightAxis={highlightAxis}
          mode="full"
          showMemorySummary={false}
        />
      </div>
      {extraDetails ? <div className="border-t border-border pt-2">{extraDetails}</div> : null}
    </div>
  );
  return (
    <div className="space-y-1">
      {specLine}
      <ModelHeadroomEstimator
        model={headroomModel}
        totalMemoryBytes={fit.totalMemoryBytes}
        leading={combinedDecisionStrip}
        extraDetails={fullRatingsDetails}
      />
    </div>
  );
}
