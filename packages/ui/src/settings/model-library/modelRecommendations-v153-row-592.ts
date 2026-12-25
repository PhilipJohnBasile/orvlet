import { recommendSearchResults, searchFitInput, type EstimateContext } from "./modelLibraryShared.js";
import type { ModelFitInput, OrvletEngineSearchResult } from "@orvlet/shared";

const MAX_SEARCH_RECOMMENDATIONS = 3;

/** A live search result with its estimate at the currently selected memory/context settings. */
export interface ModelSearchRecommendation {
  readonly result: OrvletEngineSearchResult;
  readonly fit: ModelFitInput;
}

/**
 * Recommendations are derived only from results returned by an explicit hub search. Keeping the
 * fit input beside each result lets the UI show the same evidence used to rank the suggestion.
 */
export function modelSearchRecommendations(
  results: readonly OrvletEngineSearchResult[] | null,
  memoryTotalBytes: number | undefined,
  estimateContext: EstimateContext,
): ModelSearchRecommendation[] {
  if (!results?.length || !memoryTotalBytes) return [];

  return recommendSearchResults(results, memoryTotalBytes, estimateContext)
    .slice(0, MAX_SEARCH_RECOMMENDATIONS)
    .map((result) => ({
      result,
      fit: searchFitInput(result, memoryTotalBytes, estimateContext),
    }));
}
