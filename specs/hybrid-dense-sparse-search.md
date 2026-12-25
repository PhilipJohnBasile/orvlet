# Hybrid Dense-Sparse Vector Search with Reciprocal Rank Fusion

> **Status: superseded.** The implemented design is `specs/code-map.md` (Settings → Code map and the
> agent's `CodeMap` tool). The text below is the earlier plan and names files that do not exist.

## Overview
Combines lexical keyword matching with dense embedding vectors using Reciprocal Rank Fusion (RRF) and cosine similarity reranking for robust codebase and documentation search.

## Architecture
- **Layer**: `packages/shared/src/mlxMultimodalEmbeddings.ts` provides `rerankMultimodalCandidates` and `computeCosineSimilarity`.
- **Service**: `packages/services/src/models/mlxMultimodalEmbeddingService.ts` executes hybrid candidate ranking across search sources.
- **UI**: Search results view with confidence ranking badges.
- **Specification**: See [specs/mlx-multimodal-embeddings.md](mlx-multimodal-embeddings.md).

## Verification
- Automated test suite: `tests/mlx-multimodal-embeddings.test.ts`.
- Architecture governance: `pnpm architecture:check`.
