# Orvlet Engine: Native MiMo-V2-Flash Architecture (Row 2526)

Status: Implementing native `mimo_v2_flash` loader, hybrid attention + K/V geometry accounting, MoE routing, safetensors sanitization, and miniature numerical parity suite for row 2526.

## Scope

Xiaomi's `MiMo-V2-Flash` (`model_type: "mimo_v2_flash"`) uses a hybrid sliding-window + full-attention decoder with unequal key/value head widths (`head_dim != v_head_dim`, `swa_head_dim != swa_v_head_dim`), distinct attention/KV head counts between full and sliding layers, optional `attention_value_scale`, partial RoPE, learned attention sink biases, and grouped sigmoid MoE (`noaux_tc`) with shared experts.

While `ModelFit.swift` already lists `"mimo_v2_flash"` in `NativeModelFamilies.language` and pinned `mlx-swift-lm` provides a baseline `MiMoV2FlashModel`, the upstream implementation:
- sets `kvHeads` to `[config.kvHeads]` across all layers (ignoring `swa_num_key_value_heads`),
- ignores `attention_value_scale`,
- dequantizes FP8 `weight_scale_inv` weights into `weight.dtype` instead of `.bfloat16` via `fromFP8`,
- fails to validate optional/partial config fields cleanly, and
- traps via `precondition` when a full-attention layer with `attention_sink_bias` receives a quantized KV cache.

Orvlet registers `NativeMiMoV2FlashModel` (`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeMiMoV2FlashModel.swift`) in `LLMTypeRegistry.shared` via `NativePopularModelFamiliesRegistration`.

## Architecture & Configuration Contract

`NativeMiMoV2FlashConfiguration` decodes Hugging Face and MLX `mimo_v2_flash` `config.json` payloads with bounded validation (`CoreFailure(code: "invalid_input", ...)` on invalid geometry):
- Validates `vocab_size`, `hidden_size`, `num_hidden_layers`, `num_attention_heads`, `num_key_value_heads`, `head_dim`, `v_head_dim` (defaults to `head_dim`), `swa_num_attention_heads`, `swa_num_key_value_heads`, `swa_head_dim`, `swa_v_head_dim` (defaults to `swa_head_dim`), `sliding_window_size`, `partial_rotary_factor` in `(0, 1]`, `layernorm_epsilon` > 0 (falling back to `rms_norm_eps` if present), `max_position_embeddings`.
- Validates `hybrid_layer_pattern` (array of `0` = full attention, `1` = sliding window, length `num_hidden_layers`) and `moe_layer_freq` (array of `0` = dense MLP, `1` = MoE, length `num_hidden_layers`).
- Validates MoE fields (`num_experts_per_tok`, `n_routed_experts`, `moe_intermediate_size`, `n_group`, `topk_group`, `routed_scaling_factor`, `norm_topk_prob`, `n_shared_experts`, `topk_method == "noaux_tc"`, `scoring_func == "sigmoid"`).
- Optional `attention_value_scale`: when non-nil, must be finite and multiplies attention values prior to KV cache update.
- Learned attention sinks: `add_full_attention_sink_bias` and `add_swa_attention_sink_bias` control `attention_sink_bias` `[n_heads]` (kept tolerant if missing during `updateMissing`).

## Hybrid KV Cache & Memory Geometry

- `NativeMiMoV2FlashModel.kvHeads` returns exact per-layer KV head counts (`isSlidingWindow ? swa_num_key_value_heads : num_key_value_heads`).
- `NativeMiMoV2FlashModel.newCache(parameters:)` constructs `KVCacheSimple` or `QuantizedKVCache` for full layers and `RotatingKVCache(maxSize: slidingWindowSize)` for sliding layers via `makeHybridAttentionKVCache`. If `add_full_attention_sink_bias == true` and quantized KV (`kvBits != nil`) is requested, `newCache` refuses cleanly with `CoreFailure(code: "invalid_input", ...)` rather than trapping inside SDPA.
- `ModelFit.swift` (`KVCacheGeometry`):
  - For `mimo_v2_flash`, stores `valueHeadDim` (`v_head_dim`) and `slidingValueHeadDim` (`swa_v_head_dim`) alongside `headDim` and `slidingHeadDim` so full and sliding KV bytes/token price `K + V` (`headDim + valueHeadDim`, `swaHeadDim + swaVHeadDim`) accurately.
  - Quantized KV group validation and asymmetric KV pricing validate divisibility against both `headDim` and `valueHeadDim`.
  - Sets `refusesQuantizedKV = true` when `add_full_attention_sink_bias == true`.

## Weight Sanitization

`NativeMiMoV2FlashModel.sanitize(weights:)`:
1. Block-128 FP8 `weight_scale_inv` dequantization: converts raw FP8 (`uint8`) weights via `fromFP8(_:dtype: .bfloat16)` (or casts floating weights to `.bfloat16`), pads to `[128 * blocks]`, multiplies by broadcast `scale_inv`, and crops to `[m, n]`.
2. Stacks per-expert weights (`model.layers.<i>.mlp.experts.<e>.<gate|up|down>_proj.<weight|scales|biases>`) into `switch_mlp.<proj>.<suffix>`.
3. Strips training/speculation tensors prefixed with `model.mtp`.

## Verification

- `NativeMiMoV2FlashTests.swift`:
  - Registration in `NativeModelFamilies.language` and `LLMTypeRegistry.shared`.
  - Configuration decoding & validation refusals on invalid schedules or expert groups.
  - Exact hybrid `KVCacheGeometry` pricing (full vs sliding KV heads, `head_dim != v_head_dim`, and `add_full_attention_sink_bias` quantized-KV refusal).
  - Weight sanitization (FP8 `weight_scale_inv` block dequantization, expert stacking into `switch_mlp`, `model.mtp*` stripping, `Module.update(..., verify: .all)`).
  - `newCache` hybrid topology + quantized-KV refusal when `add_full_attention_sink_bias == true`.
  - Numerical parity of miniature dense + MoE + sliding-window + full-attention + sink + `attention_value_scale` prefill and multi-step autoregressive decode against an independent Python/NumPy reference (`MLX_ENABLE_TF32=0`, max abs logit diff <= `1e-4`).
- `MiMo-V2.6-Flash` / multi-GB checkpoints remain unrun on disk (no MiMo weights exist under `$ORVLET_LOCAL_MODELS_DIR/`).
