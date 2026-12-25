// The fits-this-Mac verdict for a search result opened in Browse → Details (ledger row 2301;
// specs/large-models-model-library-rows-2300-2301.md). It reuses the Details memory estimate (the
// chosen GGUF variant or the MLX folder) and adds this Mac's free disk.
import {
  estimateLargeModelFit,
  estimateModelFit,
  type LargeModelFitEstimate,
  type OrvletEngineGgufVariant,
  type OrvletEngineModelDetails,
} from "@orvlet/shared";
import { detailsFitInput, type EstimateContext } from "./modelLibraryShared.js";

export function largeModelFitForDetails(
  details: OrvletEngineModelDetails,
  variant: OrvletEngineGgufVariant | undefined,
  totalMemoryBytes: number | undefined,
  freeDiskBytes: number | undefined,
  context: EstimateContext,
): LargeModelFitEstimate {
  const input = detailsFitInput(details, variant, totalMemoryBytes, context);
  const fit = estimateModelFit(input);
  return estimateLargeModelFit({
    totalBytes: input.weightsBytes,
    residentBytes: fit.requiredBytes,
    totalMemoryBytes,
    freeDiskBytes,
    residentIncludesKv: fit.kvCacheBytes !== undefined,
    pagingRouteUnknown: true,
  });
}
