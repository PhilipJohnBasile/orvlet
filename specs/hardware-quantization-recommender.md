# Automated Hardware-to-Quantization Recommender

> **Status: implemented as a rule-based recommender (ledger row 1241).** A work-in-progress
> simulation of this feature was removed on 2026-09-29 because it returned invented results; the
> `advancedModelInference` files, service, inspector and `tests/advanced-model-inference.test.ts`
> that earlier versions of this document named do not exist and are not planned. The behavior is
> specified in [model-quantization-recommendations-v153-row-1241.md](model-quantization-recommendations-v153-row-1241.md)
> (Browse → Details) and [model-quantization-recommendation-row1241.md](model-quantization-recommendation-row1241.md)
> (Library → installed quantization advice).

## Overview

Model library recommends GGUF and MLX quantizations for this Mac from three local facts: physical
(unified) memory and the logical CPU count, read by the local Host, and the thermal state in the
running Orvlet Engine's validated status. The memory fit of each candidate comes from the shared
estimator (`estimateModelFit`, specs/orvlet-engine.md "Memory estimate") at the selected
**Estimate at** context. It is a transparent rule, not a benchmark or a claim of optimal quality or
speed. It does not use a GPU/CPU core split or memory bandwidth.

## Where it lives

- Facts: `packages/services/src/model-provider/providerLocalRuntimeOperations.ts`
  (`getLocalMachineMemory`: `totalBytes`, `logicalCoreCount`, and `platform`/`architecture`, which
  only the Model library's compatibility ranking uses, specs/model-library-multi-hub.md); thermal state from
  `OrvletEngineSupervisorState.status.conditions.thermalState` (`packages/shared/src/orvlet-engine.ts`).
- Rule and candidate choice: `packages/ui/src/settings/model-library/modelQuantizationRecommendation-v153-row-1241.ts`.
- Fit estimate: `packages/shared/src/local-model-fit.ts`.
- UI: `ModelDetailsDialog.tsx` (Quantization for this Mac, the **Recommended for this Mac** variant)
  and `InstalledQuantizationRecommendation.tsx` (Library), both under
  `packages/ui/src/settings/model-library/`.

## Verification

- `packages/ui/test/modelQuantizationRecommendation-v153-row-1241.test.ts`,
  `packages/ui/test/detailsQuantizationRecommendationRow1241.test.tsx`,
  `packages/ui/test/installedQuantizationAdviceRow1241.test.tsx`,
  `packages/services/test/localMachineQuantizationFactsRow1241.test.ts`,
  `packages/services/test/localModelFit.test.ts`.
- Real Electron Model library acceptance on a Mac with the Engine running is a separate gate.
