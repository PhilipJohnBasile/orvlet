# Visual Quantization Comparison Matrix

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Side-by-side memory usage, perplexity metrics, and token generation speed benchmarks across model quantization formats (BF16, Q8_0, Q4_K_M, FP8, INT4) allowing users to evaluate trade-offs before downloading model weights.

## Architecture
- **Layer**: `packages/shared/src/advancedModelInference.ts` defines `ModelQuantComparison`.
- **Service**: `packages/services/src/models/advancedModelInferenceService.ts` calculates RAM footprint and speed estimates via `getQuantizationMatrix`.
- **UI**: `packages/ui/src/models/AdvancedModelInferenceInspector.tsx` renders interactive quantization comparison tables and benchmark gauges.
- **Specification**: See [specs/advanced-model-inference.md](advanced-model-inference.md).

## Verification
- Automated test suite: `tests/advanced-model-inference.test.ts`.
- Architecture governance: `pnpm architecture:check`.
