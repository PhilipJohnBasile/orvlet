# Native MLX Swift inclusionAI Ling 3.x / Ring Decoders (Row 3336)

Status: Implemented in pure-CPU-verified native MLX Swift (`OrvletEngine`: `bailing_moe_v3`, `bailing_hybrid`, and `bailing_moe_linear`, recurrent/KV rollback cache, ModelFit memory pricing, and registration). Live GPU qualification against real weights on disk is tracked separately below and unrun in this CPU-only lane.

Part of the Orvlet Engine (`specs/orvlet-engine.md`) and companion to the GGUF `bailingmoe3` specification (`specs/model-family-ling-row2980.md`).

## Scope & Reference Grounding

This specification governs Orvlet Engine's native MLX Swift decoders for the three inclusionAI Ling / Ring hybrid model architectures:

| `config.json` `model_type` | Variant routed | Linear layers | Global layers | Reference authority |
|---|---|---|---|---|
| `bailing_moe_v3` (and `bailing_hybrid` with `BailingMoeV3ForCausalLM` or KDA config keys) | `NativeBailingMoeV3Model` (`bailingMoeV3`) | Kimi Delta Attention (KDA): 3 causal depthwise `Conv1d` + SiLU, L2-normalized Q/K, safe-gate vectorized decay `exp(lower_bound * sigmoid(exp(A_log) * (f + dt_bias)))`, FP32 recurrent state `[B, H, D, D]`, gated RMSNorm `o_norm` | Absorbed Multi-Head Latent Attention (MLA) with interleaved RoPE (`traditional: true`) and optional `g_proj` (`head_wise` or `element_wise`) | **Real on-disk checkpoint verified read-only**: `Models/inclusionAI--Ling-3.0-tiny` (`config.json`, `configuration_bailing_moe_v3.py`, `modeling_bailing_moe_v3.py`, 9,283 indexed safetensors headers across 32 shards) + `mlx_lm/models/bailing_moe_v3.py` |
| `bailing_hybrid` (without `BailingMoeV3ForCausalLM` and without KDA config keys) | `NativeBailingHybridGLAModel` (`bailingHybridGLA`) | Lightning Attention GLA: `query_key_value`, optional QK RMSNorm, partial non-traditional RoPE, per-head slopes `-slopes * (1 - layer_idx / max(1, L - 1) + 1e-5)`, FP32 recurrent state `[B, H, D, D]`, `GroupRMSNorm` (`g_norm`) * `sigmoid(g_proj)` | Absorbed MLA (no `g_proj`, `traditional: rope_interleave`) | **No on-disk checkpoint in this lane** — exact config contract, tensor names, and math grounded strictly in `mlx_lm/models/bailing_hybrid.py` |
| `bailing_moe_linear` | `NativeBailingMoeLinearModel` (`bailingMoeLinear`) | Lightning Attention GLA: `head_dim = hidden_size / num_attention_heads`, optional QK RMSNorm, partial RoPE (`traditional: rope_traditional`), per-head slopes `-slopes * (1 - max(0, layer_idx - 1) / max(1, L - 1) + 1e-5)`, FP32 recurrent state `[B, H, D, D]`, `GroupRMSNorm` (`g_norm`) * `sigmoid(g_proj)` | Standard GQA (`query_key_value`, optional QK RMSNorm, partial RoPE, `dense`) | **No on-disk checkpoint in this lane** — exact config contract, tensor names, and math grounded strictly in `mlx_lm/models/bailing_moe_linear.py` |

Primary implementation files:
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeBailingLing3Models.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativePopularModelFamiliesRegistration.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/ModelFit.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeModelCompatibility.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/ArchitectureModelPatches.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineParsers.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeRecurrentPromptCheckpoints.swift`
- `packages/desktop/native/orvlet-engine/Tests/OrvletEngineTests/NativeBailingLing3Row3336Tests.swift`

## Real On-Disk Checkpoint Schema (`inclusionAI--Ling-3.0-tiny`)

Verified read-only on disk (local `inclusionAI/Ling-3.0-tiny` checkpoint, zero weights modified or loaded on GPU):
- `config.json`: `model_type: "bailing_hybrid"`, `architectures: ["BailingMoeV3ForCausalLM"]`, `vocab_size: 157184`, `hidden_size: 1536`, `intermediate_size: 4608`, `moe_intermediate_size: 512`, `moe_shared_expert_intermediate_size: 512`, `num_hidden_layers: 24`, `layer_group_size: 4` (18 KDA linear layers + 6 MLA global layers at indices `3, 7, 11, 15, 19, 23`), `first_k_dense_replace: 1` (layer 0 dense MLP, layers `1...23` sparse MoE), `num_attention_heads: 16`, `num_key_value_heads: 16`, `head_dim: 128`, `q_lora_rank: 256`, `kv_lora_rank: 512`, `qk_nope_head_dim: 128`, `qk_rope_head_dim: 64`, `qk_head_dim: 192`, `v_head_dim: 128`, `gated_attention_proj_granularity_type: "head_wise"`, `short_conv_kernel_size: 4`, `kda_safe_gate: true`, `kda_lower_bound: -5`, `no_kda_lora: true`, `num_experts: 128`, `num_experts_per_tok: 8`, `num_shared_experts: 1`, `n_group: 8`, `topk_group: 4`, `routed_scaling_factor: 2.5`, `score_function: "sigmoid"`, `norm_topk_prob: true`, `moe_router_enable_expert_bias: true`, `rope_interleave: true`, `rope_theta: 6000000`, `rms_norm_eps: 1e-6`, `max_position_embeddings: 131072`, `eos_token_id: 156895` (`<|role_end|>`), `tie_word_embeddings: false`, `torch_dtype: "bfloat16"`.
- `model.safetensors.index.json` (9,283 tensors across 32 shards):
  - Global: `model.word_embeddings.weight` `[157184, 1536]`, `model.norm.weight` `[1536]`, `lm_head.weight` `[157184, 1536]`.
  - KDA layers (`0,1,2,4,5,6,...`): `attention.{q,k,v,f,g}_proj.weight` `[2048, 1536]`, `attention.b_proj.weight` `[16, 1536]`, `attention.{q,k,v}_conv1d.weight` `[2048, 1, 4]` (PyTorch layout), `attention.A_log` `F32 [16]`, `attention.dt_bias` `F32 [2048]`, `attention.o_norm.weight` `[128]`, `attention.o_proj.weight` `[1536, 2048]`.
  - MLA layers (`3,7,11,15,19,23`): `attention.q_a_proj.weight` `[256, 1536]`, `attention.q_a_layernorm.weight` `[256]`, `attention.q_b_proj.weight` `[3072, 256]`, `attention.kv_a_proj_with_mqa.weight` `[576, 1536]`, `attention.kv_a_layernorm.weight` `[512]`, `attention.kv_b_proj.weight` `[4096, 512]`, `attention.g_proj.weight` `[16, 1536]`, `attention.dense.weight` `[1536, 2048]`.
  - Dense MLP (layer 0): `mlp.{gate_proj,up_proj,down_proj}.weight`.
  - Sparse MoE (layers 1–23): `mlp.experts.{0..127}.{gate_proj,up_proj,down_proj}.weight`, `mlp.gate.weight` `[128, 1536]`, `mlp.gate.expert_bias` `F32 [128]`, `mlp.shared_experts.{gate_proj,up_proj,down_proj}.weight`.

## Configuration Decoding & Refusal Contract

`NativeBailingConfiguration.decode(_:)` validates all invariants before allocating modules or tensors, throwing `CoreFailure(code: "invalid_model", ...)` on any malformed config:
1. `model_type` must be `"bailing_hybrid"`, `"bailing_moe_linear"`, or `"bailing_moe_v3"`.
2. Variant routing for `"bailing_hybrid"` follows `mlx_lm/utils.py`: routes to `.bailingMoeV3` when `architectures` contains `"BailingMoeV3ForCausalLM"` OR any KDA key (`short_conv_kernel_size`, `kda_safe_gate`, `kda_lower_bound`, `no_kda_lora`) is present; otherwise routes to `.bailingHybridGLA`.
3. Positive bounds on `vocab_size`, `hidden_size`, `intermediate_size`, `num_hidden_layers` (`1...512`), `num_attention_heads`, `layer_group_size` (`>= 1`), `rms_norm_eps > 0`, `max_position_embeddings > 0`, and `first_k_dense_replace` (`0...num_hidden_layers`).
4. MoE bounds when sparse layers exist (`num_experts > 0`): `num_experts_per_tok` in `1...num_experts`, `moe_intermediate_size > 0`, `n_group >= 1`, `num_experts % n_group == 0`, `topk_group` in `1...n_group`, finite `routed_scaling_factor`, valid `score_function` (`"sigmoid"` or `"softmax"`).
5. Variant-specific checks:
   - `bailingMoeV3`: `head_dim > 0`, `short_conv_kernel_size` in `2...64`, `kda_safe_gate == true`, finite `kda_lower_bound < 0`, `kv_lora_rank > 0`, `qk_nope_head_dim > 0`, `qk_rope_head_dim > 0` (even), `v_head_dim > 0`, `rope_interleave == true`, optional `gated_attention_proj_granularity_type` in `{nil, "head_wise", "element_wise"}`. Supports both `no_kda_lora == true` (`f_proj`/`g_proj`) and `no_kda_lora == false` (`f_a_proj`/`f_b_proj`, `g_a_proj`/`g_b_proj`).
   - `bailingHybridGLA`: `head_dim > 0`, `group_norm_size >= 1` dividing `num_attention_heads * head_dim`, rotary dim `int(head_dim * partial_rotary_factor)` positive, even, `<= head_dim`, plus MLA dimensions (`kv_lora_rank`, `qk_nope_head_dim`, `qk_rope_head_dim` even, `v_head_dim`).
   - `bailingMoeLinear`: `num_key_value_heads > 0` dividing `num_attention_heads`, `hidden_size % num_attention_heads == 0`, `group_norm_size >= 1` dividing `hidden_size`, rotary dims positive and even for both global (`head_dim`) and linear (`hidden_size / num_attention_heads`) layers.

## Layer Execution & Weight Sanitization

- **Global/Linear layer schedule**:
  `isGlobal(layerIdx) = ((layerIdx + 1) % layer_group_size == 0) || (layerIdx >= (num_hidden_layers / layer_group_size) * layer_group_size)`.
- **KDA (`BailingKDA`)**:
  - Concatenates causal history `[B, kernel-1, 3*width]` from `MambaCache[0]` with current `q|k|v` projections, runs depthwise `Conv1d` + SiLU, normalizes `q`/`k` via L2 norm (`rms_eps = 1e-6 / head_dim`, folding `head_dim^-0.5` into `q`), computes FP32 decay `g = exp(lower_bound * sigmoid(exp(A_log) * (f + dt_bias)))` and `beta = sigmoid(b_proj(x))`.
  - Runs pure-MLX FP32 step recurrence on CPU (`Device.defaultDevice().deviceType != .gpu`), non-32-aligned `head_dim`, masked prompts, or when recording per-token speculative rollback checkpoints; dispatches `NativeGlm5NextKDA.update` Metal kernel on unmasked 32-aligned GPU passes.
- **Lightning Attention GLA (`BailingLightningAttention`)**:
  - Uses Alibi-style slopes `-slopes * layer_factor`, optional QK RMSNorm, partial RoPE anchored to the cache's authoritative sequence offset (read from the first `KVCacheSimple` layer when present so rollback keeps RoPE positions bit-exact), FP32 recurrent state `[B, H, head_dim, head_dim]` in `MambaCache[1]` (with a 1-element zero sentinel in `MambaCache[0]`), chunked centered-rank prefill (`C <= 128`) or step recurrence when capturing speculative checkpoints, and `GroupRMSNorm(out) * sigmoid(g_proj(x))` followed by `dense`.
- **Absorbed MLA (`BailingMLA`)**:
  - Uses `BailingMultiLinear` / `BailingQuantizedMultiLinear` (`Quantizable` / `Quantized`) with `transpose: Bool` for `embed_q` and `unembed_out`, caching `(kv_latent [B, 1, S, kv_lora_rank], k_rope [B, 1, S, qk_rope_head_dim])` in `KVCacheSimple`.
  - `L == 1` absorbs `embed_q` into `q_nope` and `unembed_out` after SDPA; `L > 1` expands `kv_latent` into `keys`/`values` before SDPA. Applies YaRN `mscale` when `rope_scaling` specifies `factor > 1` and `mscale_all_dim != 0`.
- **Weight sanitization (`sanitize(weights:)`)**:
  - Drops `lm_head.weight` when `tie_word_embeddings == true`.
  - Drops trailing MTP layers (`model.layers.<L>.*` where `L >= num_hidden_layers`).
  - Stacks per-expert tensors `mlp.experts.{0..<E}.{gate_proj,up_proj,down_proj}.{weight,scales,biases}` into `mlp.switch_mlp.*`.
  - Maps `mlp.gate.weight` -> `mlp.gate.gate_proj.weight` and `mlp.gate.bias` -> `mlp.gate.gate_proj.bias` (preserving pre-mapped `mlp.gate.gate_proj.*` keys when already present).
  - Splits `attention.kv_b_proj.weight` into `attention.embed_q.weight` (`[H, kv_lora_rank, qk_nope]`) and `attention.unembed_out.weight` (`[H, v_head_dim, kv_lora_rank]`) while preserving pre-split `embed_q`/`unembed_out` weights.
  - Transposes PyTorch `[C, 1, K]` `*_conv1d.weight` tensors to MLX `[C, K, 1]`.
  - For `bailing_moe_linear` with `norm_head == true`: applies column-wise L2 normalization (`axis: 0`, `+ 1e-7`) to `lm_head.weight`.

## Recurrent/KV Cache Rollback Contract

- Every linear layer allocates `MambaCache()` (slot 0 = packed conv history or 1-element GLA sentinel; slot 1 = FP32 recurrent matrix `[B, H, D, D]`) and every global layer allocates `KVCacheSimple()`.
- Because the cache list contains only `MambaCache` and `KVCacheSimple`, it satisfies BOTH `NativeRecurrentCheckpoints.recurrentLayers(_:)` (hybrid prompt-prefix caching via `NativeBailingPromptReuse`) AND `MLXLMCommon.rewindSpeculativePromptCache`.
- All three decoders conform to `SpeculativeCacheRewindModel` (`maximumNativeTargetCacheRewind = 8`).
- `NativeBailingRollbackSession` provides transactional verification and rollback over `[KVCache]`:
  - `snapshot()` / `restore(_:)`: captures and restores exact KV offset (via `KVCacheSimple.trim`) and recurrent slot arrays + `offset` on every `MambaCache` layer.
  - `runVerifyForward(model:tokens:)` + `commitVerify(keptTokens:)` / `abortVerify()`: records exact per-prefix (`1...blockLength`) recurrent checkpoints inside `MambaCache.orvletSaveSpeculativeCheckpoints`, trims global KV caches by `blockLength - keptTokens`, and restores the exact kept-prefix recurrent state and offset so subsequent decoding matches a clean sequential forward to `< 1e-5`.

## ModelFit Pricing, Registration, & Chat Conventions

- `NativeModelFamilies.language` includes `"bailing_hybrid"`, `"bailing_moe_linear"`, and `"bailing_moe_v3"`, registered in `LLMTypeRegistry.shared` by `NativeBailingLing3ArchitectureRegistration` (invoked from `NativePopularModelFamiliesRegistration.registerAll()` and `EngineVisionLoader.load`).
- `KVCacheGeometry(config:)` prices:
  - `bailing_moe_v3` & KDA `bailing_hybrid`: KDA recurrent state `(short_conv_kernel_size - 1) * 3 * heads * head_dim * 2 + heads * head_dim * head_dim * 4` per linear layer + compressed MLA KV `(kv_lora_rank + qk_rope_head_dim) * 2` bytes/token per global layer (`refusesQuantizedKV = true`).
  - Non-V3 GLA `bailing_hybrid`: GLA FP32 state `heads * head_dim * head_dim * 4` per linear layer + compressed MLA KV `(kv_lora_rank + qk_rope_head_dim) * 2` bytes/token per global layer (`refusesQuantizedKV = true`).
  - `bailing_moe_linear`: GLA FP32 state `heads * (hidden / heads)^2 * 4` per linear layer + standard GQA KV per global layer.
- `ChatConventionsRegistry`, `NativeModelLoadConfiguration`, `ArchitectureModelPatches`, and `EngineParsers` cover all three model types (`bailing_hybrid`, `bailing_moe_linear`, `bailing_moe_v3`) with `.glm4` tool calls, `.thinkTagsWithEnableThinking`, and `<|role_end|>` / `<|endoftext|>` / `<|eot_id|>` EOT candidates.

## Verification Scope & Unrun GPU Qualification

- **Verified on pure CPU (`Device.withDefaultDevice(.cpu)`, `MLX_ENABLE_TF32=0`) in `NativeBailingLing3Row3336Tests.swift`**:
  - Numerical parity (`max |diff| < 1e-4`) against deterministic Python `mlx_lm` CPU golden logits across prefill + decode step 1 + decode step 2 for all three variants (`bailing_moe_v3`, `bailing_hybrid`, `bailing_moe_linear`).
  - Prefill + 1-token decode vs full-sequence equivalence, transactional `NativeBailingRollbackSession` (`commitVerify`, `abortVerify`, `snapshot`/`restore`), `NativeRecurrentCheckpoints.recurrentLayers`, and `MLXLMCommon.rewindSpeculativePromptCache` parity (`< 1e-5`).
  - Weight `sanitize(weights:)` parity (expert stacking, `gate.weight -> gate.gate_proj.weight`, `kv_b_proj -> embed_q/unembed_out`, `*_conv1d` axis transposition, MTP layer stripping, `norm_head` normalization).
  - `ModelFit` (`NativeModelFamilies.language`, `KVCacheGeometry`), `NativeModelReadiness`, and `LLMTypeRegistry` registration across all three model types.
  - Real on-disk read-only check against local `inclusionAI/Ling-3.0-tiny` (via `ORVLET_LOCAL_MODELS_DIR`): `config.json` decoding, `NativeModelReadiness` -> `.language`, `KVCacheGeometry`, and header-only verification of all 9,283 indexed safetensors keys/shapes against `NativeBailingMoeV3Model`'s sanitized parameter tree (zero weight bytes loaded).
- **Unrun GPU qualification (deferred to post-merge GPU lane)**:
  - Full-weight GPU load, Metal KDA kernel dispatch (`head_dim = 128`), greedy generation parity vs `mlx_lm.generate`, and tok/s measurement on local `inclusionAI/Ling-3.0-tiny`.
