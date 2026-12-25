import { memo, useMemo, type ReactNode } from "react";
import type { ModelFitEstimate, ModelFitInput, OrvletEngineModel } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { formatBytes } from "./modelLibraryShared.js";
import {
  computeModelRatingScores,
  CORE_MODEL_RATING_AXES,
  MODEL_RATING_AXES,
  type ModelRatingAxis,
  type ModelRatingScores,
} from "./modelLibraryRatings.js";

export type { ModelRatingAxis, ModelRatingScores };
export { computeModelRatingScores, MODEL_RATING_AXES };

/** Backwards-compatible alias for callers expecting the original 5-axis shape. */
export type ModelFiveAxisScores = ModelRatingScores;

export function computeModelFiveAxisScores(
  fit: ModelFitInput,
  estimate: ModelFitEstimate,
  model?: OrvletEngineModel,
): ModelFiveAxisScores {
  return computeModelRatingScores({ fit, estimate, model });
}

const CORE_SET = new Set<ModelRatingAxis>(CORE_MODEL_RATING_AXES);
const HEADLINE_AXES: readonly ModelRatingAxis[] = ["overall", "intelligence", "speed", "fit"];
const HEADLINE_SET = new Set<ModelRatingAxis>(HEADLINE_AXES);

function visibleAxesForModel(
  scores: ModelRatingScores,
  model: OrvletEngineModel | undefined,
  highlightAxis: ModelRatingAxis | null | undefined,
  mode: "headline" | "full",
) {
  const isChatLike = !model || model.kind === "chat";
  const filtered = MODEL_RATING_AXES.filter((axis) => {
    const score = scores[axis.key];
    const applicable =
      score !== null ||
      highlightAxis === axis.key ||
      (isChatLike && CORE_SET.has(axis.key));
    if (mode === "headline") {
      if (HEADLINE_SET.has(axis.key)) {
        return isChatLike || applicable;
      }
      return applicable && highlightAxis === axis.key;
    }
    return applicable;
  });
  if (mode === "headline" && highlightAxis) {
    const idx = filtered.findIndex((axis) => axis.key === highlightAxis);
    if (idx > 0) {
      return [filtered[idx]!, ...filtered.slice(0, idx), ...filtered.slice(idx + 1)];
    }
  }
  return filtered;
}

function ModelFiveAxisStripImpl({
  fit,
  estimate,
  model,
  scores: providedScores,
  highlightAxis,
  mode = "full",
  showMemorySummary = true,
  afterPrimary,
}: {
  fit: ModelFitInput;
  estimate: ModelFitEstimate;
  model?: OrvletEngineModel;
  /** Precomputed scores from LibraryTab to avoid redundant work per row. */
  scores?: ModelRatingScores;
  /** Currently active rating sort axis, subtly emphasized so users can scan sort order at a glance. */
  highlightAxis?: ModelRatingAxis | null;
  /** `headline` renders the 4 primary decision axes (+ active sort axis) for scannable rows; `full` renders all 10 axes. */
  mode?: "headline" | "full";
  /** Hide the compact Weights + KV summary when the caller already renders the full estimate line above. */
  showMemorySummary?: boolean;
  /** Optional aligned summary (such as Fit + Memory) placed immediately after the primary sort metric. */
  afterPrimary?: ReactNode;
}) {
  const scores = useMemo(
    () => providedScores ?? computeModelRatingScores({ fit, estimate, model }),
    [providedScores, estimate, fit, model],
  );
  const visibleAxes = useMemo(
    () => visibleAxesForModel(scores, model, highlightAxis, mode),
    [scores, model, highlightAxis, mode],
  );

  if (visibleAxes.length === 0) return null;

  const isHeadline = mode === "headline";
  const isChatLike = !model || model.kind === "chat";

  const renderAxis = (axis: (typeof MODEL_RATING_AXES)[number]) => {
    const score = scores[axis.key];
    const isOverall = axis.key === "overall";
    const isHighlighted = highlightAxis === axis.key;
    const isPrimaryMetric = isHighlighted || (!highlightAxis && isOverall);
    const applicable =
      score !== null ||
      isHighlighted ||
      (isChatLike && CORE_SET.has(axis.key));
    if (isHeadline && !applicable && score === null) {
      return <div key={axis.key} aria-hidden="true" />;
    }
    const displayAxisLabel =
      isHeadline && isOverall && model && model.kind !== "chat"
        ? model.kind === "image" || model.kind === "image-control"
          ? "Image overall"
          : model.kind === "embedding"
            ? "Embedding overall"
            : axis.label
        : axis.label;
    const title =
      score !== null
        ? `${displayAxisLabel}: ${score}/100 — ${axis.description}`
        : `${displayAxisLabel}: ${applicable ? "unavailable" : "not applicable"} — ${axis.description}`;
    return (
      <div
        key={axis.key}
        data-testid={applicable ? `model-rating-${axis.key}` : undefined}
        data-score={score !== null ? String(score) : "unavailable"}
        data-highlighted={isHighlighted ? "true" : undefined}
        className={cn(
          isHeadline
            ? cn(
                "inline-flex min-w-0 items-baseline justify-start gap-1 whitespace-nowrap",
                isPrimaryMetric && (afterPrimary ? "w-[7.25rem] shrink-0" : "min-w-[6.75rem] shrink-0"),
              )
            : "flex min-w-0 flex-col gap-0.5",
        )}
        title={title}
      >
        <dt
          className={cn(
            "truncate leading-4 text-ui-xs",
            !applicable
              ? "text-foreground-subtlest"
              : isHighlighted
                ? "font-medium text-foreground"
                : isPrimaryMetric
                  ? "font-medium text-foreground-subtle"
                  : "text-foreground-subtlest",
          )}
        >
          {displayAxisLabel}
        </dt>
        <dd
          className={cn(
            "font-mono tabular-nums",
            isHeadline ? "text-ui-xs leading-4" : "text-ui-base leading-5",
            score === null
              ? "text-foreground-subtlest"
              : isPrimaryMetric
                ? "font-semibold text-foreground"
                : isHeadline
                  ? "font-normal text-foreground-subtlest"
                  : "font-medium text-foreground",
          )}
        >
          {score !== null ? (
            isHeadline && isPrimaryMetric ? (
              <>
                {score}
                <span className="font-normal text-foreground-subtlest">/100</span>
              </>
            ) : (
              score
            )
          ) : (
            "—"
          )}
        </dd>
      </div>
    );
  };

  if (isHeadline && afterPrimary) {
    const [primaryAxis] = visibleAxes;
    return (
      <div
        data-testid="model-five-axis-strip"
        className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1"
      >
        {primaryAxis ? (
          <dl className="inline-flex shrink-0 items-baseline">
            {renderAxis(primaryAxis)}
          </dl>
        ) : null}
        <span aria-hidden="true" className="h-3 w-px shrink-0 bg-border" />
        {afterPrimary}
      </div>
    );
  }

  const renderedAxes = isHeadline ? visibleAxes.slice(0, 1) : visibleAxes;

  return (
    <div
      data-testid={isHeadline ? "model-five-axis-strip" : "model-rating-full-breakdown"}
      className={cn("space-y-1", !isHeadline && "@container/rating-strip")}
    >
      <dl
        className={cn(
          isHeadline
            ? "inline-flex items-baseline gap-x-2 gap-y-0.5"
            : "grid grid-cols-2 gap-x-5 gap-y-2 @sm/rating-strip:grid-cols-3 @xl/rating-strip:grid-cols-5",
        )}
      >
        {renderedAxes.map((axis) => renderAxis(axis))}
      </dl>
      {showMemorySummary && scores.weightsBytes !== null ? (
        <span className="block text-ui-sm tabular-nums text-foreground-subtle">
          {`Weights ${formatBytes(scores.weightsBytes)}`}
          {scores.kvOverheadBytes !== null && scores.kvOverheadBytes > 0
            ? ` + KV ${formatBytes(scores.kvOverheadBytes)}`
            : ""}
        </span>
      ) : null}
    </div>
  );
}

export const ModelFiveAxisStrip = memo(ModelFiveAxisStripImpl);
