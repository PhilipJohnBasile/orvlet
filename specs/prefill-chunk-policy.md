# User-Controlled Prefill Chunk Policy Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview

The User-Controlled Prefill Chunk Policy service gives users explicit governance over the prompt prefill chunking strategy for local MLX and llama.cpp model inference runs. In conformance with Orvlet's standalone desktop workbench principles, all chunk sizing, memory watermark calculations, and cache allocation policies execute on the local Apple Silicon or host GPU hardware.

## Key Capabilities

1. **Configurable Chunk Sizes**:
   - Presets: 256, 512, 1024, 2048, 4096 tokens, or Auto-Adaptive.
   - Balances prefill compute throughput against KV-cache memory spikes during massive prompt ingests.

2. **Memory Watermark Estimation**:
   - Computes expected unified memory consumption per chunk size for active model context lengths.
   - Emits memory pressure warnings when prefill chunks exceed safe unified RAM thresholds.

3. **Policy Persistence**:
   - Stores prefill preferences per model architecture (e.g. Llama-3, Qwen-2.5, DeepSeek-Coder).

## Architecture

```
+-------------------------------------------------------------+
|                     Orvlet Workbench                        |
|                                                             |
|  +------------------------------+  +---------------------+  |
|  | PrefillChunkPolicyDialog     |  | Quick Pick          |  |
|  +--------------+---------------+  +----------+----------+  |
|                 |                             |             |
|  +--------------v-----------------------------v----------+  |
|  | PrefillChunkPolicyService                             |  |
|  +--------------+-----------------------------+----------+  |
|                 |                             |             |
|  +--------------v-------------+  +------------v----------+  |
|  | Memory Watermark Estimator |  | KV Cache Allocator    |  |
|  +----------------------------+  +-----------------------+  |
+-------------------------------------------------------------+
```

## Security & Privacy

- All calculations operate on local hardware configuration metrics without cloud reporting.
