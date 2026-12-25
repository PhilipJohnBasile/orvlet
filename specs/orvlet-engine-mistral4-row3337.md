<!-- SPDX-License-Identifier: Apache-2.0 -->

# Native MLX Swift Mistral 4, Mistral Large 4 & Mistral Large 3 decoders (row 3337)

Part of the Orvlet Engine (`specs/orvlet-engine.md`) and Mistral family support
(`specs/model-family-mistral-row2911.md`). This specification defines the native MLX Swift
decoders, cache geometry pricing, Mistral-native `params.json`/key sanitization, and registry
ownership for `mistral4`, `mistral_large4`, `mistral_large4_text`, and `mistral_large3`.

## Ownership and boundaries

- **Single model/decoder owner**: `NativeMistral4Model.swift` owns the Swift implementations,
  absorbed MLA `MultiLinear` projections, `LeRoPE` / `SoftmaxScaling` / DSA `Indexer` /
  `NativeMistralLarge4LatentCache`, weight sanitizers, and registration for:
  - `mistral4` (Mistral 4 absorbed MLA + Llama-4 query scale + grouped softmax MoE)
  - `mistral_large4` and `mistral_large4_text` (Mistral Large 4 MLA + `LeRoPE` + `SoftmaxScaling`
    + KV layer sharing + DSA sparse `Indexer` + grouped softmax MoE + `final_logit_softcapping`)
  - `mistral_large3` (Mistral Large 3 absorbed MLA + unbiased sigmoid `noaux_tc` MoE with
    `n_group == 1` support and Mistral-native `params.json` / weight key mapping)
- **Discovery and fit pricing**: `ModelFit.swift` (`NativeModelFamilies.language` and
  `KVCacheGeometry`) owns static family admission and exact absorbed/shared-latent + indexer cache
  pricing.
- **Tokenizer & tool-call conventions**: `TokenizerRepairs.mistralFamilies` includes `mistral4`,
  `mistral_large4`, `mistral_large4_text`, and `mistral_large3` for Tekken pre-tokenizer repair and
  `[THINK]` detection; `NativeMistral4ArchitectureRegistration` registers `.mistral` tool-call
  format resolution via `ChatConventionsRegistry`.
- **Registry wiring**: `NativePopularModelFamiliesRegistration.registerAll()` invokes
  `NativeMistral4ArchitectureRegistration.register()`.
- **Standalone/local-first**: Zero network calls, zero telemetry, zero silent fallbacks to
  unrelated architectures. Checkpoints that exceed host memory remain refused at admission by
  `ModelFit` (`specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md`).

## Architecture contracts

### 1. `mistral4`

Grounded strictly in `mlx_lm.models.mistral4` and `mlx_lm.models.ministral3`:

- **Configuration**: Decodes flat `mistral4` `config.json` or nested `text_config` wrappers.
  Reads `rope_theta` and `rope_scaling` from `rope_parameters` when present. Computes attention
  scale via `apply_yarn_mscale(q_head_dim ** -0.5, rope_parameters)`.
- **Attention (`NativeMistral4Attention`)**:
  - Compressed KV latent `kv_a_proj_with_mqa` -> `kv_a_layernorm` (`eps = 1e-6`), optional LoRA Q
    projection (`q_a_proj` -> `q_a_layernorm` (`eps = 1e-6`) -> `q_b_proj`, or direct `q_proj`).
  - Traditional RoPE (`rope_interleave ?? true`) on `qk_rope_head_dim`.
  - Llama-4 query temperature scaling `_get_llama_4_attn_scale(L, offset, llama_4_scaling_beta,
    original_max_position_embeddings)` applied to both `q_nope` and `q_rope`.
  - Absorbed `embed_q` (`[H, kv_lora_rank, qk_nope_head_dim]`) and `unembed_out`
    (`[H, v_head_dim, kv_lora_rank]`) (`Quantizable` `NativeAbsorbedMultiLinear`).
  - Cache stores `(kv_latent, k_rope)` in `KVCacheSimple`. At decode (`L == 1`), attends directly
    to `kv_latent` using `pe_scores = (q_rope * scale) @ k_rope^T` as additive attention bias and
    projects via `unembed_out`; at prefill (`L > 1`), expands `k_nope = embed_q(kv_latent,
    transpose: false)` and `v = unembed_out(kv_latent)`.
- **MoE (`NativeMistral4MoE`)**:
  - Dense SwiGLU MLP for layers `< first_k_dense_replace`; grouped softmax MoE (`SwitchGLU` +
    optional `shared_experts`) for remaining layers.
  - When `n_group > 1`, computes top-2 sum per group, zeros bottom `n_group - topk_group` groups,
    selects top-`num_experts_per_tok` experts, gathers unbiased softmax probabilities, optionally
    renormalizes with `+ 1e-20`, and multiplies by `routed_scaling_factor`.
- **Sanitization**:
  - Strips `language_model.` prefix if present and drops `vision_tower.*` /
    `multi_modal_projector.*`.
  - Remaps int4 `weight_packed` / `weight_shape` / `weight_scale`, drops `activation_scale` and
    `rotary_emb.inv_freq`, splits fused `experts.gate_up_proj` (`axis = 1`), stacks unfused
    per-expert `experts.{e}.{gate_proj,up_proj,down_proj}`, and absorbs `kv_b_proj` (both
    unquantized and affine quantized) into `embed_q` and `unembed_out`.

### 2. `mistral_large4` / `mistral_large4_text`

Grounded strictly in `mlx_vlm.models.mistral_large4.{config,language,mistral_large4}`:

- **Configuration**: Decodes both normalized HF/MLX `config.json` (flat or nested `text_config`)
  and Mistral-native `params.json` (`dim`, `n_layers`, `hidden_dim`, `n_heads`, `norm_eps`,
  `vocab_size`, `moe`, `dsa`, `nope`, `kv_sharing`, `yarn`, `softmax_tanh_gating`). Validates
  `no_rope_layers` (`1` = RoPE, `0` = NoPE), `kv_source_layers` (non-transitive source validation
  and matching rotary layout), and `indexer_types` (`"full"` / `"shared"`).
- **Positional & query scaling**:
  - `NativeMistralLarge4LeRoPE`: YaRN ramp over `qk_rope_head_dim` modulated by learned parameter
    `model.rotary_emb.alpha` (`exp(alpha)`), rotated using Mistral's interleaved-input-pair to
    half-split-output convention (`[a*cos - b*sin, b*cos + a*sin]`).
  - `NativeMistralLarge4SoftmaxScaling`: per-head `s * log(pos + 1) + b` scaling on queries.
- **Latent attention, KV sharing & DSA Indexer**:
  - `NativeMistralLarge4LatentCache` holds optional `(keys=latent, values=kr, index_keys)` buffers
    and tracks logical `offset` across all layers (including shared KV / shared indexer layers).
  - Source layers (`kv_source_layers[i] == i`) compute and cache `(latent, kr)`; downstream layers
    reuse `shared[kv_source_layers[i]]`.
  - `"full"` indexer layers (`NativeMistralLarge4Indexer`) project `wk` + `k_norm` (and RoPE when
    enabled), append to `cache.index_keys`, and when sequence length exceeds `index_topk`, score
    causal keys via ReLU inner products weighted by `weights_proj * heads^-0.5` to select top-`k`
    indices; `"shared"` layers reuse the previous layer's `topk`.
  - At decode (`L == 1`) with unquantized `wkv_b`, absorbs K/V projections into query/output in
    FP32 attention core; otherwise expands `wkv_b(latent)` and runs causal SDPA (filtering to
    selected `topk` keys when active).
- **MoE & output**:
  - Dense SwiGLU (`w1, w3, w2`) for layers `< first_k_dense_replace`; grouped softmax MoE with
    `SwitchLinear` `experts.{w1,w3,w2}`, ascending-sorted expert indices, and optional
    `shared_experts` for remaining layers.
  - Applies `final_logit_softcapping`: `tanh(logits / cap) * cap` when `cap > 0`.
- **Sanitization**:
  - Maps Mistral-native keys (`tok_embeddings`, `norm`, `lerope.alpha`, `output`, `layers.{i}.*`),
    drops `mtp*`, `*.input_scale`, `vision_tower.*`, `multi_modal_projector.*`, unpacks
    `gate_up_proj` / `wk_weights_proj` if pre-packed, and stacks unfused per-expert
    `experts.{e}.{w1,w2,w3}` tensors.

### 3. `mistral_large3`

Grounded strictly in `mlx_vlm.models.mistral_large3` and `mlx_vlm.models.deepseek_v3.language`:

- **Configuration**: Decodes both HF/MLX `config.json` (flat or nested `text_config`) and
  Mistral-native `params.json` (`dim`, `hidden_dim`, `n_layers`, `n_heads`, `n_kv_heads`, `moe`,
  MLA dimensions).
- **Attention & MoE**:
  - Absorbed MLA (`embed_q` / `unembed_out`) with traditional RoPE and YaRN `mscale_all_dim`
    scaling, storing `(kv_latent, k_pe)` in `KVCacheSimple`.
  - `NativeMistralLarge3MoEGate` implements exact `noaux_tc` sigmoid routing with
    `e_score_correction_bias`, guarding group masking behind `if n_group > 1` (required for
    Mistral Large 3's `n_group == 1, topk_group == 1`) and gathering output weights from unbiased
    `orig_scores` (fixing upstream `mlx-swift-lm`'s `DeepseekV3.MoEGate` defects).
- **Sanitization**:
  - Strips `language_model.` prefix, drops vision weights and MTP layer `model.layers.{N}.*`, maps
    Mistral-native keys (`attention.wq_a`, `attention.wkv_b`, `experts.{e}.{w1,w2,w3}`, etc.),
    synthesizes zero `e_score_correction_bias` when omitted on MoE layers, stacks unfused experts
    into `switch_mlp.*`, and absorbs `kv_b_proj` (unquantized & affine quantized) into
    `embed_q` / `unembed_out`.

## Cache geometry (`ModelFit.swift`)

- `mistral4` and `mistral_large3`: priced as absorbed latent MLA caches storing
  `(kv_lora_rank + qk_rope_head_dim) * elementBytes` per token per full-attention layer via
  `sharedLatentBytesPerLayer`, with `refusesQuantizedKV = true`.
- `mistral_large4` / `mistral_large4_text`: priced using the exact unique KV owner count
  (`Set(kv_source_layers).count`) for `fullAttentionLayers`, `sharedLatentBytesPerLayer =
  (kv_lora_rank + qk_rope_head_dim) * elementBytes`, plus per-token DSA indexer key storage
  `fullIndexerCount * index_head_dim * elementBytes` in `compressedPoolBytesPerToken`, with
  `refusesQuantizedKV = true`. Also accepts Mistral-native `params.json` dimension keys (`n_layers`,
  `dim`, `n_heads`, `n_kv_heads`).

## Verification

- Pure-CPU tests (`Device.withDefaultDevice(.cpu)`, `MLX_ENABLE_TF32=0`) verify:
  - Registration in `NativeModelFamilies.language`, `LLMTypeRegistry.shared`,
    `TokenizerRepairs.mistralFamilies`, `ChatConventionsRegistry.shared` (`.mistral`),
    `NativeModelReadiness.assess`, and `KVCacheGeometry` (both HF `config.json` and native
    `params.json`).
  - Synthetic tiny forward (prefill + 1-token decode + full-vs-cached equivalence) for `mistral4`,
    `mistral_large4` (including KV sharing, NoPE/RoPE mix, DSA indexer top-k activation, and logit
    softcapping), and `mistral_large3` (`n_group == 1`), numerically verified against installed
    Python `mlx_lm` / `mlx_vlm` reference logits.
  - Weight sanitization: unquantized & 4-bit quantized `kv_b_proj` absorption, fused
    `gate_up_proj` splitting, Mistral-native key remapping, and `e_score_correction_bias`
    synthesis.
