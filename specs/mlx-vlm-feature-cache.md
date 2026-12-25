# MLX VLM: Reusable Image-Encoder / Projector Feature Cache

> **Status: superseded by the native engine implementation.** A work-in-progress simulation of this
> feature was removed on 2026-09-29 because it returned invented results; no TypeScript service, dialog
> or command palette entry exists. The implemented cache is owned by the native engine and serves
> SmolVLM2, Qwen2/2.5/3-VL, Qwen3.5, Gemma 3/4, GLM 5 Next and Qwen3.8-Flash-Next vision paths; it is specified in `specs/orvlet-engine-vlm-feature-cache-v153-row-1041.md`, which
> takes precedence over the design notes below.

Vision-language models (VLMs) process image inputs by passing high-resolution image tensors through a visual encoder (e.g. ViT, SigLIP) followed by a multimodal projector to produce language-model embedding tokens. For multi-turn chats, document queries, and iterative visual prompts, re-computing image embeddings across every turn incurs severe latency and memory bandwidth waste.

This specification details Orvlet's deterministic, bounded, and memory-safe vision feature cache, based on MLX VLM architecture qualifications.

## Invariants & Design Principles

1. **Deterministic Identity (No Path-Only Keying)**:
   - Upstream naive implementations that key purely on file path fail when a file is edited in place, or when different images share a filename.
   - The Orvlet vision cache keys on:
     - Content hash of raw image bytes (SHA-256 / BLAKE3).
     - Model ID and visual encoder architecture.
     - Projector configuration and target token sequence length.
     - Downscaling and detail parameters (`auto`, `low`, `high`, target dimensions).
2. **Buffer Mutation Isolation**:
   - Tensors passed to or returned from the cache are immutable or isolated copies (`Float32Array.slice()`), preventing downstream transformer passes from corrupting cached weights or activations.
3. **Strict Memory Bounding (LRU Eviction)**:
   - The feature cache enforces both an entry limit and a hard byte capacity (default 256 MiB).
   - Once capacity is reached, least recently used entries are evicted deterministically.
4. **Invalidation & Telemetry**:
   - Cache hits, misses, evictions, memory consumption, and hit ratios are tracked.
   - Model unloading or explicit cache clear flushes the cache immediately.

## Key Types

```typescript
export interface VlmImageFeatureCacheKey {
  imageHash: string;
  modelId: string;
  projectorId: string;
  detail: "auto" | "low" | "high";
  targetWidth: number;
  targetHeight: number;
}

export interface VlmProjectedFeatureEntry {
  key: string;
  featureShape: [number, number, number]; // [batch, tokens, dim]
  tokenCount: number;
  memoryBytes: number;
  createdAt: number;
  lastAccessedAt: number;
  accessCount: number;
}

export interface VlmFeatureCacheStats {
  totalEntries: number;
  totalBytes: number;
  maxBytes: number;
  hitCount: number;
  missCount: number;
  evictionCount: number;
}
```
