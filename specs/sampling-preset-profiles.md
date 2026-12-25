# Cross-Model Generation Sampling Preset Profiles

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Save, tune, and switch temperature, Top-P, Min-P, Top-K, Repetition Penalty, and DRY sampling profiles per model to optimize deterministic code generation versus creative brainstorming.

## Architecture
- **Layer**: `packages/shared/src/advancedModelInference.ts` defines `GenerationSamplingPreset`.
- **Service**: `packages/services/src/models/advancedModelInferenceService.ts` maintains presets via `configureSamplingPreset`.
- **UI**: `packages/ui/src/models/AdvancedModelInferenceInspector.tsx` renders sampling parameter sliders and quick-preset switches.
- **Specification**: See [specs/advanced-model-inference.md](advanced-model-inference.md).

## Verification
- Automated test suite: `tests/advanced-model-inference.test.ts`.
- Architecture governance: `pnpm architecture:check`.
