# Poolside Laguna family support (row 2985)

Status: implemented (native GGUF hybrid iSWA + MoE inspection/validation/pricing, native Swift/MLX `LagunaForCausalLM` forward pass & registration, chat template / reasoning / GLM4 tool-call / stop-string support, honest Mac memory fit verdicts, and shared TS GGUF/library fit parity; real 89 GiB GPU inference verification on M5 Max remains with the serialized GPU lane).

Evidence: read-only header & tensor-table inspection (first 3.73 MiB; zero weight tensors loaded) of `$ORVLET_LOCAL_MODELS_DIR/poolside--Laguna-S-2.1-GGUF/laguna-s-2.1-Q4_K_M.gguf` (96,031,829,760 bytes) and pinned `llama.cpp` v1.0.0 (`2d8a32502909ca065c41c4cf5f2fb1c427c047fc`, `src/models/laguna.cpp`, `src/llama-model.cpp`, `src/llama-graph.cpp`, `common/chat-diff-analyzer.cpp`, `common/chat-auto-parser-generator.cpp`).

## Ground-truth checkpoint metadata (`laguna-s-2.1-Q4_K_M.gguf`)

| Field | Value |
|---|---|
| `general.architecture` | `laguna` (`LLM_ARCH_LAGUNA`, HF `model_type: "laguna"`, `LagunaForCausalLM`) |
| `general.name` / `general.size_label` | `Laguna S 2.1` / `256x4.5B` (118B total, ~8B active) |
| File size / tensor count | 96,031,829,760 bytes (89.44 GiB) / 814 tensors |
| `laguna.block_count` | 48 |
| `laguna.context_length` | 1,048,576 |
| `laguna.embedding_length` / `feed_forward_length` | 3072 / 12288 (`leading_dense_block_count = 1`) |
| `laguna.attention.head_count` | 48-element INT32 array: 48 on full layers (`il % 4 == 0`, 12 layers), 72 on SWA layers (`il % 4 != 0`, 36 layers) |
| `laguna.attention.head_count_kv` | 8 (uniform across all 48 layers) |
| `laguna.attention.key_length` / `value_length` | 128 / 128 |
| `laguna.attention.sliding_window` | 512 (period-4 dense-first hybrid iSWA: 1 full + 3 SWA) |
| `laguna.attention.layer_norm_rms_epsilon` | `1e-6` |
| Attention gate (`blk.X.attn_gate.weight`) | Per-head softplus output gate (`[3072, 48]` on full layers, `[3072, 72]` on SWA layers; M.1 uses per-element `[n_embd, n_head * head_dim]`) |
| Full-layer RoPE | NeoX partial rotary (`dimension_count = 64`), YaRN (`factor = 128.0`, `original_context_length = 8192`, `freq_base = 500000.0`, `yarn_attn_factor = 1.4852030277252197`, `beta_fast = 32.0`, `beta_slow = 1.0`) |
| SWA-layer RoPE | NeoX full rotary (`dimension_count_swa = 128`), plain RoPE (`freq_base_swa = 10000.0`, no YaRN) |
| MoE (layers 1..47) | 256 routed experts, top-10, `expert_feed_forward_length = 1024`, `expert_shared_feed_forward_length = 1024` (1 always-on shared expert), sigmoid gating (`expert_gating_func = 2`) with `exp_probs_b.bias` selection bias, `expert_weights_norm = true`, `expert_weights_scale = 2.5` |
| Sampling defaults (`general.sampling.*`) | `temp = 1.0`, `top_k = 20`, `top_p = 1.0`, `min_p = 0.0` |
| Tokenizer & special tokens | GPT-2 BPE (`tokenizer.ggml.pre = "laguna"`, vocab 100,352); BOS/EOS = 2 (`〈|EOS|〉`), EOT = 24 (`</assistant>`), `<think>` (18), `</think>` (19), `<assistant>` (23), `<tool_call>` (25), `</tool_call>` (26) |
| Chat template (`laguna_glm_thinking_v8`) | `<system>...</system>`, `<available_tools>`, `<user>...</user>`, `<assistant><think>...</think>...<tool_call>fn<arg_key>k</arg_key><arg_value>v</arg_value></tool_call></assistant>`, `<tool_response>...</tool_response>`; switchable `enable_thinking` (default `true`) |

## Checkpoints & honest Mac fit verdicts

| Repository / Variant | Form | Weight Bytes | Fit on 128 GB Mac (112 GiB usable) |
|---|---|---|---|
| `poolside/Laguna-S-2.1` | BF16 safetensors (46 shards) | 235.1 GB | Too large — names `INT4` / `GGUF Q4_K_M` as largest fitting variant |
| `poolside/Laguna-S-2.1-INT4` | INT4 | 99.7 GB | Fits (tight headroom) |
| `poolside/Laguna-S-2.1-GGUF` (`laguna-s-2.1-Q4_K_M.gguf`) | GGUF Q4_K_M (Q4_K experts, Q8_0 attention/dense) | 96,031,829,760 B (89.44 GiB) | Fits cleanly (~20.1 GiB free for KV cache after 2.5 GiB working bytes) |
| `poolside/Laguna-S-2.1-NVFP4-mlx` | NVFP4 MLX | 71.9 GB (67.0 GiB) | Fits (best headroom on 128 GB; largest fitting variant on 96 GB Mac) |
| `pipenetwork/Laguna-S-2.1-4bit` | MLX 4-bit | 66.2 GB (61.7 GiB) | Fits on 128 GB and 96 GB Macs |

On 64 GB, 32 GB, and 16 GB Macs, no Laguna-S-2.1 variant fits resident memory; `NativeModelFitVerdict` reports `status: "too_large"` honestly with `largestFittingVariant: nil` rather than fabricating fit. (GGUF MoE SSD expert streaming admission remains independently priced via `NativeGGUFMoEGeometry` / `NativeGGUFExpertStreaming`.)

## Behaviour & ownership

1. **GGUF inspection, validation & exact iSWA KV pricing (`GGUFArtifactSet`, `GGUFModelMetadata`, `packages/shared/src/gguf-geometry.ts`, `packages/shared/src/gguf-kv-geometry.ts`).**
   - `GGUFArtifactSet` captures bounded `laguna` architecture arrays (≤ 512 elements): `laguna.attention.head_count`, `laguna.attention.head_count_kv`, `laguna.attention.sliding_window_pattern`, and `laguna.expert_feed_forward_length`, plus `tensorDimensions` for `laguna` tensors.
   - `GGUFModelMetadata.validateAndPriceLaguna` validates all `llama_model_laguna` invariants before passing bytes to `llama.cpp`, preventing `GGML_ASSERT` / `GGML_ABORT` aborts:
     - `draft == 0`, `key_length == value_length`, positive finite `layer_norm_rms_epsilon`.
     - Per-layer `head_count` (scalar or `block_count` array) and `head_count_kv` (scalar or `block_count` array) with every `head_count[il]` divisible by `head_count_kv[il]`.
     - `leading_dense_block_count < block_count`, positive `feed_forward_length` when dense layers exist, valid MoE metadata (`expert_count` in `2...1024`, `expert_used_count` in `1...expert_count`, positive scalar/array `expert_feed_forward_length`, `expert_gating_func` in `0...4`).
     - Optional `sliding_window`: when `> 0`, resolves SWA layers identically to `llama_model_laguna::load_arch_hparams` (`load_swa_pattern(ml, 4, dense_first=true)`: explicit boolean/int array, else scalar period `p` with `il % p != 0`, else period 4 with `il % 4 != 0`). When absent or `0` (Laguna-M.1), all layers are full attention.
     - Required tensors: `token_embd.weight`, `output_norm.weight` (`output.weight` optional for tied fallback), per-layer `attn_norm`, `attn_qkv` or `attn_{q,k,v}`, `attn_output`, `attn_q_norm`, `attn_k_norm`, `attn_gate` (exact `[embedding, n_head_il]` per-head or `[embedding, n_head_il * key_length]` per-element dimensions), `ffn_norm`, leading dense `ffn_{gate,up,down}`, and MoE `ffn_gate_inp`, `exp_probs_b.bias`, `ffn_{gate,up,down}_exps`, `ffn_{gate,up,down}_shexp`.
   - Exact F16 hybrid iSWA KV pricing:
     - `kvBytesPerToken = fullKVHeadSum * (key_length + value_length) * 2` (on Laguna-S-2.1: `12 * 8 * 256 * 2 = 49,152` B/token, 4× lower than the naive 48-layer upper bound).
     - `slidingWindowBytesPerToken = swaKVHeadSum * (key_length + value_length) * 2` (on Laguna-S-2.1: `36 * 8 * 256 * 2 = 147,456` B/cell).
     - `cacheBytes(tokens:) = kvBytesPerToken * tokens + slidingWindowBytesPerToken * pad256(min(tokens, sliding_window + 512))` (at 32K context on Laguna-S-2.1: 1,761,607,680 bytes ≈ 1.64 GiB).
   - Shared TypeScript (`parseGgufTensorIndex`, `declaredGgufKvCache`, `ggufKvCacheBytes`, `readLibraryModelFits`) mirrors the exact same hybrid iSWA pricing for both GGUF headers and MLX `model_type: "laguna"` folders.

2. **Native Swift/MLX `LagunaForCausalLM` (`NativeLagunaModel.swift`, `ModelFit.swift`, `NativeModelCompatibility.swift`, `EngineVisionLoader.swift`, `EngineBenchmark.swift`).**
   - Registers `"laguna"` in `LLMTypeRegistry.shared` and `NativeModelFamilies.language` (single owner: `NativeLagunaArchitectureRegistration`).
   - Implements the exact Laguna forward pass in MLX Swift:
     - Token embedding (no MuP scaling), pre-attention RMSNorm (`rms_norm_eps = 1e-6`), per-layer query head count (`perLayerAttentionHeads[il]`), per-head QK RMSNorm (`q_norm`, `k_norm`).
     - Per-layer-type NeoX RoPE: partial-rotary YaRN (`LagunaYarnRoPE`, scaling only rotated channels by `attention_factor` / `0.1 * mscale * ln(factor) + 1.0`, matching `ggml_compute_forward_rope_flt`) on full-attention layers, and plain RoPE on SWA layers.
     - Hybrid full + sliding-window attention masks and caches (`makeHybridAttentionKVCache`), with sliding masks computed consistently for both `cache == nil` and incremental cached decode.
     - Softplus attention output gate (`softplus(g_proj(attn_norm_out).float32)`), supporting both per-head (`[B, L, n_head]` broadcast over `head_dim`) and per-element (`[B, L, n_head * head_dim]`) shapes, followed by `o_proj` and residual (no post-attention norm).
     - Pre-FFN RMSNorm, leading dense SwiGLU layers (`mlp_only_layers` / `leading_dense_block_count`), and sparse MoE layers with sigmoid (or softmax) routing, optional router logit softcapping, `e_score_correction` selection bias (unbiased scores used for weights), top-k normalization, `routed_scaling_factor` (2.5 on S-2.1), `SwitchGLU` experts, and parallel always-on `shared_expert` SwiGLU, followed by residual (no post-FFN norm), final RMSNorm, and `lm_head` (or tied embeddings).
     - `sanitize(weights:)` normalizes HF & MLX key conventions (`language_model.` prefix, `g_proj`/`o_gate`/`attn_gate`, `e_score_correction` aliases, `shared_experts` -> `shared_expert`, unfused `experts.{e}.*` / stacked `experts.*` / fused `gate_up_proj` -> `switch_mlp.*`).
   - `KVCacheGeometry(config:)` supports `model_type: "laguna"` including per-layer `num_attention_heads` arrays and period-4 dense-first SWA derivation when `layer_types` is omitted.

3. **Chat template, stop tokens, reasoning & tool-calling conventions (`ArchitectureModelPatches.swift`, `NativeModelCompatibility.swift`, `EngineParsers.swift`, `NativeLagunaModel.swift`).**
   - Tool-call format: `.glm4` (`<tool_call>fn<arg_key>k</arg_key><arg_value>v</arg_value></tool_call>`), matching `laguna_glm_thinking_v8` and `llama.cpp`'s Laguna autoparser patch.
   - Reasoning protocol: `<think>...</think>` with switchable `enable_thinking` (default `true`) and implicit end delimiter `<tool_call>`.
   - Stop/EOS markers: `</assistant>` always registered as a literal stop string and EOT marker (catching both single control token 24 and multi-token spellings after tool calls), plus `〈|EOS|〉` when declared as an added token.

4. **Honest fit verdicts & default mapped GGUF load reservation (`ModelFit.swift`, `EngineGGUFPerformance.swift`).**
   - `NativeModelFitVerdict.lagunaS21Variants` records BF16 (235.1 GB), INT4 (99.7 GB), GGUF Q4_K_M (96,031,829,760 B), NVFP4 MLX (71.9 GB), and MLX 4-bit (66.2 GB).
   - `NativeModelFitVerdict.assessGGUF(url:budget:contextTokens:alternatives:)` evaluates GGUF checkpoints from header metadata only without loading weights.
   - Default Metal `mmap` Laguna GGUF loads (`mmap != .off`, `mlock != true`, `gpuLayers == nil`, `cpuLayers == nil`, `moeCacheBytes == nil`, `hostWeightBytes == 0`, non-clustered) share their resident weight lease via `NativeGGUFPerformance.sharesStepLoadMapping` (matching `step35`), avoiding a spurious 2× transient weight reservation that would otherwise reject the 89.44 GiB Q4_K_M checkpoint on a 128 GB Mac (112 GiB app budget).

## Out of scope

- Loading or executing the 89.44 GiB `laguna-s-2.1-Q4_K_M.gguf` checkpoint on GPU in this lane (handled by the coordinator's serialized M5 Max GPU verification lane).
- Editing `packages/desktop/native/orvlet-engine/patches/**` or `docs/parity-data/**`.

## Qualification

- Swift CPU/tiny-model unit tests (`NativeLagunaRow2985Tests`):
  - Synthetic tiny Laguna GGUF inspection, validation, hybrid iSWA + M.1 all-full pricing, and fail-closed refusal of malformed `GGML_ASSERT`/`GGML_ABORT` hazards (`attn_gate` wrong width, `key_length != value_length`, missing MoE/shared/dense tensors, bad SWA pattern).
  - Synthetic tiny Laguna MLX config & forward pass (hybrid full YaRN partial-RoPE + SWA plain-RoPE, per-head AND per-element softplus gate, leading dense + sigmoid/bias/scaled MoE + shared expert, weight sanitization), greedy generation, and exact `prefill + incremental KV-cache decode` parity against full-sequence forward.
  - Chat template rendering (`enable_thinking` on/off, tools, multi-turn), stop-string/EOT patching (`</assistant>`, `〈|EOS|〉`), reasoning config, and `.glm4` tool-call parsing.
  - Guarded read-only metadata/header/catalog/fit-verdict + CPU-only `vocabulary_only` `CLabGGUF` template verification on `$ORVLET_LOCAL_MODELS_DIR/poolside--Laguna-S-2.1-GGUF/laguna-s-2.1-Q4_K_M.gguf` (zero weight tensors loaded onto GPU).
- Shared TS tests (`tests/laguna-gguf-geometry.row2985.test.ts`): synthetic & guarded real-file GGUF header parsing, iSWA KV pricing, and MLX library fit parity.
- Real 89 GiB M5 Max GPU generation and throughput verification remain in the coordinator's serialized GPU lane.
