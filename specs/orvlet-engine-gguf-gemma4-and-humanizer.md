# GGUF Gemma 4 native task/memory/fit adapter and humanizer support (parity row 2909)

Status: implemented (native GGUF task/memory/fit adapter, shared TS fit parity, MLX Gemma 4 KV geometry accuracy, and `gemma4_assistant` draft-only classification; real GPU generation verification remains with the serialized M5 Max GPU lane). Evidence: on-disk `ggml-org--gemma-4-{E2B,12B,26B-A4B,31B}-it-GGUF` headers and pinned `llama.cpp` v1.0.0 (`2d8a32502909ca065c41c4cf5f2fb1c427c047fc`, `src/models/gemma4.cpp`, `src/llama-kv-cache-iswa.cpp`, `src/llama-kv-cache.cpp`).

## Problem

Gemma 4 GGUF checkpoints (`general.architecture = gemma4`, including E2B, E4B, 12B, 26B-A4B MoE, 31B, and `jialinyyzz/humanizer`) use an interleaved sliding-window attention (iSWA) layout with distinct per-layer KV head counts (`gemma4.attention.head_count_kv` scalar on E2B or per-layer array on 12B/26B-A4B/31B), distinct full vs. SWA head widths (`key_length`/`value_length` = 512 vs. `key_length_swa`/`value_length_swa` = 256), optional KV-shared tail layers (`gemma4.attention.shared_kv_layers`, e.g. 20 of 35 on E2B), optional per-layer embeddings (`gemma4.embedding_length_per_layer_input`, e.g. 256 on E2B), optional double-wide FFN arrays (`gemma4.feed_forward_length`), and optional 128-expert MoE blocks (`gemma4.expert_count`, `gemma4.expert_used_count`, `gemma4.expert_feed_forward_length` on 26B-A4B).

Previously:
- `GGUFArtifactSet` dropped `gemma4`'s bounded arrays and `GGUFModelMetadata` charged every layer as full attention at the maximum KV head count and full head width, overcharging KV cache by 12x to 48x (e.g., 64 GiB instead of 3.7 GiB at 32K context on 31B, and 15 GiB instead of 940 MiB on 26B-A4B) and failing to validate `llama_model_gemma4`'s `GGML_ASSERT` preconditions before load.
- `packages/shared/src/gguf-geometry.ts` and `gguf-kv-geometry.ts` returned `null` for `gemma4` GGUF headers, leaving pre-download run plans without KV geometry.
- `KVCacheGeometry` in `ModelFit.swift` ignored `num_kv_shared_layers`, `num_global_key_value_heads`, and `global_head_dim` on MLX Gemma 4 configs, overcharging KV cache on E2B/E4B/12B/26B-A4B/31B.
- `gemma4_assistant` / `gemma4_unified_assistant` checkpoints (MTP speculative drafters implemented by `NativeGemma4AssistantMTPRow1274`) were misreported as "The native runtime does not yet implement 'gemma4_assistant'" instead of being classified as draft-only (`notForChat: true` / `not_a_chat_model`) checkpoints that pair with a Gemma 4 target via `mtpAssistant` + `mtpDepth`.

## Behaviour

1. **Bounded GGUF header capture (`GGUFArtifactSet`).**
   For `gemma4`, the metadata reader retains only these bounded architecture keys (≤ 512 elements where arrays):
   - `gemma4.attention.head_count_kv` (scalar UINT32/INT32 or array of UINT32/INT32, each in `1...4096`);
   - `gemma4.attention.sliding_window_pattern` (array of BOOL/UINT32/INT32, each `0` or `1`);
   - `gemma4.feed_forward_length` (scalar or array of positive integers `≤ 1_048_576`);
   - `gemma4.expert_feed_forward_length` (scalar or array of positive integers `≤ 1_048_576`).
   Malformed types, lengths, negative signed values, or out-of-range dimensions fail closed with `invalid_input`.

2. **Pre-load validation (`GGUFModelMetadata.validateAndPriceGemma4`).**
   Before passing any bytes to `llama.cpp`, `GGUFModelMetadata.inspect` validates every `llama_model_gemma4` precondition so corrupt or truncated GGUF headers fail cleanly with `CoreFailure` instead of triggering `GGML_ASSERT` aborts:
   - `general.type == "model"`, embedded non-empty `tokenizer.chat_template`, `draft == 0`.
   - `sliding_window_pattern` length equals `block_count`, every flag is `0` or `1`, and at least one layer is sliding (`is_swa_any()`).
   - `sliding_window` in `1...1_048_576`.
   - `shared_kv_layers` (default 0) `< block_count`, `kvFromStart = block_count - shared_kv_layers >= 2`, and for every shared layer `il >= kvFromStart` its reuse source `kvFromStart - (isSWA(il) ? 2 : 1)` has the same `isSWA` flag (matching `llama_model_gemma4::load_arch_hparams` and `llama_kv_cache` reuse checks).
   - `head_count_kv` (scalar or `block_count`-length array): every layer's KV head count divides `head_count` and is in `1...4096`.
   - `key_length == value_length` (both `1...1_048_576`) and `key_length_swa == value_length_swa` (both `1...1_048_576`).
   - Finite positive `attention.layer_norm_rms_epsilon`, valid positive `feed_forward_length` (scalar or `block_count` array).
   - Required tensors present: `token_embd.weight`, `output_norm.weight`, `rope_freqs.weight` (when any full-attention layer exists), per-layer attention/FFN weights and norms (requiring `attn_k.weight` / `attn_k_norm.weight` only for `il < kvFromStart`, keeping `attn_v.weight` optional for `attention_k_eq_v` layers).
   - When `embedding_length_per_layer_input > 0`: required PLE tensors (`per_layer_token_embd.weight`, `per_layer_model_proj.weight`, `per_layer_proj_norm.weight`, and per-layer `inp_gate.weight`, `proj.weight`, `post_norm.weight`).
   - When `expert_count > 1` (or any layer carries `ffn_gate_inp.weight`): valid `expert_count` (`2...1024`), `expert_used_count` (`1...expert_count`), positive `expert_feed_forward_length`, and per-layer MoE router/norm/expert tensors (`ffn_gate_inp.{weight,scale}`, `pre_ffw_norm_2.weight`, `post_ffw_norm_{1,2}.weight`, `ffn_down_exps.weight`, and `ffn_gate_up_exps.weight` or `ffn_{gate,up}_exps.weight`).

3. **Exact iSWA + shared-KV memory pricing (Swift and TypeScript).**
   Mirroring `llama-kv-cache-iswa.cpp` (`size_swa = GGML_PAD(std::min(kv_size, n_swa + n_ubatch), 256)`) and `llama-kv-cache.cpp` (`has_kv(il) = il < n_layer_kv_from_start`) at FP16:
   - Growing full-layer cost (`kvBytesPerToken`): sum over non-shared full layers `il < kvFromStart` with `!isSWA(il)` of `head_count_kv[il] × (key_length + value_length) × 2`.
   - Sliding-window per-cell cost (`slidingWindowBytesPerToken`): sum over non-shared SWA layers `il < kvFromStart` with `isSWA(il)` of `head_count_kv[il] × (key_length_swa + value_length_swa) × 2`.
   - Total cache bytes at context `tokens` (`GGUFModelMetadata.cacheBytes(tokens:)` and `ggufKvCacheBytes` in `packages/shared/src/gguf-kv-geometry.ts`):
     `kvBytesPerToken × tokens + slidingWindowBytesPerToken × pad256(min(tokens, sliding_window + 512)) + recurrentStateBytes`.
   - `LocalMLXModel.generationEstimate(tokens:)`, `GGUFModelMetadata`, `packages/shared/src/gguf-geometry.ts`, `packages/shared/src/gguf-kv-geometry.ts`, and `ModelRunPlan.tsx` share this exact pricing.

4. **MLX Gemma 4 KV geometry parity (`ModelFit.swift`, `local-model-library-fit-node.ts`).**
   `KVCacheGeometry(config:)` for `gemma4`, `gemma4_text`, `gemma4_unified`, and `gemma4_unified_text` counts only the `num_hidden_layers - num_kv_shared_layers` KV-owning layers (matching `Gemma4TextModel.newCache` and `Gemma4.newCache`), applies `global_head_dim` and `num_global_key_value_heads` (when `attention_k_eq_v` is true) to full-attention layers, and keeps `num_key_value_heads` and `head_dim` (`slidingHeadDim`) on sliding-window layers. `local-model-library-fit-node.ts` applies the same layer-subset and global/sliding head pricing for MLX Gemma 4 folders.

5. **Assistant drafter classification (`gemma4_assistant`, `gemma4_unified_assistant`).**
   Gemma 4 assistant checkpoints (`gemma4_assistant` in GGUF and `gemma4_assistant` / `gemma4_unified_assistant` in MLX) are speculative MTP drafters with no standalone K/V projections (`kvSharedOnly: true` in `mlx-swift-lm`, `ctx_other != nullptr` in `llama.cpp`). They are classified as `notForChat: true` / `not_a_chat_model` with a clear English message pointing to target pairing (`mtpAssistant` + `mtpDepth`), never misreported as an unimplemented chat family.

6. **Declared sampling defaults and raw completions.**
   `GGUFSamplingDefaults` reads `general.sampling.{temp,top_k,top_p,min_p,penalty_repeat}` from the GGUF header (for Gemma 4: `temp=1.0`, `top_p=0.95`, `top_k=64`; for humanizer: its declared defaults) below request and preset values. Raw `/v1/completions` keeps working without chat templates.

## Out of scope

- Auto-selecting a variant without the user's choice.
- Real GPU generation benchmarking on M5 Max (owned by the serialized GPU verification lane).

## Qualification

- CPU unit tests (`Gemma4GGUFRow2909Tests` and `tests/gemma4-gguf-geometry.row2909.test.ts`):
  - Exact metadata inspection, iSWA + shared-KV pricing, sampling defaults, MoE geometry, and CPU-only `vocabulary_only` `CLabGGUF` template/tool/thinking rendering across all 4 on-disk Gemma 4 GGUF sizes (E2B, 12B, 26B-A4B, 31B).
  - Refusal of malformed/corrupt GGUF headers (`GGML_ASSERT` hazards, missing PLE/MoE/core tensors, bad shared-KV source polarity, mismatched head dims, truncated bytes).
  - `gemma4_assistant` / `gemma4_unified_assistant` refusal as `notForChat: true` / `not_a_chat_model` in both MLX readiness and GGUF metadata inspection.
  - MLX `KVCacheGeometry` accuracy across E2B, E4B, 12B, 26B-A4B, and 31B configs.
  - TypeScript `parseGgufTensorIndex`, `declaredGgufKvCache`, `ggufKvCacheBytes`, `planModelRun`, and `readLibraryModelFits` parity across all 4 on-disk GGUF files and malformed inputs.
- Real GPU inference and Electron acceptance remain separate serialized verification gates.
