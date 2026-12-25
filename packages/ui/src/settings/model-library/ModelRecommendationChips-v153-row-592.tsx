import { Button } from "@/components/ui/button.js";
import { ModelEstimateRow } from "./ModelEstimateRow.js";
import { modelSearchRecommendations } from "./modelRecommendations-v153-row-592.js";
import { estimateContextLabel, type EstimateContext } from "./modelLibraryShared.js";
import type { OrvletEngineSearchResult } from "@orvlet/shared";

export function ModelRecommendationChips({
  results,
  memoryTotalBytes,
  estimateContext,
  onSelect,
}: {
  /** Null until an explicit search has returned; an empty array means the search found nothing. */
  results: readonly OrvletEngineSearchResult[] | null;
  memoryTotalBytes: number | undefined;
  estimateContext: EstimateContext;
  /** Selects an already-searched result for the existing Details flow. */
  onSelect: (result: OrvletEngineSearchResult) => void;
}) {
  const recommendations = modelSearchRecommendations(results, memoryTotalBytes, estimateContext);

  if (!results?.length) return null;

  if (!memoryTotalBytes) {
    return (
      <p className="text-ui-sm text-foreground-subtle" data-testid="model-recommendations-unavailable">
        Recommendations are unavailable because this Mac&apos;s memory could not be read.
      </p>
    );
  }

  if (!recommendations.length) {
    return (
      <p className="text-ui-sm text-foreground-subtle" data-testid="model-recommendations-empty">
        No models in these search results have enough fit evidence to recommend at the selected context.
      </p>
    );
  }

  return (
    <section className="space-y-2" aria-labelledby="model-recommendations-heading" data-testid="model-recommendations">
      <div>
        <h3 id="model-recommendations-heading" className="text-ui-sm font-medium text-foreground">
          Recommended from these results
        </h3>
        <p className="text-ui-xs text-foreground-subtle">
          Suggestions use this search&apos;s live results and the selected memory and context estimate. Review Details and license information before downloading.
        </p>
      </div>
      <div className="space-y-2" role="group" aria-label="Models estimated to fit from these search results">
        {recommendations.map(({ result, fit }) => (
          <div key={`${result.source ?? "huggingface"}:${result.format}:${result.id}`} className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label={`Open details for ${result.id}, estimated to fit at the selected context`}
              data-testid="model-recommendation-chip"
              data-repository={result.id}
              data-model-source={result.source ?? "huggingface"}
              onClick={() => onSelect(result)}
            >
              <span>{result.id}</span>
              <span className="text-ui-xs text-foreground-subtle">{result.source === "modelscope" ? "ModelScope" : "Hugging Face"} · {result.format.toUpperCase()}</span>
            </Button>
            <ModelEstimateRow fit={fit} />
            {/* Row 2454: the setting each recommendation loads with on this Mac. */}
            <span className="text-ui-xs text-foreground-subtle" data-testid="model-recommendation-setting">
              {result.quantization ? `${result.quantization} · ` : ""}{estimateContextLabel(estimateContext)}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
