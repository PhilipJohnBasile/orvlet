# Multi-Image Interleaved Vision Query Pipeline

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
High-throughput interleaved text and multi-image vision-language model (VLM) query pipeline with automated downsampling, dynamic aspect-ratio preservation, and tensor caching.

## Architecture
- **Layer**: `packages/shared/src/models/mlxVlmFeatureCache.ts` defines `VlmImageFeatureCacheKey` and feature entry structures.
- **Service**: `packages/services/src/models/mlxVlmFeatureCacheService.ts` manages tensor feature caching and downscaling.
- **UI**: Visualized via VLM preview cards and multi-modal chat inspector.
- **Specification**: See [specs/mlx-vlm-feature-cache.md](mlx-vlm-feature-cache.md).

## Verification
- Automated test suite: `tests/mlx-vlm-feature-cache.test.ts`.
- Architecture governance: `pnpm architecture:check`.
