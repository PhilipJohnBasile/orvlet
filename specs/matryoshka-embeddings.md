# Local Embedding Vector Dimension Projection

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
On-the-fly dimension truncation (Matryoshka Representation Learning) for reduced vector index footprint and faster similarity search with minimal accuracy degradation.

## Architecture
- **Layer**: `packages/shared/src/mlxMultimodalEmbeddings.ts` defines `MultimodalVector` with flexible dimensions and unit normalization.
- **Service**: `packages/services/src/models/mlxMultimodalEmbeddingService.ts` provides vector normalization and dimension truncation.
- **UI**: Embeddings settings card and QuickPick integration.
- **Specification**: See [specs/mlx-multimodal-embeddings.md](mlx-multimodal-embeddings.md).

## Verification
- Automated test suite: `tests/mlx-multimodal-embeddings.test.ts`.
- Architecture governance: `pnpm architecture:check`.
