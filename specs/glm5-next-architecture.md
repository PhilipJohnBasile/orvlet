# GLM 5.x architecture adapter (glm5_next)

Status: text backbone implemented in `packages/desktop/native/orvlet-engine`
(contract, model graph, latent/indexer cache, KDA Metal kernel, JANGH2 bank
reuse with an affine fallback, registration and directory preflight), plus the
`visual` tower, `Glm5NextProcessor` and media splice for the vision loader. No real
artifact (for example `OsaurusAI/GLM-5.3-Flash-JANGH2`) has been loaded or
generated with by this change; see "Verification status".

## Scope

The native MLX runtime loads `model_type: glm5_next`
(`Glm5NextForConditionalGeneration`, text model type `glm5_next_text`) through
two entries of one model class: `LLMTypeRegistry` builds it text-only, and
`VLMTypeRegistry` (registered by Orvlet, not by the linked MLXVLM) builds it
with the `visual` tower. Readiness selects `.vision` only for a folder with
`preprocessor_config.json` or `processor_config.json`, a reviewed
`vision_config` and an `image_token_id`; every other glm5_next folder
(including the published header-only packs, which ship no processor file)
stays on the language loader and refuses media.

Deferred, each refused or dropped explicitly rather than approximated:

- **Vision tower on the language loader.** Without the tower, `visual.*`,
  `vision_tower.*`, `multi_modal_projector.*`, `mm_projector.*` (bare or under
  `model.`, `language_model.`, `model.language_model.`) are dropped by
  `sanitize`; image or video input is refused by `prepare`
  (`unavailable_capability`). A quantized key/value cache also loads text-only
  (`EngineVisionLoader.effectiveLoader`).
- **Video admission in the engine.** The model and processor accept one video
  per request, but `LocalVideoInput.videoModelTypes` (EngineVideoInput.swift)
  does not list `glm5_next`, so the engine refuses video before the processor
  runs. Adding the family there is the remaining one-word change.
- **Mixed images and video** in one request, and more than one video, are
  refused by the processor (placeholder runs are positional).
- **MTP layers.** The trunk drops trailing blocks. When enabled, the private Flash drafter
  loads the single NextN block and the target verifies its proposal. See
  `specs/glm53-native-drafting-and-dsa.md` for cache ownership and acceptance.
- **Routed experts.** Numeric per-expert projections and their affine companions stack
  into the MLX `switch_mlp` layout. The trunk also supports native JANGH2 banks.

- **Fused KDA decode convolution** (reference `glm5KDAConvDecode`) is not
  ported; the stock depthwise `Conv1d` path is used for every step.
- **Batch padding.** The indexer lays pools out from position 0 because the
  producer writes validity 1 for every row; left-padded batches are not
  supported.

Reference semantics: Osaurus `osaurus-ai/vmlx-swift` (MIT) revision
`a428d30f64cf38ac9ee19a65c5c7cace8752b053`: `Libraries/MLXVLM/Models/Glm5Next.swift`,
`Libraries/MLXVLM/Glm5NextJANGHPreparation.swift`,
`Libraries/MLXLLM/Models/KDADelta.swift`, the KDA module of
`Libraries/MLXLLM/Models/BailingMoeV3.swift`, and for tool/reasoning
declarations `Libraries/MLXLMCommon/Tool/ToolCallFormat.swift`,
`ReasoningParser.swift` and `ReasoningEffortPolicy.swift`.

## Architecture contract

`NativeGlm5NextContract(data:)` decodes `config.json` (`text_config` plus
`text_config.linear_attn_config`) before any layer is built. Every violation is
`CoreFailure(code: "invalid_model")`. Reviewed subset (anything else refused):

- `tie_word_embeddings` false (root and text), `hidden_act` silu, no attention
  bias, `scoring_func` sigmoid, `topk_method` noaux_tc, `n_group` /
  `topk_group` 1, router dtype float32.
- `mla_use_nope` true **and** `qk_rope_head_dim` 0; `qk_head_dim`, if present,
  equals `qk_nope_head_dim`.
- `mhc` true; `index_kpool_compress` true with
  `index_kpool_always_select_tail` true; `indexer_types`, if present, all `full`.
- `layer_types` (`linear_attention` | `deepseek_sparse_attention`) and
  `mlp_layer_types` (`dense` | `sparse`) each exactly `num_hidden_layers` long;
  `kda_layers`, `full_attn_layers` and `first_k_dense_replace`, when present,
  must agree with them.
- `hidden_size`, `moe_intermediate_size` and the KDA `head_dim` multiples of 32;
  `index_topk` a multiple of `index_kpool`; `gate_lower_bound` negative;
  conv kernel at least 2; positive finite scalars; `num_experts_per_tok <=
  n_routed_experts`; at most 8 MTP layers.

## Graph

Checkpoint namespace: `model.embed_tokens`, `model.layers.N.*`, `model.norm`,
`lm_head`.

- **Residual stream.** Embeddings are tiled to `hc_mult` streams. Each layer
  brackets attention and the feed-forward with `attn_hc` / `ffn_hc`
  (`fn`, `scale`, `base`; DeepSeek V4 Sinkhorn collapse/expand with `hc_eps`
  for Sinkhorn and `rms_norm_eps` for the unweighted input norm, accelerated on
  Apple Silicon GPU by the shared register-resident Row-1704-verified
  `orvlet_hotpath_mhc_sinkhorn_v1` kernel in `NativeDeepseekV4Math`). The final
  streams reduce by an **unweighted mean**, then `model.norm`, then `lm_head`.
- **KDA layers** (`self_attn.{q,k,v}_proj`, `{q,k,v}_conv1d`, `A_log`,
  `dt_bias`, `f_a_proj`/`f_b_proj`, `b_proj`, `g_a_proj`/`g_b_proj`, `o_norm`,
  `o_proj`): SiLU depthwise short convolutions, per-head L2 norm (eps 1e-6 on
  the sum of squares; q scaled by 1/D), safe-gate per-channel decay
  `exp(lower * sigmoid(exp(A_log) * (f + dt_bias)))`, `beta = sigmoid(b)`, the
  delta-rule recurrence in a Metal kernel (F32 state and gates), and a
  weighted RMSNorm times an F32 sigmoid gate. Cache: `MambaCache` slot 0 the
  packed q|k|v convolution history, slot 1 the `[B, H, Dv, Dk]` F32 state.
- **Sparse layers** (`self_attn.q_a_proj`, `q_a_layernorm`, `q_b_proj`,
  `kv_a_proj_with_mqa`, `kv_a_layernorm`, `kv_b_proj`, `o_proj`, `indexer.*`):
  rotary-free MLA. The cache holds only the shared `kv_a` latent
  (`[B, 1, N, kv_lora_rank]` with a 1-wide value stub). Dense prefill below the
  selection threshold re-expands the latent with `kv_b_proj` under a causal
  mask; decode and selected steps attend in latent space (dequantized
  `kv_b_proj` K half folded into the query, V half into the output) over the
  indexer's gathered rows with a causal/validity bias.
- **Indexer** (`wq_b`, `wk`, `k_norm` LayerNorm with bias, `weights_proj`,
  `index_kpool_compress_ape`, `index_kpool_compress_gate`): each token appends
  `[k, gate score, validity]` (`2 * index_head_dim + 1` wide) to the same cache
  transactionally with its latent. When `offset + T > index_topk`, pools of
  `index_kpool` keys are averaged with a per-channel softmax over
  `gate + ape`, scored by ReLU(q . pool / sqrt(D)) weighted across heads, the
  top `index_topk / index_kpool` complete visible pools are expanded to tokens
  and the incomplete visible tail is appended. At or below the threshold the
  selection equals causal attention and is skipped.
- **Feed-forward.** Dense layers: `mlp.{gate,up,down}_proj` at
  `intermediate_size`. Routed layers: `mlp.gate.weight` (router, unquantized),
  sibling `mlp.e_score_correction_bias` (shifts the choice only), weights from
  unshifted sigmoid scores, normalized when `norm_topk_prob`, times
  `routed_scaling_factor` (dispatched through the shared Row-1704-verified
  1-simdgroup `NativeHotPathTopKRouter` kernel when `expertCount` is a multiple
  of 32 and `<= 1024`, falling back to exact MLX reference otherwise);
  `mlp.switch_mlp` routed experts (reduced via `NativeHotPathWeightedMoESum` on
  the affine `SwitchGLU` path) plus always-on `mlp.shared_experts` at
  `moe_intermediate_size * n_shared_experts`. Every SwiGLU is clamped when
  `swiglu_limit` is set: `silu(min(gate, L)) * clip(up, -L, L)`, including the
  JANGH2 decode kernel and prefill path (`NativeJANGHRoutedBlock(activationLimit:)`,
  default nil keeps other families unchanged).

`sanitize` maps `model.language_model.`, `language_model.model.`,
`language_model.` to `model.` and `language_model.lm_head.` to `lm_head.`,
strips the `_hc.hc_` prefix, gives bare `{q,k,v}_conv1d` `[C, K]` tensors
`.weight` and a trailing channel axis, moves torch `[C, 1, K]` kernels to
`[C, K, 1]`, and gives bare `o_norm` `.weight`. Values are never rescaled;
unknown keys pass through so strict loading names them.

## Vision

`NativeGlm5NextVisionContract.declared(in:textHiddenSize:)` reads
`vision_config` plus `image_token_id` (required) and `video_token_id`
(optional). Reviewed subset (`invalid_model` otherwise): `model_type`
`glm5_next_vision` when present, `hidden_act` silu, `attention_bias` true,
positive `depth`, `hidden_size`, `intermediate_size`, `out_hidden_size`,
`num_heads`, `in_channels`, `patch_size`, `spatial_merge_size`,
`temporal_patch_size`; `hidden_size / num_heads` a multiple of 4;
`out_hidden_size` equal to the text `hidden_size`.

Graph (`visual.*`, verified tensor-for-tensor against the real header pack):
`patch_embed.proj` Conv3d (`T x p x p`, bias) over flat processor rows;
`blocks.N` pre-RMSNorm (`norm1`, `norm2`), fused biased `attn.qkv`, per-head
`attn.q_norm` / `attn.k_norm` (`[head_dim]`), then a 2-D rotary over block-major
(h, w) patch coordinates (`head_dim / 2` per axis, theta 10000), unmasked
attention within one grid, biased `attn.proj`; biased clamped SwiGLU
`mlp.{gate,up,down}_proj`; `post_layernorm` RMSNorm; `downsample` Conv2d
(`merge x merge`, stride `merge`, bias) over consecutive block-major rows,
widening to `out_hidden_size`; `merger.proj`, `merger.post_projection_norm`
(LayerNorm with bias), **exact** GELU (Hugging Face GLM-4V `nn.GELU()`; the
reference Swift uses the tanh approximation), then a clamped SwiGLU at
`projection_intermediate_size`. Weights stay unquantized BF16 as shipped.

`sanitize` with the tower maps every tower spelling (`visual.`,
`vision_model.`, `vision_tower.`, bare or under `model.`, `language_model.`,
`model.language_model.`) to `visual.` and moves torch conv layouts to MLX
channels-last, decided by the configured channel counts
(`patch_embed.proj.weight` `[O, C, T, p, p]` to `[O, T, p, p, C]`,
`downsample.weight` `[O, I, k, k]` to `[O, k, k, I]`); converted tensors are
left alone.

Media prefill (`prepare`): one tower call per grid; feature rows are written
onto the `image_token_id` positions (and separately onto `video_token_id`
positions), begin/end markers keep their embeddings, and a count mismatch is
`invalid_input`. The decoder then prefills over the spliced embeddings in
`PrefillParameters` chunks and returns last-position logits. Media requires
one uncached, unmasked sequence.

`Glm5NextProcessor` (`NativeGlm5NextProcessor`): decodes
`image_processor` / `video_processor` halves (or a flat image config):
`image_mean`, `image_std`, `patch_size`, `merge_size`,
`temporal_patch_size`, `min_image_tokens`, `max_image_tokens`, video `fps`
(default 2). Token budgets convert to pixels at `(patch * merge)^2` per token.
Images: Hugging Face `smart_resize` (Python half-to-even rounding; the
reference Swift rounds half away), sRGB, bicubic, normalize, repeated to
`temporal_patch_size` frames, patchified block-major; each template
`<|image|>` expands to `grid / merge^2` placeholders in conversation order.
Video: frames sampled at `fps` (at most 2048), sized by the whole-clip video
`smart_resize`, patchified per temporal patch (`t == 1` grids); `<|video|>`
expands to one `<|begin_of_image|>` run `<|end_of_image|>` block per grid
followed by the encoded `"%.1f seconds"` timestamp of its first frame. The
message generator emits `image` / `video` content items for the template.

## JANGH2 routed banks

`NativeGlm5NextJANGHAdmission` (in `NativeJANGHFormat.swift`) accepts only
`model.layers.N.mlp.switch_mlp.{gate,up,down}_proj` custom modules, refuses
nested metadata and conflicting `quantization` / `quantization_config`
aliases. `NativeGlm5NextBanks.admit` requires the bank layers to equal the
sparse `mlp_layer_types` exactly. A pack that does not declare the custom
format loads its routed experts as ordinary `SwitchLinear` (affine-quantized
by the loader when scales are present); a pack that declares it never falls
back. Banks run on the shared JANGH Metal kernels (fused gate/up + weighted
down for decode, expert-run decode-to-GEMM for prefill).

## Loading and registration

`NativeGlm5NextArchitectureRegistration.register()` runs beside the qwen4_exp
registration in both `EngineVisionLoader` sites and in
`NativeModelCompatibility`. `NativeGlm5NextPreflight.loading(directory:)`
wraps the language-loader load: for a `glm5_next` directory it validates the
contract, the bank metadata (with `jang_config.json` when present), refuses
legacy JANGTQ sidecars and conflicting legacy tensors, and checks every bank's
safetensors header shape and dtype before any weight byte is read. The admitted
config digest and sidecar are bound task-locally for the creator; a mismatched
digest is refused.

`NativeGlm5NextVisionRegistration` registers the vision-built model in
`VLMTypeRegistry`, `Glm5NextProcessor` in `VLMProcessorTypeRegistry`, and a
`glm5_next -> Glm5NextProcessor` processor-type resolver. Its `readiness` runs
in `NativeModelReadiness.assess` before the generic vision check, and its
`load` runs first in `EngineVisionLoader.load(.vision)`, wrapping the MLXVLM
load in the same `NativeGlm5NextPreflight.loading` as text loads.

Model-declared protocols, from the reference (no bundle template was available
to this change): `toolCallFormat` `.glm4` (`arg_key` / `arg_value`);
`reasoningConfig` think tags with `promptStrategy: .alwaysOn` (the GLM 5
template prefills `<|assistant|><think>` and has no off state; its
`reasoning_effort` low/high/max is a template kwarg, so no budget transition is
declared).

Memory pricing (`KVCacheGeometry`): sparse layers bill `2 * kv_lora_rank + 2`
bytes per token plus the indexer row `2 * (2 * index_head_dim + 1)`; KDA
layers bill a fixed `(K - 1) * 3 * H * D * 2 + H * D * D * 4` bytes; the KV
cache is not offered for quantization.

## Verification status

Executed (`node packages/desktop/scripts/run-orvlet-engine-swift.mjs test
--filter NativeGlm5NextTests`, 14 tests passing): contract decoding and
refusals; exact parameter paths; sanitize mapping and vision/MTP drops;
registration, readiness, protocol declarations and stale-bundle refusal; media
refusal; bank coverage refusal; bank-header preflight; KDA Metal kernel versus
a step-by-step ops oracle; synthetic forward with chunked cache continuation,
copied caches and token decode matching the full sequence (selected and
unselected indexer configurations; within 2e-4 with `MLX_ENABLE_TF32=0`,
3e-3 under MLX's default TF32); selection changing late logits; JANGH2 decode
versus prefill agreement; cache-geometry pricing. Regression filters
`NativeQwen4ExpTests|NaiveN05|ModelFit|JANGH` and
`HybridKVGeometryTests|NativeModelCompatibility|Readiness` passed at that change.

Vision (`--filter NativeGlm5Next` with `ORVLET_ENGINE_REAL_PACK_ROOT` set to
the header-only snapshots: 24 tests in 3 suites passing): vision contract
refusals; tower parameter paths and shapes, and no tower in the text build;
tower key spellings and torch-to-MLX conv layouts; block-major rotary
positions and angles; a tiny seeded tower forward, placeholder splice, count
mismatch refusal, and whole versus chunked media prefill agreement (2e-3);
`smart_resize` image and video sizes against Python-computed reference values
(including half-to-even cases); patchify against an explicit index formula;
placeholder expansion order; processor end to end (CIImage to grid, pixels and
expanded tokens, consumed by the model); readiness `.vision` only with
processor files and a reviewed tower, VLM/LLM registry builds, processor
registry creation; and the real `glm-pack` headers: all 347 `visual.*`
tensors map one-to-one onto tower parameters with equal shapes and no text
parameter is missing (`NativeGlm5NextVisionRealPackTests`).
`NativeRealPackMetadata|NativeModelCompatibility|Readiness` also pass.

Not run: any real checkpoint load, generation, real image or video through
the engine (video is not admitted, see Scope), the processor against the
bundle's real `processor_config.json` (not available to this change), tokenizer/chat-template render,
tool-call parsing against real output, Electron app path, offline/air-gapped
run, or performance measurement. The synthetic weights prove internal
consistency only, not parity with the reference or the upstream model.

The private MTP cache reserves two bytes per latent element, one 16-bit value stub, and a 16-bit indexer row of width 2 × index_head_dim + 1 including validity. Native family registration preserves any existing registered factory.
