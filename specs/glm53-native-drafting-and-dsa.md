# GLM-5.3 native drafting and sparse attention

## Flash head

The glm5_next target owns the embeddings, output projection and verifier cache. The optional single NextN block owns an independent pooled-index MLA cache. A shifted embedding and corresponding target hidden row are separately RMS-normalized, concatenated and projected by eh_proj. Residual sparse attention and routed MoE precede the shared head norm and borrowed vocabulary projection. Prompt priming and committed-token updates use actual target states. A proposal is emitted only after target verification. Ordinary decoding needs no head.

The loader stages the one trailing decoder layer or an explicitly namespaced mtp head. Indexed reads select individual tensor names. Unfused expert projections and their affine companions are stacked in numeric expert order. Invalid or incomplete weights fail loading. A sidecar must be excluded from ordinary trunk weight selection. No original model file is modified.

Flash NextN proposes one greedy candidate per verification round. The private drafter declares greedy sampling so requests at other temperatures follow the engine's existing sampling admission rules.

## Sparse indexer and placement

For glm_moe_dsa, cache the normalized MLA latent and rotated position key at each layer. Full indexer layers additionally cache one rotated index key per token. The signed head weights combine rectified query/key dot products in float32. Selection excludes future positions, including within a cached prefill chunk. Shared layers reuse the most recent full selection from the same forward. Fit bills the index lane only at full layers.

A contiguous two-rank split can transfer a hidden tensor alone at a full-indexer layer boundary. The receiving stage starts its own selection. Rank agreement, authorization, failure propagation and per-step timing use the existing row 1633 ring. Ordinary single-device loads never initiate pairing.

## Tiled bounded sparse gather and selection export

When multi-token sparse attention (`Q > 1`, `end > index_topk`) runs in `NativeGlmDSAAttention`, materializing a dense `[B, 1, Q, T]` Boolean mask and full-history `[B, H, Q, T]` content/position score matrices scales as `O(Q * T)` (at `Q = 512, T = 1,000,000`, 512M mask entries plus full-history score tensors per layer).

To eliminate the `O(Q * T)` attention blowup:

- Multi-token sparse attention partitions queries into tiles of `Q_tile` rows bounded by `NativeGlmDSAAttention.gatherElementBudget` and gathers only the `K <= index_topk` selected latent and rotated positional-key rows per query tile.
- Absorbed attention scores `embed_q(q_nope)` directly against gathered latents `[B * Q_tile, 1, K, kv_lora_rank]` and applies `unembed_out` to the tile context. Unabsorbed attention runs `kv_b_proj` only on the gathered latent rows `[B * Q_tile, K, kv_lora_rank]` rather than expanding all `T` history tokens.
- Peak attention working memory per tile is bounded to `O(B * Q_tile * K)` in key/score dimensions, independent of history length `T`.
- Per-entry validity and causality (`0 <= idx < end` and `idx <= offset + q_idx`) are enforced directly on the gathered `[B, Q_tile, K]` indices before float32 softmax, matching the dense masked reference within `< 1e-5` on float32 CPU parity fixtures.
- When the indexer runs over `Q > 1` queries, indexer scoring also tiles over queries whenever `[B, index_heads, Q, T]` would exceed the indexer element budget, bounding the causal visibility slice to `[1, 1, Q_tile, T]`.
- `NativeGlmDSAAttention`, `NativeGlmDSABlock`, and `NativeGlmDSAModel` expose optional forward-local `selectionSink` and `reusedSelection` hooks:
  - `selectionSink(layerIndex, queryRange, indices)` exports per-layer, per-query-range top-k selection tensors produced during the forward.
  - Passing a non-nil `reusedSelection` bypasses `NativeGlmDSAIndexer.indices` completely (never computing indexer scores or dense visibility masks) and feeds the supplied indices directly into tiled sparse gather.

Live 1M-context Metal throughput and GPU peak residency remain separate post-training qualification runs; current Wave 4B-2 verification covers CPU float32 synthetic parity against the dense masked reference.

Miniature float32 acceptance uses MLX_ENABLE_TF32=0, reference logit error at most 0.0001, reference top-k membership, and identical greedy draft-verified and ordinary tokens. Real Flash chat, streaming, tools, reasoning history and the memory floor, and real DSA paired-Mac serving and throughput remain separate acceptance criteria.

## Checkpoint formats

The Flash loader accepts the published trailing-layer names and translates the corresponding per-module quantization overrides. The original DSA adapter reads E4M3 weights with float32 scales per 128-by-128 tile and multiplies them by native-precision activations. Converted MLX DSA checkpoints use per-head `embed_q` and `unembed_out` factors for absorbed attention. [Flash weight index](https://huggingface.co/mlx-community/GLM-5.3-Flash-4bit/blob/main/model.safetensors.index.json) · [Original DSA configuration](https://huggingface.co/zai-org/GLM-5.3/blob/main/config.json)

## Miniature Metal receipt, 2026-11-23

One Apple M5 Max running macOS 27.2.1 executed the float32 fixtures with `MLX_ENABLE_TF32=0`. The expected logits and index selections come from the deterministic [NumPy reference](../packages/desktop/native/orvlet-engine/fixtures/glm53/reference.py).

| Comparison | Observed result |
| --- | --- |
| Flash head against NumPy | Maximum absolute logit error 3.5762787e-7 |
| Flash greedy verification against ordinary decoding | 12 of 12 tokens identical after rejecting all 10 proposals. A shared zero projection forced five acceptances in five proposals and again produced 12 of 12 identical tokens. |
| DSA against NumPy | Maximum absolute logit error 5.9604645e-8 for both full and cached forward. Last-token top-two indices matched in order at both full indexers, `[2, 4]` and `[2, 3]`. |
| Packed DSA projections against expanded equivalents | Maximum absolute logit error 5.9604645e-8 for block FP8 and 1.4156103e-7 for affine 4-bit absorbed projections |

Two local engine processes then served the three-layer, 8,256-byte DSA fixture over the explicitly paired loopback ring with `mlx-tp-serve --profile-communication` and rank zero's `--reference`. One authenticated `POST /v1/chat/completions` returned HTTP 200. All three output tokens matched the single-process verifier, the maximum logit difference was 1.4901161e-8, and both ranks reported the same hidden-state digest. Rank zero held 5,632 bytes of weights for layers 0 and 1 plus embedding and output. Rank one held 2,624 bytes for layer 2.

| Step | Wall time (ms) | Compute (ms) | Collectives (ms) |
| --- | ---: | ---: | ---: |
| Prefill, five tokens | 81.42 | 26.88 | 35.34 |
| Decode 1 | 255.66 | 240.70 | 11.07 |
| Decode 2 | 11.25 | 3.58 | 4.01 |

This request used 12 collectives totaling 672 bytes, reached its first token in 81.46 ms and decoded at 7.49 tokens/s on loopback. Physical link timing, full-checkpoint throughput and peak residency require a two-Mac run.
