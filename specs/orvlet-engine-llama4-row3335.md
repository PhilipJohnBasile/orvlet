<!-- SPDX-License-Identifier: Apache-2.0 -->

# Native MLX Swift Llama 4 & Mllama decoders (row 3335)

Part of the Orvlet Engine (`specs/orvlet-engine.md`) and Meta open-weight model support
(`specs/meta-open-models.md`). This specification defines the native MLX Swift decoders, vision
towers, cache geometry pricing, and registry ownership for `llama4`, `llama4_text`, and `mllama`.

## Ownership and boundaries

- **Single model/decoder owner**: `NativeLlama4Model.swift` owns the Swift implementations,
  sanitizers, chunked/cross-attention caches, vision encoders, and registration for:
  - `llama4` (text-only MoE + iRoPE decoder in `LLMTypeRegistry.shared`; multimodal early-fusion
    VLM with `vision_model` + `multi_modal_projector` in `VLMTypeRegistry.shared`)
  - `llama4_text` (dense Llama 4 text decoder with `no_rope_layers` and QK RMSNorm in
    `LLMTypeRegistry.shared`)
  - `mllama` (Llama 3.2 Vision cross-attention VLM with tiled `vision_tower` +
    `multi_modal_projector` + interleaved self/cross-attention decoder in `VLMTypeRegistry.shared`)
- **Discovery and fit pricing**: `ModelFit.swift` (`NativeModelFamilies` and `KVCacheGeometry`)
  owns static family admission and per-token KV cache pricing.
- **Registry wiring**: `NativePopularModelFamiliesRegistration.registerAll()` invokes
  `NativeLlama4ArchitectureRegistration.register()`. No parallel loader or second registry exists.
- **Standalone/local-first**: Zero network calls, zero telemetry, zero silent fallbacks to
  unrelated architectures. Invalid configs or incompatible tensor shapes fail loudly.

## Architecture contracts

### 1. `llama4` (text MoE + iRoPE and multimodal early-fusion VLM)

Grounded strictly in `mlx_lm.models.llama4` and `mlx_vlm.models.llama4`:

- **Attention schedule (iRoPE)**:
  - Layer `i` uses RoPE (`useRope`) when `no_rope_layers[i] != 0` (if `no_rope_layers` is a
    layer-length array), otherwise `(i + 1) % 4 != 0`.
  - RoPE layers use `traditional: true` (`initializeRope`), optional weightless post-RoPE QK
    RMSNorm (`eps = 1e-6`, when `use_qk_norm` is true), and **chunked attention** of window
    `attention_chunk_size` backed by `NativeLlama4ChunkedKVCache`.
  - Chunked attention mask attends only to causal positions within the same chunk:
    `(linds // chunkSize) == (rinds // chunkSize) && (linds <= rinds)` where `linds = start..<end`
    and `rinds = offset..<end`. Before masking, each chunked cache trims its front when
    `valid = offset - startPosition > chunkSize` (`startPosition += valid - chunkSize`).
  - NoPE layers (`!useRope`) use global full attention backed by `KVCacheSimple` and, when
    `attn_temperature_tuning != 0`, apply 1-indexed query temperature scaling:
    `attn_scales = log(floor(arange(offset + 1, offset + L + 1) / floor_scale) + 1.0) * attn_scale + 1.0`.
- **Feed-forward / MoE**:
  - Layer `i` is MoE when `num_local_experts > 1` and either `moe_layers` contains `i` or
    `(i % interleave_moe_layer_step) == (interleave_moe_layer_step - 1)`.
  - MoE router computes `logits = router(x)`, selects top-`k` (`num_experts_per_tok`), applies
    `scores = sigmoid(selectedLogits.float32).asType(x.dtype)`. For `k == 1` (Llama 4 Scout /
    Maverick), the routed input is pre-scaled before SwiGLU (`experts(x * scores, indices).squeezed(axis: -2)`),
    then summed with `shared_expert(x)`. For `k > 1`, each selected route scales `x` by its score
    before expert SwiGLU and sums over the `k` routes before adding `shared_expert(x)`.
  - Non-MoE layers use dense SwiGLU MLP with `intermediate_size_mlp`.
- **Weight sanitization**:
  - Text-only `NativeLlama4Model` strips `vision_model.*` and `multi_modal_projector.*`, normalizes
    bare `model.*` / `lm_head.*` prefixes into `language_model.*`, splits fused 3D
    `experts.gate_up_proj` (`[E, D, 2*H]`) into transposed `experts.gate_proj.weight` and
    `experts.up_proj.weight` (`[E, H, D]`), transposes fused 3D `experts.down_proj` (`[E, H, D]` ->
    `[E, D, H]`), splits `.gate_up_proj.{weight,scales,biases}` if present, and stacks unfused
    per-expert `experts.{e}.{gate_proj,up_proj,down_proj}.{weight,scales,biases}`.
- **Vision tower (`NativeLlama4VLM`)**:
  - `Llama4UnfoldConvolution` (`patch_embedding.linear`: im2col `[B, C, H, W]` -> `[B, P, C*p*p]`
    -> linear to `hidden_size`, no bias), trailing `class_embedding`, `positional_embedding_vlm`,
    `layernorm_pre`, `Llama4VisionEncoder` (2D complex rotary embeddings with CLS mask, biased
    Q/K/V/O attention, `GELU(approx: .fast)` MLP, `LayerNorm`), `layernorm_post`, drop trailing CLS
    token, `vision_adapter` (`pixel_shuffle` by `pixel_shuffle_ratio`, bias-free 2-layer
    `GELU(approx: .fast)` MLP with activation after both `fc1` and `fc2`), and
    `multi_modal_projector.linear_1` (`vision_output_dim -> text.hidden_size`, bias-free).
  - Multimodal early fusion replaces `<image>` token positions (`image_token_index`) in
    `inputs_embeds` with projected vision embeddings before running `language_model`.

### 2. `llama4_text` (dense Llama 4 text)

Grounded strictly in `mlx_lm.models.llama4_text` and `mlx_vlm.models.llama4_text`:

- Dense transformer blocks using `no_rope_layers[i] != 0` to gate traditional RoPE (`base = rope_theta`).
- Weightless QK RMSNorm (`eps = rms_norm_eps`) applied per-head before transpose and RoPE when
  `use_qk_norm` is true.
- Dense SwiGLU `feed_forward` with `intermediate_size_mlp`.
- Supports both `output.*` (matching `mlx_lm.models.llama4_text`) and `lm_head.*` (sanitized to
  `output.*`) when `tie_word_embeddings` is false; uses `model.embed_tokens.asLinear` when tied.

### 3. `mllama` (Llama 3.2 Vision cross-attention VLM)

Grounded strictly in `mlx_vlm.models.mllama`:

- **Vision tower (`NativeMllamaVisionModel`)**:
  - Bias-free `Conv2d` `patch_embedding`, `pre_tile_positional_embedding` (tanh-gated aspect-ratio
    tile embedding), prepended `class_embedding`, `gated_positional_embedding`
    (`(1 - tanh(gate)) * embedding + tanh(gate) * tile_embedding`), `layernorm_pre`, right-padding
    to multiple of 8 tokens, ungated `transformer` (`num_hidden_layers`), `layernorm_post`,
    `post_tile_positional_embedding`, tanh-gated `global_transformer` (`num_global_layers`),
    unpadding, and channel concatenation of final hidden states with `intermediate_layers_indices`.
  - Biased `multi_modal_projector` (`vision_output_dim -> text.hidden_size`).
- **Language model (`NativeMllamaLanguageModel`)**:
  - `embed_tokens` has `vocab_size + 8` rows (Llama 3.2 Vision's 8 extra image embedding rows);
    `lm_head` projects `hidden_size -> vocab_size`.
  - Layers in `cross_attention_layers` use `MllamaCrossAttentionDecoderLayer` (RMSNorm `q_norm` /
    `k_norm`, `tanh(cross_attn_attn_gate)` residual gate, `full_text_row_masked_out_mask` +
    `tanh(cross_attn_mlp_gate)` MLP residual gate, and cross-attention K/V cache populated from
    `cross_attention_states` during prefill and reused during decode).
  - Remaining layers use standard RoPE GQA `MllamaSelfAttentionDecoderLayer`.
  - Sanitizer maps `vision_model.*` -> `vision_tower.*`, transposes PyTorch `patch_embedding.weight`
    from `[O, I, kH, kW]` to MLX `[O, kH, kW, I]`, and drops `position_ids` and `rotary_emb.inv_freq`.

## Cache geometry (`ModelFit.swift`)

- `llama4`: RoPE layers (`(i + 1) % 4 != 0` or `no_rope_layers[i] != 0`) are priced as bounded
  window layers of size `attention_chunk_size` (default `8192`); NoPE layers are priced as global
  full-attention layers. `refusesQuantizedKV = true` because `NativeLlama4ChunkedKVCache` owns
  chunk front-trimming. `KVCacheGeometry.maximumContext` (`16_777_216`) accepts Llama 4 Scout's
  advertised `max_position_embeddings = 10_485_760` while keeping tensor/layer dimensions capped at
  `maximumDimension` (`1_048_576`).
- `llama4_text`: standard full-attention KV cache across all `num_hidden_layers`.
- `mllama`: self-attention layers (`num_hidden_layers - cross_attention_layers.count`) are priced as
  growing full-attention KV caches; cross-attention layers hold fixed vision-token K/V and do not
  grow with generated text length. `refusesQuantizedKV = true` because cross-attention caches hold
  fixed vision states.

## Verification

- Pure-CPU tests (`Device.withDefaultDevice(.cpu)`, `MLX_ENABLE_TF32=0`) verify:
  - Registry and `NativeModelFamilies` registration + `NativeModelReadiness.assess` + `KVCacheGeometry`.
  - Synthetic tiny forward (prefill + 1-token decode + full-vs-cached equivalence) for `llama4`
    (MoE + iRoPE + chunked attention + temperature tuning), `llama4` VLM (vision tower + projector
    + multimodal fusion), `llama4_text`, and `mllama` (vision tower + cross-attention + decode),
    checked numerically against reference outputs generated by installed Python `mlx_lm` / `mlx_vlm`.
  - Weight sanitization for fused HF 3D expert tensors, per-expert tensors, Conv2d transposes, and
    prefix normalization.
- Real GPU checkpoint qualification remains a separate post-merge GPU-lane run when gated Llama 4 /
  Mllama checkpoints are present on disk.
