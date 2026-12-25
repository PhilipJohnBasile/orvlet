# Chunked Batch Text Embedding Pipeline

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Parallelized batch generation of text embeddings utilizing Apple Silicon unified memory cores and vector arithmetic. Processes workspace documents in streaming batches to build semantic search indexes quickly.

## Architecture
- **Layer**: `packages/shared/src/mlxMultimodalEmbeddings.ts` defines embedding input boundaries and vector models.
- **Service**: `packages/services/src/models/mlxMultimodalEmbeddingService.ts` executes chunked batch embedding generation.
- **UI**: Embedded vector search panel and QuickPick commands.
- **Specification**: See [specs/mlx-multimodal-embeddings.md](mlx-multimodal-embeddings.md).

## Verification
- Automated test suite: `tests/mlx-multimodal-embeddings.test.ts`.
- Architecture governance: `pnpm architecture:check`.
