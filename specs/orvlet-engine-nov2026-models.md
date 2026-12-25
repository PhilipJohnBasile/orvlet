# Native Latest November 2026 Open-Weight Model Families Support

Status: Implementing (native MLX Swift adapters, updated `llama.cpp` GGUF architectures, chat/stop conventions, exact memory fit accounting, catalog entries, and Family Health Board rules for the November 2026 wave of trending open-weight models).

## Scope

This specification defines Orvlet's native support for the latest November 2026 open-weight models trending on Hugging Face alongside the Inkling family (`specs/orvlet-engine-inkling-family.md`):

| Model | Repository | `model_type` (MLX / GGUF) | Architecture Summary | License |
|---|---|---|---|---|
| **Microsoft Aion 1.0 Instruct 2.3B** | `microsoft/Aion-1.0-Instruct-2.3B` | `aion_instruct` | 28-layer hybrid sliding/full GQA with per-head Q/K RMSNorm, per-layer-type RoPE (`sliding_attention` vs `full_attention`), SwiGLU, tied embeddings, 32K context | MIT |
| **SenseNova Loop 9B** | `sensenova/SenseNova-Loop-9B`, `sensenova/SenseNova-Loop-9B-Preview`, `sensenova/SenseNova-Loop-9B-GGUF` | `sensenova_loop` | Shared-weight looped hybrid GatedDeltaNet + full-attention decoder (`loop_settings: start..end × eval_count`) with per-visit independent KV/recurrent cache slots and optional FP32 Sinkhorn mHC residual routers (`streams ∈ {2, 4}`) | Apache-2.0 |
| **Maxwell V1 Flash** | `maxwell-model/Maxwell-V1-Flash` | `maxwell_moe` | 45-layer block-sparse GQA with QK RMSNorm, 256-expert sigmoid-routed MoE (`top_k=12`, expert bias, shared expert), 512K context | Apache-2.0 |
| **OVHai Olala v1.0 Mini 7A1B** | `OVHaiLLM/Olala-v1.0-mini-7A1B`, `OVHaiLLM/Olala-v1.0-mini-7A1B-GGUF` | `olala` | 36-layer hybrid Mamba-3 MIMO (`M`, 29 layers) + Differential Tensor Product Attention V2 (`V`, 7 layers, `slw_wsize=32768`, `tpa_rank=4`, `num_noise_heads=12`) with GeodesicNorm hyperspherical residuals, latent ReLU² MoE (256 experts top-6, `moe_routed_input_dim=384`) + shared ReLU² expert, 100K context | Apache-2.0 |
| **Tencent Hy4** | `tencent/Hy4` | `hy_v4`, `hy_v4_vl` (and `hy4`) | 78-layer gated MLA + DeepSeek Sparse Attention MoE (256 experts top-8), 1M context, native multimodal | Tencent Hy License |
| **Moonshot Kimi K3 / K3.1 Pro** | `moonshotai/Kimi-K3.1-Pro` | `kimi_k3`, `kimi_k31` (GGUF `kimi-k3`, `kimi-k31`) | Frontier sparse MoE / Kimi-Linear 1M-context architecture | Modified MIT / Kimi |
| **DeepSeek V4.1 & MiniMax M3.1 GGUF + Nov 2026 GGUF Wave** | `deepseek41`, `minimax-m3`, `sensenova_u1`, `domynedge`, `ricursive`, `k2-horizon`, `beam`, `kolibri1` | GGUF via pinned `llama.cpp` `e50c254a` | Admitted in `GGUFModelMetadata` with exact hybrid/chat memory accounting | Per checkpoint |
| **Qwen 3.5/3.8 Derivatives (`RadixArk/DaisyRose-27B`, `Cloudflare/clairic`)** | `qwen3_5` | `qwen3_5` | Already natively supported by Orvlet's Qwen3.5 hybrid GatedDeltaNet + full-attention VLM/LLM loaders | Per checkpoint |

Primary implementation files:
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeLatestNov2026Models.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeSenseNovaLoopModel.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeMaxwellMoEModel.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeOlalaModel.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeHy4FlashModel.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativePopularModelFamiliesRegistration.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/NativeModelCompatibility.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineVisionLoader.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/ArchitectureModelPatches.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/ModelFit.swift`
- `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/GGUFModelMetadata.swift`
- `packages/shared/src/very-large-open-models.ts`
- `packages/shared/src/family-health-board.ts`
- `scripts/family-matrix/trending-identity.mjs`

## Native MLX Swift Architecture Details

### 1. `aion_instruct` (`NativeAionInstructModel`)
- Exact port of `microsoft/Aion-1.0-Instruct-2.3B` (`modeling_aion_instruct.py`, MIT):
  - `embed_tokens` (optionally tied to `lm_head` via `tie_word_embeddings`), 28 decoder layers, final `RMSNorm(eps)`.
  - Each layer applies `input_layernorm` -> `AionInstructAttention` (GQA with `q_norm` and `k_norm` `RMSNorm(head_dim)`, per-layer-type RoPE using `rope_parameters[layer_type].rope_theta`, full causal mask on `"full_attention"` and `RotatingKVCache(maxSize: sliding_window)` on `"sliding_attention"`) -> residual -> `post_attention_layernorm` -> SwiGLU `MLP(gate_proj, up_proj, down_proj)` -> residual.
  - Stop markers: `<|endoftext|>`, `<|im_end|>`, `<|end|>`.

### 2. `sensenova_loop` (`NativeSenseNovaLoopModel`)
- Exact real-checkpoint port of `sensenova/SenseNova-Loop-9B-Preview` (`modeling_sensenova_loop.py`, Apache-2.0) in `NativeSenseNovaLoopModel.swift`:
  - Validates `loop_settings` (`0 <= start < end <= num_hidden_layers`, `eval_count >= 1`, `counts == [eval_count]`), `layer_types` (`"full_attention"` and `"linear_attention"` with at least one `"full_attention"`), and optional `mhc` (`streams ∈ {2, 4}`, `iterations >= 1`, `pre_scale > 0`, never crossing a loop phase boundary).
  - Implements Qwen3.5 hybrid layers: 3/4 `linear_attention` (`SenseNovaGatedDeltaNet` with depthwise `conv1d`, `in_proj_qkv`/`z`/`b`/`a`, `dt_bias`, `A_log`, `SenseNovaRMSNormGated`, `out_proj`, and `MLXLMCommon.gatedDeltaUpdate` Metal kernel) and 1/4 `full_attention` (`SenseNovaFullAttention` with 2× gated `q_proj`, partial RoPE `0.25`, `q_norm`/`k_norm`, and sigmoid output gate).
  - Builds virtual execution plan `range(0..<start) + repeat(range(start..<end), eval_count) + range(end..<num_hidden_layers)` with 56 independent `MambaCache` / `KVCacheSimple` slots while sharing physical layer weights across loop visits.
  - Implements FP32 `Sinkhorn` log-space doubly-stochastic normalization and `SenseNovaMHCRouter` (`mhc_attn`, `mhc_ffn`) across `[mhc.start, mhc.end)`.
  - `sanitize(weights:)` strips `model.visual.*` and `mtp.*`, rewrites `model.language_model.` -> `model.`, transposes depthwise `conv1d.weight` to `[C, K, 1]`, and shifts zero-centered RMSNorms (`input_layernorm`, `post_attention_layernorm`, `model.norm`, `q_norm`, `k_norm` — excluding `linear_attn.norm`) by `+1.0`.

### 3. `maxwell_moe` (`MaxwellMoeModel`, rows #3286 and #1721)

- Port the local `maxwell-model/Maxwell-V1-Flash` reference for base autoregressive inference. Use all 45 decoder layers, 32 query heads and 4 KV heads of width 128, and the checkpoint's unscaled split-half RoPE (base 20,000,000, trained context 524,288). The Q/K layer norms apply RMS normalization and their learned weights in FP32 before casting back. Refuse other rotary scaling and compressed or sliding-window attention configurations at config admission.
- Use the learned `self_attn_hyper_connection` and `mlp_hyper_connection` to aggregate and mix four residual streams. Apply FP32 row softmax, initial column normalization, then 19 row/column normalization pairs with epsilon 1e-6. Cast the resulting gates and mixing matrices back before FP32 stream aggregation and mixing. Contract using the learned `hc_head`, then apply the final RMS norm and FP32 vocabulary projection.
- At every layer, score raw index keys against the learned index query in FP32, take a block maximum independently per KV group, and pick up to 16 eligible remote blocks of 128 tokens. Add the fixed eight prefix and eight block-aligned local blocks, and apply the causal cutoff within the current block. The layer's cache owns main keys, values, and one index key per token with a common offset. Process query chunks with that same absolute position rule for fresh prefill, resumed prefill and decode. Full-history storage is 2,304 BF16 bytes per layer per token (103,680 across 45 layers), and hyper-connection activations have no persistent state. The quantized KV adapters are unavailable for this cache layout.
- Choose the dense MLP for the indices named by `mlp_only_layers` (0, 1 and 2 in the checkpoint). Remaining layers select 12 of 256 experts by FP32 sigmoid score plus `expert_bias`, normalize the original scores of the selected experts, accumulate contributions in expert order, and add the shared expert.
- The language loader validates every base tensor name, shape and dtype and rejects duplicate or incomplete expert banks. Stack one complete projection at a time in numeric expert order as shards arrive, releasing the source tensors when the bank is realized. The checkpoint has 33,471 base tensors (71,941,496,582 payload bytes) and a separate `mtp_layers.0.*` namespace of 799 tensors (1,679,644,278 bytes). Base generation discards tensors under declared MTP layer indices, skips auxiliary-only shards and allocates no MTP cache. This loading path accepts original BF16/FP32 weights. In-situ quantization and MTP execution are outside its scope.

### 4. `olala` (`NativeOlalaModel`)
- Exact real-checkpoint port of `OVHaiLLM/Olala-v1.0-mini-7A1B` (`modeling_olala.py`, Apache-2.0) in `NativeOlalaModel.swift`:
  - Unit-normalized `model.embedding` (`normalize_embeddings_ngpt`), optional `final_norm`, and `lm_head`.
  - Hyperspherical `OlalaGeodesicNorm` residual updates (`geodesic_mixer`, `geodesic_mlp`) with `1/(layer_idx + 1)` depth scaling and `π/4` clamp.
  - `'M'` layers (`OlalaMamba3Mimo`, 29 of 36 layers): `in_proj` (`z, x, dt, A, trap`), `in_proj_dyn` (`B, C, angles`), zero-centered `B_norm`/`C_norm`, `B_bias`/`C_bias`/`D`/`dt_bias`/`in_proj_mimo_x`/`in_proj_mimo_z`/`out_proj_mimo`, chunk-64 Metal GEMM prefill and single-step decode recurrence stored in `ArraysCache(size: 4)`.
  - `'V'` layers (`OlalaDiffTPAttention`, 7 of 36 layers): rank-4 Tensor Product Attention (`c_q`, `W_A_k`, `W_A_v`, `W_B_k`, `W_B_v`), causal token shift (`shift_proj_k`/`v`, cached via `CacheList(RotatingKVCache(maxSize: slw_wsize), ArraysCache(size: 2))`), zero-centered `q_norm`/`k_norm`, scalable softmax (`softmax_scaler * log(min(pos+1, slw_wsize))`), softcap `150.0`, `use_completed_p` `1/head_dim` scale, differential signal-minus-noise recombination (`lambda_proj`), and elementwise `silu(gate_proj + 1.15)` gate.
  - `OlalaMoEBlock`: FP32 sigmoid + `expert_bias` top-6 routing scaled by `2.45`, latent projection `down_proj` (`1536 -> 384`), single-dispatch `MLX.gatherMM` over 256 routed ReLU² experts (`experts.experts.weight` / `experts.output_experts.weight`), `up_proj` (`384 -> 1536`), plus shared ReLU² MLP (`shared_experts`).
  - `KVCacheGeometry(config:)` prices `olala` accurately: only `V` layers allocate sliding KV cache (`num_noise_heads = num_attention_heads - num_signal_heads_diff = 12` KV heads, window `slw_wsize = 32768`), while `M` layers allocate fixed Mamba-3 MIMO state (`mamba_d_state`, `mamba_headdim`, `mamba_mimo_dim`).

### 5. `hy_v4` / `hy_v4_vl` (`tencent/Hy4`) and `kimi_k3` / `kimi_k31` (`moonshotai/Kimi-K3.1-Pro`)
- Extends `NativeHy4FlashContract.supportedModelTypes` to include `hy_v4` and `hy_v4_vl` (handling `gated_mla` / `deepseek_sparse_attention` configs cleanly without requiring `latent_moe_dim` when standard sparse MoE `num_experts` is declared).
- Registers `kimi_k3` and `kimi_k31` in `LLMTypeRegistry.shared`, `NativeModelFamilies.language`, `ArchitectureModelPatches`, and `GGUFModelMetadata`.

## Verification Scope

- **Unit & Swift tests (`NativeInklingAndNov2026Tests.swift`, `veryLargeModelsRow2986.test.tsx`)**:
  - Config decoding, refusal matrices, exact `KVCacheGeometry` memory accounting, synthetic forward parity (including hybrid GatedDeltaNet + full attention + Sinkhorn mHC for `SenseNovaLoopModel` and chunk-64 vs step-1 Mamba-3 MIMO + Differential TPA V2 token-shift parity for `OlalaModel`), checkpoint key sanitization, `LLMTypeRegistry.shared` registration, `NativeModelReadiness.assess`, `GGUFModelMetadata` admission, `ArchitectureModelPatches`, `familyOfText`, and `VERY_LARGE_OPEN_MODELS` fit verdicts.
- **Live Apple M5 Max real-checkpoint verification**:
  - Real `microsoft/Aion-1.0-Instruct-2.3B` safetensors loaded natively through `NativeAionInstructModel` on MLX Metal (temperature-0 chat, streaming, prefill/decode speed receipt).
  - Real `OVHaiLLM/Olala-v1.0-mini-7A1B` BF16 safetensors (`13.59 GB`) loaded natively through `NativeOlalaModel` on MLX Metal (temperature-0 chat, streaming, prefill/decode speed receipt).
  - Real `sensenova/SenseNova-Loop-9B-Preview` BF16 safetensors (`19.34 GB`) loaded natively through `NativeSenseNovaLoopModel` on MLX Metal (temperature-0 chat, streaming, prefill/decode speed receipt).
  - Real `ggml-org/Inkling-2-Mini-GGUF` (`Inkling-2-Mini-IQ4_NL.gguf` + `mmproj-Inkling-2-Mini-BF16.gguf`) loaded natively through pinned `llama.cpp` `e50c254a` on Metal (temperature-0 chat, streaming, reasoning, tool calling, vision, prefill/decode speed receipt).
- **Unrun (weights not downloaded on disk)**:
  - Multi-hundred-GB checkpoints (`Inkling` 1T, `Inkling-Small`, `Inkling-2-Small`, `tencent/Hy4`, `moonshotai/Kimi-K3.1-Pro`) are verified via exact public Hugging Face configs, synthetic tensors, and fit planning.
  - Maxwell V1 Flash source verification covers the original config and shard headers, synthetic strict loading, and FP32/BF16 miniature Python-reference logits across prefill and decode. The full 73.62 GB checkpoint load and peak-memory measurement are reserved for real-checkpoint qualification on the M5 Max.
