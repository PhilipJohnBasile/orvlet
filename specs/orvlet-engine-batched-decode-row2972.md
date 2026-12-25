# Shared-Weight Batched Decode Scaling and Hybrid Continuous Batching (Row 2972)

## Scope and Authority

This specification governs concurrent MLX decode scaling, hybrid recurrent/attention batching, batched KV cache management, and temperature-0 bit-exactness across `1`, `2`, `4`, and `8` concurrent requests in `orvlet-engine`. It extends:

- `specs/orvlet-engine.md`
- `specs/orvlet-engine-serving.md`
- `specs/orvlet-engine-mlx-continuous-batching-v153-row-678.md`
- `specs/orvlet-engine-mlx-continuous-batching-v153-row-1120.md`
- `specs/orvlet-engine-qwen35-hybrid-batching-textonly.md`
- `specs/orvlet-engine-hybrid-row-exact-verify-row-2225.md`

## Root-Cause Diagnosis of Prior Batch-4 / Batch-8 Flatline (~58 tok/s)

On 4-bit quantized hybrid and transformer checkpoints (such as `Qwen3.8-27B-4bit`, which combines 48 Gated-DeltaNet recurrent layers and 16 full-attention layers with a 151,936-token vocabulary head), concurrent decode throughput previously flatlined at ~58.1 tok/s at batch 4 and ~58.3 tok/s at batch 8 because five bottlenecks compounded across prefill, decode stepping, and slot retirement:

1. **Non-deterministic per-step row permutation defeated sticky recurrent state reuse (`MLXRowBatchMamba.reusableStack`):**
   Concurrent request tasks waking from `NSCondition.broadcast()` after step $t$ sample their token and re-enter `MLXDecodeBatchCoordinator` for step $t+1$ in arbitrary thread-scheduling order. Because `MLXRowBatchMamba.reusableStack` required `origin.row == index` in arrival order, the probability of an in-place stack hit was $1 / B!$ ($1/24$ at $B = 4$ and $1/40,320$ at $B = 8$). Every miss rebuilt 96 `Concatenate` nodes across all 48 Gated-DeltaNet layers (`convState` + `recState`, ~768 MB of float32 recurrent state at $B = 8$), forced MLX's shape-traced `CompiledDecodeSegment`s to re-bind new input graphs (~14–16 ms CPU build overhead per step instead of ~2.5 ms), and passed $48 \times 8 \times 2 = 768$ per-row slice views into `asyncEval`.
2. **Thread-local float array expansion in `MLXRowExactQuantizedMatvec` caused register pressure at $B = 8$ and un-warmed sub-widths stalled mid-generation:**
   Unpacking 16 quantized nibbles per output row into `thread float wv[results_per_simdgroup][16]` (32–64 float registers per thread on top of `x_thread[16]` and `result[8][RPS]`) spilled registers to thread memory at $B = 8$. In addition, `MLXRowExactQuantizedMatvec.install` only probed all distinct layer dimensions at `widest` (`rows = parallel`), leaving intermediate batch widths (`2 ..< widest`) uncompiled until staggered requests entered decode, causing multi-second on-demand Metal pipeline compilation mid-run.
3. **Full-prompt vocabulary projection (`lm_head`) on `lastTokenOnly: false` during prefill:**
   `MLXDecodeBatchModel` and `NativePromptBoundary` forwarded prompts through `callAsFunction(_:cache:state:)` (`lastTokenOnly: false`) rather than `nextTokenLogits(_:cache:state:)` (`lastTokenOnly: true`) when drafter hidden states were not requested. On a 423-token prompt with a 151,936-entry vocabulary, every prefill forward projected all 423 tokens through `lm_head` (`[1, 423, 151936]`, ~128 MB of logits per request, >1 GB across 8 requests) only to slice the last token `(-1)...` afterward.
4. **Per-layer host-to-device RoPE offset allocations in `MLXRowBatchAttentionCache`:**
   Unlike `MLXDecodeBatchKVCache`, `MLXRowBatchAttentionCache` allocated a new `MLXArray(caches.map { Int32($0.offset) })` on every `ropeOffset` access (twice per full-attention layer, 32 host-to-device buffer allocations per step on a 16-attention-layer hybrid model).
5. **40 ms coalescing timeout stalls upon early slot completion (EOS / length):**
   When one request finished its token loop while peer requests continued decoding, its row remained in `expectedRows`, `expectedMergedRows`, and `mergedRowSeen` (and `activity.active` stayed elevated while the finished request flushed SSE chunks and staged prompt caches). Remaining active rows waited out the full 40 ms coalescing deadline on subsequent steps.

## Architecture and Ownership

1. **Canonical Row Ordering and Sticky Recurrent Stack Reuse (`MLXDecodeBatchCoordinator`, `MLXRowBatchMamba`):**
   - `MLXDecodeBatchCoordinator` orders every coalesced decode batch (`lead` and `leadMerged`) canonically: rows that participated in the previous shared step retain their relative slot order, and newly joining rows are appended in deterministic order by their stable slot sequence number.
   - When the active row set is unchanged between consecutive steps, `MLXRowBatchMamba.reusableStack` hits deterministically (100% hit rate at any batch size $B \in [2, 8]$), feeding the previous step's `merged.state` buffers directly into the next step with zero `Concatenate` dispatches.
   - When a subset of rows from the previous step remains (e.g., after one or more requests hit EOS and evict their slots), `MLXRowBatchMamba` reuses or compacts from the surviving rows without disturbing each request's independent `MambaCache`.
   - `forwardMerged` evaluates the merged recurrent state tensors (`48 × 2 = 96` arrays) and updated attention cache buffers rather than 768 redundant per-row slice views, while still populating each row's individual `MambaCache` slice views for prompt-cache staging or solo continuation.

2. **Batched KV Cache Wrapper and Per-Slot RoPE Offsets (`MLXDecodeBatchKVCache`, `MLXRowBatchAttentionCache`):**
   - Standard transformer attention caches (`KVCacheSimple`, `RotatingKVCache`, and quantized KV caches) and hybrid attention layers share a single precomputed `batchOffset: MLXArray` (`[B]` of `Int32`) per decode step whenever layer offsets match across the model.
   - Heterogeneous prompt lengths and per-slot offsets use `BatchPositionedKVCache` (`.batch(batchOffset)`) for exact per-row RoPE rotation and row-exact vector SDPA (`updateAndAttend`) so each row's attention arithmetic matches $B = 1$ bit-for-bit.
   - Dynamic join and slot eviction on request completion compact the active batch view on the very next step without copying or mutating peer KV buffers.

3. **Single-Read Full-Width Row-Exact Quantized Kernel and Active GDN Projection Installation (`MLXRowExactQuantizedMatvec`):**
   - `orvlet_row_exact_qmv` accumulates directly from the in-register packed weight words (`wreg[row]`) via `orvlet_rx_qdot`, eliminating the 32–64 float `wv` thread array while preserving the exact IEEE-754 floating-point operation order of MLX's 1-row `qmv_fast` kernel for every row.
   - For all batch widths $r \in [2, 8]$, `rowTile(for:)` uses `TILE_M = r` (`nTiles = 1`, `grid.z = 1`) paired with register-lean `RPS = 2` (`NSG = 4`, 40 float registers/thread) when $r > 4$, reading every weight matrix from unified memory **once** per step instead of splitting $B = 8$ into two `grid.z` passes that doubled DRAM traffic.
   - At install time (`MLXRowExactQuantizedMatvec.install`), all distinct projection dimensions are probed and compiled across every batch width $r \in [2, \text{widest}]$ so staggered arrival transitions ($B = 2, 3, \dots, 8$) never trigger mid-request Metal shader compilation stalls.
   - On concurrent batched loads (`requestedSlots > 1`, `unfusePreparedGDN: true`), if a hybrid model (`Qwen35TextModel` / `Qwen35Model`) has prepared a fused Gated-DeltaNet input projection, `MLXRowExactQuantizedMatvec.install` replaces its four named source views (`in_proj_{qkv,z,b,a}` — invalidating the un-wrapped fused cache without duplicating weight storage) so all 48 GDN layers' input projections run on the shared-weight row-exact kernel rather than falling back to 1-row `qmv` $B$ times per step. Solo DFlash2 loads keep `unfusePreparedGDN: false` per `specs/dflash2-speculation.md`.
   - `MLXRowBatchMamba.split` and `MLXRowBatchAttentionCache` / `MLXDecodeBatchKVCache` use batched `MLX.split` views, `innerState()` evaluation, and a lock-light uniform-decode coalescing fast path in `MLXDecodeBatchCoordinator` to minimize per-step graph construction and host scheduling overhead at $B = 8$.

4. **Last-Token Vocabulary Projection on Prefill (`NativePromptBoundary`, `MLXDecodeBatchModel`):**
   - `MLXDecodeBatchModel` and `NativePromptBoundary` implement and forward `nextTokenLogits(_:cache:state:)`.
   - Whenever drafter hidden states (`mtpEmitFlagKey`) are not requested, prompt prefill chunks and single-token decode steps invoke `nextTokenLogits` so models that project only the final sequence position (`Qwen3Model`, `Qwen35TextModel`, `Qwen35Model`) compute `lm_head` only on the last token (`[B, 1, vocabSize]`).

5. **Immediate Slot Retirement on Token-Loop Completion (`MLXDecodeBatchModel`, `MLXDecodeBatchCoordinator`, `NativeAPIGeneration`):**
   - When a request's token generation loop terminates (at `maxTokens`, EOS, stop sequence, or cancellation), it immediately notifies `MLXDecodeBatchModel.retire(cache:)` (and `MLXDecodeBatchActivity` updates active decoding count before post-generation I/O and cache cloning).
   - `retire(cache:)` removes the row from `expectedRows`, `expectedMergedRows`, `mergedRowSeen`, and `rowTickets`, and broadcasts on the coordinator condition variable so remaining active requests proceed immediately without waiting out a coalescing window.

## Verification Contract

- **Temperature-0 Token Identity:** Concurrent decode at $B = 4$ and $B = 8$ across heterogeneous prompt lengths and dynamic slot join/eviction must produce 100% token-for-token identical outputs to serial $B = 1$ decode at `temperature = 0`.
- **Throughput Scaling:** Aggregate decode throughput on 4-bit quantized multi-layer models must scale monotonically with concurrency (`batch 4 > batch 1` and `batch 8 > batch 4`), matching or beating the Row 2972 acceptance targets.
