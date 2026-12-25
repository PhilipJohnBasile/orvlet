<!-- SPDX-License-Identifier: Apache-2.0 -->

# Native long-tail language model decoders and contracts (row 3340)

Part of the Orvlet Engine (`specs/orvlet-engine.md`). This specification governs both the
source-level contract registry (`NativeLongTailLLMRegistry.swift`) and the native MLX Swift
decoders, cache geometry pricing, and on-disk checkpoint adapters (`NativeLongTailLLMModels.swift`,
`ModelFit.swift`, `NativePopularModelFamiliesRegistration.swift`) for the 18 non-Raon long-tail
LLM families (`raon1_mini` remains owned by [row 3355](orvlet-engine-raon1-mini.md)).

## Ownership and boundaries

- **Contract registry**: `NativeLongTailLLMRegistry.swift` preserves the existing normalized
  descriptor, overflow-checked `price(schedule:slots:tokens:scalarBytes:)`, and strict
  `sanitize(shapes:aliases:expected:)` primitives.
- **Native decoders**: `NativeLongTailLLMModels.swift` owns the concrete MLX Swift `LLMModel`
  implementations, custom RoPE/norm/cache primitives, weight sanitizers, and
  `NativeLongTailLLMArchitectureRegistration.register()`.
- **Discovery and fit pricing**: `ModelFit.swift` (`NativeModelFamilies.language` and
  `KVCacheGeometry`) admits all 19 registered model-type identifiers (`nemotron_nas` and
  `nemotron-nas` both map to the Nemotron-NAS decoder) and prices each family's exact cache
  layout, including non-standard schema keys (`num_layers`, `n_layers`, `d_model`, `hidden_dim`,
  `model_dim`, `n_heads`, `num_heads`, `num_kv_heads`, `attn_config.kv_n_heads`, `kv_channels`).
- **Registry wiring**: `NativePopularModelFamiliesRegistration.registerAll()` invokes
  `NativeLongTailLLMArchitectureRegistration.register()`.
- **Standalone/local-first**: Zero network calls, zero telemetry, zero silent fallbacks to
  unrelated architectures.

## Supported families and authoritative references

### A. On-disk checkpoint families (verified against local checkpoint headers via `ORVLET_LOCAL_MODELS_DIR`)

| `model_type` | Reference ground truth | On-disk checkpoint verified | Key architectural details |
| --- | --- | --- | --- |
| `internlm3` | `mlx_lm.models.internlm3`, `rope_utils.DynamicNTKScalingRoPE` | `mlx-community--internlm3-8b-instruct-4bit` (48L, 1111 tensors, 4-bit g64) | GQA + SwiGLU + `NativeDynamicNTKScalingRoPE` (`rope_type: "dynamic"`, `factor: 6.0`, `rope_theta: 50e6`), optional `qkv_bias`/`bias`. |
| `minicpm3` | `mlx_lm.models.minicpm3`, `SuScaledRoPE` | `mlx-community--MiniCPM3-4B-4bit` (62L, 1743 tensors, 4-bit g64) | Non-absorbed MLA (`q_a/q_b/kv_a/kv_b`, `v_head_dim = hidden_size / num_attention_heads`), `SuScaledRoPE` (`longrope`), muP scaling (`scale_emb`, `scale_depth / sqrt(L)`, `hidden_size / dim_model_base` logit division). |
| `youtu_llm` | `mlx_lm.models.youtu_llm`, `configuration_youtu.py` | `mlx-community--Youtu-LLM-2B-4bit` (32L, 903 tensors, 4-bit g64; on-disk `config.json` tags `deepseek_v2` with `architectures: ["YoutuForCausalLM"]`) | Non-absorbed MLA with `q_lora_rank`/`kv_lora_rank`, `rope_interleave`/`rope_traditional`, `YaRN` RoPE, `tie_word_embeddings` (drops `lm_head.{weight,scales,biases}` when tied). |
| `mellum` | `mlx_lm.models.mellum` | `mlx-community--Mellum2-12B-A2.5B-Instruct-4bit` (28L, 791 tensors, 4-bit g64 + 8-bit `mlp.gate`); note `JetBrains--Mellum-4b-base` is `model_type: "llama"` | Hybrid 3:1 `sliding_attention` (`RotatingKVCache`, window 1024) + `full_attention`, per-head `q_norm`/`k_norm`, per-layer-type `rope_parameters` (YaRN full + default sliding), `SwitchGLU` softmax MoE (`num_experts: 64`, `top_k: 8`, `norm_topk_prob`). |
| `exaone` | `mlx_lm.models.exaone` | `mlx-community--EXAONE-3.5-2.4B-Instruct-4bit` (30L, 694 tensors, 4-bit g64) | `transformer.{wte, h.{L}.{ln_1, ln_2, attn.attention.{q_proj,k_proj,v_proj,out_proj}, mlp.{c_fc_0,c_fc_1,c_proj}}, ln_f}`, `num_layers`, `layer_norm_epsilon`, `Llama3RoPE`, tied embeddings. |
| `olmo` | `transformers.models.olmo` & `mlx_vlm.models.olmo` | `allenai--OLMo-1B-hf` (16L, 113 F32 tensors) | Dual schema: HF `OlmoForCausalLM` (`model.{embed_tokens,layers.{L}.{self_attn.{q,k,v,o}_proj,mlp.{gate,up,down}_proj}}`, weightless `LayerNorm(affine=false)`, optional `clip_qkv`) and legacy `ai2-olmo` (`model.transformer.{wte,blocks.{L}.{att_proj,attn_out,ff_proj,ff_out}}`, `swiglu(second, first)`). |
| `nemotron` | `mlx_lm.models.nemotron` | `mlx-community--Nemotron-Mini-4B-Instruct-4bit-mlx` (32L, 712 tensors, 4-bit g64) | `NemotronLayerNorm1P` (`weight + 1` with bias, `norm_eps`), partial RoPE (`partial_rotary_factor: 0.5`), `kv_channels` head-dim fallback, 2-projection ReLU² MLP (`down_proj(relu(up_proj(x))^2)`). |
| `k2_horizon` | On-disk `k2_horizon_mlx.py` & `modeling_k2_horizon.py` | `abenzerps--K2-Horizon-3.7B-MLX-4bit` (36L dense, 835 tensors, 4-bit g64) | `GroupRMSNorm` (`layernorm_num_groups: 2`), GQA with decoupled `head_dim: 128` (`32*128 != 2560`), optional `query_key_norm`, optional `attention_gate_func`, optional `sliding_window`/`layer_types`, optional sparse MoE when `num_experts > 0`. |

### B. Additional `mlx_lm` / `mlx_vlm` long-tail families

| `model_type` | Reference ground truth | Key architectural details |
| --- | --- | --- |
| `telechat3` | `mlx_lm.models.telechat3` | GQA + SwiGLU + `telechat3-yarn` RoPE (`initializeRope`), optional `attention_bias`/`mlp_bias`/`tie_word_embeddings`. |
| `klear` | `mlx_lm.models.klear` | GQA with `q_norm`/`k_norm`, sparse layers (`layer_idx not in mlp_only_layers` and `(layer_idx + 1) % decoder_sparse_step == 0`) using sigmoid routing + `expert_bias` + learned 2-way softmax `coefficient` blending routed `experts` (`SwitchGLU`) and `shared_experts`. |
| `afm7` | `mlx_lm.models.afm7` | `num_layers - num_kv_reuse_layers` KV-owning blocks (fused `qkv_proj`, traditional RoPE, post-RoPE `q_norm`/`k_norm`, `fake_8bit_quant` on K/V with `quant_key_scale`/`quant_value_scale`) followed by `num_kv_reuse_layers` `KVReuseTransformerBlock`s reusing the final owning layer's K/V cache; tied `embedding`. |
| `nemotron_nas` / `nemotron-nas` | `mlx_lm.models.nemotron-nas` | Heterogeneous per-layer `block_configs` supporting active GQA (`n_heads_in_group`), `replace_with_linear`, or `no_op` for both attention and FFN (`ffn_mult` rounded to multiple of 256); `newCache` allocates one `KVCacheSimple` per non-`no_op` attention block. |
| `dbrx` | `mlx_lm.models.dbrx` | Nested `attn_config` (`kv_n_heads`, `clip_qkv`, `rope_theta`) and `ffn_config` (`ffn_hidden_size`, `moe_num_experts`, `moe_top_k`), fused `Wqkv` clipped to `[-clip_qkv, clip_qkv]`, bias-free `LayerNorm` (`norm_1`/`norm_2`/`norm_f`), per-expert SwiGLU `experts.{e}.{v1,w1,w2}` (`swiglu(w1, v1)`), sanitizer splitting fused `experts.mlp.{v1,w1,w2}` (transposing `w2`). |
| `phi3small` | `mlx_lm.models.phi3small` | Fused biased `query_key_value` interleaved per KV group (`[q_per_kv, k, v]`), `mup_use_scaling` attention scale (`mup_attn_multiplier / head_dim`), alternating block-sparse (`layer_idx % dense_attention_every_n_layers == 0`, vertical-strided + local block mask, with proper `-inf` boolean causal masking) and dense attention, clamped `gegelu` MLP (`up_proj` + `down_proj` with bias), `mup_embedding_multiplier`, `mup_width_multiplier`, dummy tokenizer ID masking (`< vocab_size`). |
| `phixtral` | `mlx_lm.models.phixtral` | Parallel residual `ParallelBlock` (`attn_h + ff_h + x` from shared `ln`), partial RoPE (`rotary_dim`), fused biased `Wqkv`, `SwitchMLP` (`fc1`/`fc2` with bias, GELU activation) top-k softmax MoE, biased `OutputHead` (`ln` + `linear`). |
| `talkie` | `mlx_lm.models.talkie` | Weightless `rms_norm` everywhere (`eps = 1.1920928955078125e-7`), negated-frequency RoPE, post-RoPE weightless QK RMSNorm + learned `head_gain`, `attn_gain` / `mlp_gain` / `embed_skip` scalar residual gains from normalized embeddings, bare `lm_head` parameter scaled by `lm_head_gain`. |
| `hrm_text` | `mlx_vlm.models.hrm_text` | Hierarchical recurrent `L_module` + `H_module` stacks iterated across `H_cycles * (L_cycles + 1)` virtual passes with distinct `KVCacheSimple` slots per pass (`num_layers_per_stack * H_cycles * (L_cycles + 1)` caches), weightless `HrmTextRMSNorm`, gated attention (`sigmoid(gate_proj)`), `embedding_scale`, `z_L_init`, sanitizer splitting fused `gqkv_proj` and `gate_up_proj`. |
| `xing4_0` | `mlx_vlm.models.xing4_0` | DeepSeek-V3 absorbed MLA + unbiased sigmoid MoE wrapped in `hc_mult`-stream `HyperConnection`s (`attn_hc`, `ffn_hc`) with RMS-normalized mixing projections and `hc_sinkhorn_iters` Sinkhorn-Knopp doubly-stochastic normalization; averages across streams before final `norm`. |

## Cache geometry (`ModelFit.swift`)

- Schema fallbacks in `KVCacheGeometry.init(config:)`:
  - `layers`: `num_hidden_layers` -> `num_layers` -> `n_layers` -> pattern length.
  - `hidden`: `hidden_size` -> `hidden_dim` -> `d_model` -> `model_dim`.
  - `heads`: `num_attention_heads` -> `num_heads` -> `n_heads` -> `num_attention_heads_per_layer`.
  - `kvHeads`: `num_key_value_heads` -> `num_kv_heads` -> `attn_config.kv_n_heads` -> `n_kv_heads` -> `heads`.
  - `headDim`: `head_dim` -> `kv_channels` -> `attention_head_dim` -> `attention_head_size` -> `hidden / heads`.
  - `v_head_dim` for MLA (`minicpm3`): defaults to `hidden / heads` when `kv_lora_rank` is present and `v_head_dim` is omitted.
  - `max_position_embeddings`: falls back to `seq_length` / `max_sequence_length` / `model_max_length`, or `2048` for legacy `olmo`/`dbrx`/`phixtral`/`afm7` schemas that omit explicit context length.
- Family-specific schedules:
  - `mellum`: priced from `layer_types` (`sliding_attention` with `sliding_window` + `full_attention`).
  - `afm7`: `full = max(1, layers - num_kv_reuse_layers)`, `sliding = 0`, `refusesQuantizedKV = true`.
  - `nemotron_nas` / `nemotron-nas`: counts active attention layers in `block_configs` (non-`no_op`, non-`replace_with_linear`), `refusesQuantizedKV = true`.
  - `hrm_text`: `full = num_layers_per_stack * H_cycles * (L_cycles + 1)`, `refusesQuantizedKV = true`.
  - `xing4_0`: absorbed MLA `sharedLatentBytesPerLayer = (kv_lora_rank + qk_rope_head_dim) * elementBytes`, `refusesQuantizedKV = true`.
  - `k2_horizon`: standard GQA full/sliding schedule from `layer_types` + `sliding_window` (never mispriced as an SSM).

## Verification

- Pure-CPU tests (`Device.withDefaultDevice(.cpu)`, `MLX_ENABLE_TF32=0`) verify:
  - All 19 families registered in `NativeModelFamilies.language` and `LLMTypeRegistry.shared`, plus
    `NativeLongTailLLMRegistryTests` preserved 100% green.
  - Synthetic tiny forward (prefill + 1-token decode + full-vs-cached equivalence) for all 19
    decoder configurations (including both HF and legacy `olmo`), numerically verified against
    installed Python `mlx_lm` / `mlx_vlm` / `k2_horizon_mlx.py` reference logits.
  - Real on-disk checkpoint metadata/header compatibility (zero GPU weight loading) against all 8
    local checkpoints under `ORVLET_LOCAL_MODELS_DIR`: `config.json` decoding, `KVCacheGeometry`,
    `NativeModelReadiness.assess`, model instantiation + mixed/affine quantization matching, and
    1-to-1 parameter key & shape verification against every tensor in the safetensors headers.
