# Native Tencent Hy4-Flash Adapter

Status: Implemented (exact `hy_v4_flash.py` native Swift MLX architecture, HyperConnections, Gated MLA with CompressedIndexer, LatentMoE with ClampedSwiGLU and mixed affine + Q2_0 `PackedExperts` quantization, real SSD-offloaded `engram-iq4nl.gguf` + `engram-complete.json` container reader with bounded `pread`/mmap IQ4_NL decoding and LRU hot cache, DFly lossless speculative verification, and catalog metadata for `nace-ai/Hy4-flash-MLX-3.1bit` and `tencent/Hy4-flash`).

## Scope

This specification defines Orvlet's native support for Tencent's **Hy4-Flash** architecture (`tencent/Hy4-flash` and `nace-ai/Hy4-flash-MLX-3.1bit`: 224B total parameters, 64B SSD-offloaded Engram lookup tables, 12B active parameters per token, 1M context window, HyperConnections, Gated Multi-head Latent Attention with CompressedIndexer, LatentMoE feed-forward blocks, and DFly lossless speculative verification) alongside honest Tencent Hy License metadata in the Model library.

Primary implementation files:
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeHy4FlashModel.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeHy4FlashEngramGGUF.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativePopularModelFamiliesRegistration.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeModelCompatibility.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineVisionLoader.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/ArchitectureModelPatches.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/GGUFModelMetadata.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/ModelFit.swift`
- `packages/shared/src/very-large-open-models.ts`
- `packages/shared/src/family-health-board.ts`
- `packages/shared/src/orvlet-engine-vision-residency.ts`

## Architecture Admission Contract

### Admitted Model Types and Architectures

- MLX `config.json` `model_type` values admitted into `LLMTypeRegistry.shared` by `NativeHy4FlashArchitectureRegistration` and listed in `NativeModelFamilies.language`:
  - `hy_v4_flash`
  - `hy4_flash`
  - `hy4`
  - `hy_v4`
  - `hy_v4_vl`
  - `hunyuan_v4_flash`
  - `hunyuan_v4`
- GGUF `general.architecture` values admitted in `GGUFModelMetadata.chatArchitectures`:
  - `hy4`
  - `hy4_flash`
  - `hy_v4_flash`
  - `hunyuan4`
- Conversation stop/EOT candidates registered in `ArchitectureModelPatches.endOfTurnCandidates`:
  - `<|eos|>`, `<｜hy_end▁of▁sentence｜>`, `<｜hy_EOT｜>`
- Reasoning protocol in `NativeModelLoadConfiguration.reasoningConfig`:
  - All admitted Hy4-Flash model types use `.thinkTagsWithEnableThinking`.
- Chat template compatibility (`TemplateCompatibility.normalize` in `MLXTokenizer.swift`):
  - Production `nace-ai/Hy4-flash-MLX-3.1bit/chat_template.jinja` constructs special-token strings with Python single-argument `.format(...)` calls (e.g., `'<｜hy_start{}｜>'.format(HYTK)`), which `swift-jinja` does not implement as a string method. `TemplateCompatibility.normalize` rewrites single-placeholder literal `'<prefix{}suffix>'.format(expr)` (and double-quoted equivalents) to Jinja string concatenation `('<prefix' ~ (expr) ~ 'suffix')` before compilation.

### Configuration Decoding and Refusal Matrix

`NativeHy4FlashContract.decode(_:)` parses top-level and `text_config`-nested `config.json` fields (matching both the production `hy_v4_flash` checkpoint schema in `nace-ai/Hy4-flash-MLX-3.1bit` and standalone/synthetic configs) and validates every invariant before any weight tensor or memory-mapped region is allocated. Invalid configurations fail immediately with `CoreFailure(code: "invalid_model", message: ...)`:

1. **Model type**: must match one of the admitted Hy4-Flash model types (`hy_v4_flash`, `hy4_flash`, `hy4`, `hy_v4`, `hy_v4_vl`, `hunyuan_v4_flash`, `hunyuan_v4`).
2. **Core & Gated MLA + CompressedIndexer geometry**:
   - `num_hidden_layers` in `1...1024`
   - `hidden_size > 0`, `vocab_size > 0`, `intermediate_size > 0`
   - `num_attention_heads > 0`, `num_key_value_heads` in `1...num_attention_heads` with `num_attention_heads % num_key_value_heads == 0`
   - `swa_num_attention_heads > 0` (defaults to `num_attention_heads * 2` or `num_attention_heads`)
   - `qk_nope_head_dim > 0`, `qk_rope_head_dim > 0` (even), `v_head_dim > 0`, `q_lora_rank > 0`, `kv_lora_rank > 0`
   - `swa_qk_nope_head_dim > 0`, `swa_qk_rope_head_dim > 0` (even), `swa_v_head_dim > 0`
   - `sliding_window > 0`
   - `layer_types`: per-layer schedule of `"sliding_attention"` vs `"indexed_attention"` (normalizing `"deepseek_sparse_attention"` and other non-sliding strings to `"indexed_attention"`)
   - `rope_parameters`: per-attention-kind `rope_theta` (`sliding_attention`: default `10_000`, `indexed_attention`: default `10_000_000`)
   - `compressed_indexer_compress_ratio >= 1`, `compressed_indexer_num_attention_heads > 0`, `compressed_indexer_head_dim >= qk_rope_head_dim`, `compressed_indexer_group_topk >= 1`, `candidate_topk = compressed_indexer_group_topk * compressed_indexer_compress_ratio`
   - `max_position_embeddings` in `1...1_048_576` (supports full 1M native context; refuses `<= 0` or `> 1_048_576`).
3. **HyperConnections (`enable_ihc`)**:
   - `hc_mult >= 1` (default `4` when `enable_ihc` is true), `hc_magnitude > 0` (default `2.0`), `hc_eps > 0` (default `1e-6`).
4. **LatentMoE geometry**:
   - `routed_expert_hidden_size` (or `latent_moe_dim` / `moe_latent_dim`) in `1...hidden_size` (compressed latent dimension for routed experts; `1536` on `hy_v4_flash`)
   - `n_routed_experts` (or `num_experts`) `>= 2` (`512` on `hy_v4_flash`)
   - `num_experts_per_tok` (or `moe_topk`) in `1...num_experts` (`16` on `hy_v4_flash`)
   - `moe_intermediate_size > 0` (`1536` on `hy_v4_flash`)
   - `n_shared_experts` (or `num_shared_experts`) `>= 0` (`1` on `hy_v4_flash`)
   - `n_group >= 1`, `topk_group` in `1...n_group`, `norm_topk_prob`, `routed_scaling_factor > 0` (`3.998`), `swiglu_limit > 0` (`10.0`)
   - `mlp_layer_types` (or derived from `first_k_dense_replace` in `0...num_hidden_layers`: layer 0 `"dense"`, layers `1..<42` `"sparse"`).
5. **Mixed Per-Layer Quantization (`quantization` & `conversion_hy4_gsq.json`)**:
   - Parses top-level default quantization (`group_size`, `bits`, `mode`) and per-module overrides in `config.json`:
     - Boolean `false` keeps the module unquantized (e.g., `self_attn.kv_b_proj`, `compressed_indexer.key_gate_projection`, `compressed_indexer.key_value_projection`, `mlp.gate`, and `dfly_layers.*`).
     - `{"mode": "affine", "bits": 4|8, "group_size": 32|64|128}` quantizes the module as `QuantizedLinear`, `QuantizedEmbedding`, or `QuantizedSwitchLinear`.
     - `{"mode": "q2_0", "bits": 2, "group_size": 64}` installs `NativeHy4FlashQ2SwitchLinear` (`PackedExperts` with `U32` weight planes and `F16` scale planes where `biases = -scales` in FP32 during `gatherQuantizedMM`).
   - Also parses `conversion_hy4_gsq.json` when present to verify pack completeness, Q2 expert shard inventory, and `engram-iq4nl.gguf` byte size.
6. **Engram lookup table geometry**:
   - Supports both the production `hy_v4_flash` schema (`engram_layer_ids: [2, 12, 22, 32]` 1-based config layer IDs mapping to 0-based decoder layers `[1, 11, 21, 31]`, `engram_layer_head_vocab_sizes`, `engram_hash_multipliers`, `engram_head_offsets`, `engram_gguf_tables`, `engram_max_ngram_size: 3`, `engram_n_head_per_ngram: 8`, `engram_n_embed_per_ngram: 768`, `engram_pad_id: 120002`, `engram_fp8_embedding: true`, `engram_seed: 0`, `engram_lookup_table_size: 120818`) and standalone per-head `.f32` shard descriptors (`engram_shards`).
7. **DFly speculative verification metadata** (optional):
   - Supports both `speculative_config` + `dfly_target_kv_layers` (`[25, 29, 33, 37, 41]`, `num_speculative_tokens: 5`, `dfly_mask_token_id: 120009`, `dfly_intermediate_size: 9216`) and `dfly_num_draft_layers` / `dfly_block_size` / `dfly_target_layer_ids`.

## Real SSD-Offloaded Engram Container Reader & Production Forward Wiring

Hy4-Flash places 64B parameters (~126.7 GB BF16, compressed to 35.64 GB in `engram-iq4nl.gguf`) in n-gram Engram lookup tables across decoder layers `[1, 11, 21, 31]` (config layer IDs `[2, 12, 22, 32]`). Orvlet streams selected rows on demand from SSD without ever copying the whole table into unified RAM:

- **GGUF v3 + `engram-complete.json` Container Reader (`NativeHy4FlashGGUFEngramReader`)**:
  - Validates `engram-complete.json` (`complete == true`, `source_fp8_roundtrip_baked == false`, `gguf_version == 3`, `block_weights == 32`, `block_bytes == 18`, non-overlapping 32-byte aligned table extents, and exact `output_bytes`) against the binary GGUF v3 header of `engram-iq4nl.gguf` (`GGUF` magic, version 3, tensor count, tensor names `model.layers.{1,11,21,31}.engram_layer.embedding.weight`, 2D dimensions `[headDim, totalRows]`, `gguf_type == 20` for `IQ4_NL`, and `gguf_data0`).
  - Decodes `IQ4_NL` rows on demand via bounded `pread` (or read-only `mmap` with `MADV_WILLNEED`) using the exact 16-entry non-linear codebook `[-127, -104, -83, -65, -49, -35, -22, -10, 1, 13, 25, 38, 53, 69, 89, 113]` and per-32-weight little-endian FP16 scales (`low nibbles` for weights `0..<16`, `high nibbles` for weights `16..<32` in each 18-byte block).
  - Maintains a thread-safe bounded **LRU hot cache** of decoded rows so repeated n-gram rows hit in memory (`hitCount` / `hits`) while cold rows read only the exact 54-byte (or `blocksPerRow * 18`-byte) packed row from SSD (`missCount` / `misses`, `bytesRead`, `rowsFetched`, `stalls`, `stallSeconds` / `stallMs`).
  - Strict non-zero-fill invariant: missing files, header mismatches, truncated files, or out-of-bounds row indices throw `CoreFailure(code: "invalid_model", ...)` immediately and never substitute zeros.
- **Production `NativeHy4FlashEngramLayer` Forward Pass**:
  - Wired directly into `NativeHy4FlashDecoderLayer` at every layer in `engram_layer_ids` (`[1, 11, 21, 31]`):
    1. Builds causal token n-gram history (`[B, T, max_ngram]`) on `cache[0]` (automatically rolled back when `cache.trim(_:)` is called) and masks out `image_token_id`, `video_token_id`, and `engram_pad_id`.
    2. Maps token IDs through the layer's `lookup_table` (`I32 [120818]`), multiplies by the layer's odd 64-bit hash multipliers (from `engram_hash_multipliers` or exact NumPy `PCG64` `default_rng(seed + 10007 * config_layer_id)`), XOR-mixes orders `2...max_ngram`, reduces modulo each head's prime vocabulary size (`engram_layer_head_vocab_sizes`), and adds `engram_head_offsets` to obtain `[B, T, n_heads]` row indices.
    3. Fetches `[B, T, n_heads, head_dim]` embeddings from `NativeHy4FlashGGUFEngramReader` (or attached mmap table), casts to activation dtype, applies `fp8_e4m3_round_trip` when `engram_fp8_embedding` is true, normalizes each head with `lookup_per_head_norms[i]` (`TorchRMSNorm`), and flattens to `[B, T, engram_size]`.
    4. For each HyperConnection stream `c in 0..<hc_mult`, computes `key = norm_key[c](key_projs[c](emb))` and `query = norm_query[c](h[:, :, c])`, scaled dot-product `g = sum(key * query) * hidden^-0.5`, signed square-root `sqrt(max(|g|, 1e-6)) * sign(g)`, and `sigmoid(g)`.
    5. Computes `main = unified_pre_gamma * torch_rms_norm(value_proj(emb), nil)` and `branch[c] = unified_per_hc_scales[c] * main`, adding `gates * main + branch` (masked by `engram_keep`) into the multi-stream residual `h` before attention.
  - `NativeHy4FlashModel.sanitize(weights:)` preserves all `model.layers.<L>.engram_layer.*` tensors so `lookup_table`, `lookup_per_head_norms`, `key_projs`, `value_proj`, `norm_key`, `norm_query`, `unified_pre_gamma`, and `unified_per_hc_scales` load cleanly into the production model.

## HyperConnections, Gated MLA + CompressedIndexer, and LatentMoE Forward

- **HyperConnections (`NativeHy4FlashHyperConnection` & `NativeHy4FlashHyperHead`)**:
  - `embed_tokens(inputs)` is broadcast across `hc_mult` streams (`[B, T, hc_mult, hidden_size]`).
  - Before attention and before MLP, `hc_pre` mixes streams in FP32 (`pre` weights collapse `[B, T, hc_mult, D] -> [B, T, D]`, `post` weights scale the sublayer output `[B, T, D] -> [B, T, hc_mult, D]` before adding back to the multi-stream residual).
  - After all 42 layers, `model.hc_head` collapses `[B, T, hc_mult, D] -> [B, T, D]` before `model.norm` and FP32 `lm_head`.
- **Gated MLA + CompressedIndexer (`NativeHy4FlashAttention` & `NativeHy4FlashCompressedIndexer`)**:
  - Computes `q_resid = q_a_layernorm(q_a_proj(x))`, `q = q_b_proj(q_resid)` split into `[nope, rope]`, and `ckv = kv_a_proj_with_mqa(x)` split into `[kv_a_layernorm(latent), k_rot]`.
  - Applies interleaved-pair `rope_like_torch` to `q_rot` and `k_rot` using the layer's `rope_theta`, updates `NativeHy4FlashKVCache`, and on indexed layers with `S > candidate_topk` pools every `compress_ratio` token keys into gated group keys and recalls the query's own group plus top `group_topk - 1` earlier groups.
  - **Decode-time `kv_b_proj` absorption & native SDPA**: when `kv_b_proj` is a plain `Linear`, `T == 1`, and no sparse recall mask is active (all sliding layers and short-prefix indexed layers), absorbs `w_uk` into `q_nope` and `w_uv` into the post-attention output (`O(1)` decode cost instead of re-projecting all `S` cached tokens through `kv_b_proj`), dispatching `MLXFast.scaledDotProductAttention(..., sinks: learnableSinkParam)` directly on GPU; multi-token prefill and recall-masked paths retain full `kv_b_proj` expansion with `sink_attention_like_torch` for exact reference parity.
  - `NativeHy4FlashRMSNorm` and `NativeHy4FlashTorchRMSNorm` use `MLXFast.rmsNorm` with pre-evaluated unit/weight buffers; `NativeHy4FlashQ2SwitchLinear` supplies pre-cached `NativeHotPathLHSIndexCache` indices on unsorted decode/verify calls.
  - Multiplies attention output by `sigmoid(linear_gate(x))` and projects through `post_proj_norm(o_proj(...))`.
- **LatentMoE (`NativeHy4FlashMoE`)**:
  - `NativeHy4FlashRouter` scores experts in FP32 with `sigmoid(x @ weight.T)`, adds `e_score_correction_bias` for top-k selection (with optional group filtering), normalizes selected sigmoid scores when `norm_topk_prob` is true, and scales by `routed_scaling_factor` (`3.998`).
  - Projects `x` via `routed_expert_down_proj`, evaluates `switch_mlp` with `ClampedSwiGLU(swiglu_limit)` (supporting dense `SwitchLinear`, affine `QuantizedSwitchLinear`, and 2-bit `NativeHy4FlashQ2SwitchLinear`), projects back via `routed_expert_up_proj`, adds `shared_experts(x)`, and normalizes with `combine_output_norm`.

## Verification Scope & Unrun Boundaries

- **Verified offline in unit tests (`NativeHy4FlashTests.swift` and `hy4FlashAndVisionResidency.test.ts`)**:
  - Real `nace-ai/Hy4-flash-MLX-3.1bit` schema decoding (`model_type: "hy_v4_flash"`, nested `text_config`, mixed per-layer affine + `q2_0` quantization, `engram-complete.json`, `conversion_hy4_gsq.json`, `compressed_indexer_*`, `enable_ihc`, 1-based `engram_layer_ids: [2, 12, 22, 32]` -> 0-based `[1, 11, 21, 31]`) and complete refusal matrix.
  - Real `engram-iq4nl.gguf` + `engram-complete.json` header and IQ4_NL row decoding (both on a synthetic IQ4_NL GGUF fixture and read-only header/row check on `$ORVLET_LOCAL_MODELS_DIR/nace-ai--Hy4-flash-MLX-3.1bit/engram-iq4nl.gguf` when mounted), LRU hot cache hit/miss tracking, and non-zero-fill refusals.
  - End-to-end mini `NativeHy4FlashModel` numerical parity against Python `hy_v4_flash.py` across HyperConnections, Gated MLA + CompressedIndexer, Dense MLP + LatentMoE (including `q2_0` `PackedExperts`), and SSD-offloaded IQ4_NL `EngramLayer` with active gated residual, prefill vs cached decode consistency, and telemetry counters (`hits > 0`, `misses > 0`, `bytesRead > 0`, `stallMs >= 0`).
  - Preservation of existing `NativeHy4FlashSyntheticModel` and `NativeHy4FlashDFlySpeculator` lossless temp-0 tests.
- **Unrun in worktree (reserved for quiet-machine M5 Max coordinator verification after merge)**:
  - Engram lookup-table shape fidelity: production `hy_v4_flash` checkpoints may store `model.layers.<L>.engram_layer.lookup_table` with the tokenizer's unpadded token count (e.g., `120818` entries vs `vocab_size = 120832` padded for matmul alignment); `NativeHy4FlashModel.sanitize(weights:)` adopts the checkpoint's exact 1-D `lookup_table` length before parameter verification while `computeRows` maps any token ID outside `0..<table.count` to `padCompressed`.
  - Loading the full 85.5 GB `nace-ai/Hy4-flash-MLX-3.1bit` checkpoint into unified memory and running full-model generation benchmarks.
