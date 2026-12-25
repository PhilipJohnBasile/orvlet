# Ling family support (row 2980)

Part of the Orvlet Engine (`specs/orvlet-engine.md`). Row 2980: the inclusionAI Ling family (Ling 3.0 Tiny, 3.0 Flash,
3.1 Flash) runs in Orvlet, including its tool-call and reasoning format.

## Checkpoints (Hugging Face, checked 2026-11-01)

| Model | `model_type` | Params | Layers / experts | Context | Smallest published quants |
|---|---|---|---|---|---|
| `inclusionAI/Ling-3.0-tiny` | `bailing_hybrid` (`BailingMoeV3ForCausalLM`) | about 8B | 24 / 128 (top 8) | 131,072 | GGUF Q4_K_M 4.8 GB, Q8_0 8.4 GB (official) |
| `inclusionAI/Ling-3.0-flash` | `bailing_hybrid` | 124B | 42 / 512 (top 8) | 262,144 | MLX 4-bit 70 GB (TensorFold); GGUF Q4_K_M 75 GB, IQ1_S 32 GB (AtomicChat) |
| `inclusionAI/Ling-3.1-flash` (and `-1019`) | `bailing_hybrid` | 572B | 72 / 512 (top 8) | 262,144 | GGUF IQ1_S 131 GB (bartowski), MLX oQ2e 193 GB |

Ring: the inclusionAI Ring line stops at Ring-2.6-1T (a 1T model, fit verdict only); there is no Ring 3.x repository.

## What the engine already knew (before this row)

- GGUF path: the pinned llama.cpp b12015 registers `bailingmoe3` (`llama-arch.cpp`), so a Ling 3.x GGUF loads through the engine's
  llama.cpp backend.
- MLX path: `NativeModelFamilies.language` lists `bailing_moe` (Ling-lite / Ling-flash-2.0 generation) only. `bailing_hybrid` (KDA linear
  attention plus MLA, grouped layers) is not registered in the pinned mlx-swift-lm. mlx-lm ships `bailing_hybrid.py`, so the Python
  reference could run it, but the Swift engine cannot load Ling 3.x safetensors.

## Gap list

1. **MLX `bailing_hybrid` / `bailing_moe_v3` / `bailing_moe_linear` port (implemented in Row 3336; GPU full-checkpoint qualification pending).** Native MLX Swift decoders, recurrent/KV rollback caches, ModelFit pricing, and `LLMTypeRegistry` registration are specified in `specs/orvlet-engine-bailing-ling3-row-3336.md` and verified on pure CPU against `mlx_lm` golden logits and `Ling-3.0-tiny` `config.json`/safetensors headers; full-weight GPU parity against `mlx_lm` on `inclusionAI--Ling-3.0-tiny` remains unrun in the CPU-only lane.
2. Ling 3.1 Flash does not fit this Mac in any published quant (see verdict below).
3. Everything else is measured in `docs/parity-workstreams/receipts/n5-20261031/2980/`.

## Fit verdicts (128 GB M5 Max, about 96 to 110 GB usable for weights plus cache)

- Ling 3.0 Tiny: fits at any quant, bf16 15.8 GB included.
- Ling 3.0 Flash: fits as Q4_K_M GGUF (75 GB) or 4-bit MLX (70 GB); Q5_K_M (88 GB) is the largest that leaves room for context; Q6_K (102 GB) does not.
- Ling 3.1 Flash: 572B parameters. The smallest published GGUF (IQ1_S, 131 GB) and MLX (oQ2e, 193 GB) exceed memory. Does not fit; the
  largest variant that fits is none published; Ling 3.0 Flash Q4_K_M is the largest family member that runs.

## Method

`scripts/family-eval/run.mjs --family scripts/family-eval/families/ling.json`: loads each GGUF through the engine, compares the engine's
rendered chat template with the Hugging Face template (transformers), compares temperature-0 replies with llama-server (llama.cpp
reference, run before the engine loads), runs a tool-call round trip and records prefill and decode speed.

## Local checkpoint inspection (2026-11-20)

Real checkpoints inspected read-only on disk (no weights downloaded or mutated):

| Local path | Format / architecture | Verified geometry |
|---|---|---|
| `Models/inclusionAI--Ling-3.0-tiny` | HF safetensors (`bailing_hybrid`, `BailingMoeV3ForCausalLM`) | 24 layers (`layer_group_size: 4` -> 18 KDA linear-attention + 6 MLA full-attention layers), `hidden_size: 1536`, 16 heads, `head_dim: 128`, `short_conv_kernel_size: 4`, `kda_safe_gate: true`, `kda_lower_bound: -5`, `kv_lora_rank: 512`, `q_lora_rank: 256`, `qk_nope_head_dim: 128`, `qk_rope_head_dim: 64`, `v_head_dim: 128`, `first_k_dense_replace: 1`, 128 routed experts (top 8, 8 groups / top 4, `routed_scaling_factor: 2.5`) + 1 shared expert, context `131,072`, `eos_token: <|role_end|>` (156895). |
| `Models/inclusionAI--Ling-3.0-tiny-GGUF/Ling-3.0-tiny-Q8_0.gguf` | GGUF v3 (`bailingmoe3`, Q8_0, 8,408,187,808 bytes, 526 tensors) | `block_count: 24`, `embedding_length: 1536`, `context_length: 131072`, `attention.head_count: 16`, `attention.head_count_kv: [0,0,0,1, ...]` (18 zeros for KDA + 6 ones for MLA at layers 3, 7, 11, 15, 19, 23), `attention.key_length: 576` (`512 + 64`), `attention.value_length: 128`, `attention.key_length_mla: 192`, `attention.value_length_mla: 128`, `attention.kv_lora_rank: 512`, `attention.q_lora_rank: 256`, `rope.dimension_count: 64`, `kda.head_dim: 128`, `ssm.conv_kernel: 4`, `kda.safe_gate: true`, `kda.gate_lower_bound: -5.0`, `leading_dense_block_count: 1`, `expert_count: 128`, `expert_used_count: 8`, `expert_shared_count: 1`, `expert_feed_forward_length: 512`, `expert_gating_func: 2` (sigmoid), `general.sampling.{temp: 1.0, top_k: 20, top_p: 0.95}`. |

## Native `bailingmoe3` GGUF task and memory adapter

Pinned `llama.cpp` v1.0.0 (`2d8a32502909ca065c41c4cf5f2fb1c427c047fc`) compiles and executes `LLM_ARCH_BAILINGMOE3` (`src/models/bailingmoe3.cpp`, trunk KDA+MLA+MoE graph plus optional single-layer MTP graph) and includes the Bailing V3 chat-template autoparser patch (`common/chat-diff-analyzer.cpp`).

Before handing any `bailingmoe3` GGUF to `llama_model_load_from_file`, Orvlet Engine's admission path (`GGUFArtifactSet` and `GGUFModelMetadata`) enforces the exact architecture invariants and memory layout:

1. **Bounded metadata capture (`GGUFArtifactSet`)**:
   - Retains scalar float32/float64 metadata values (for `bailingmoe3.kda.gate_lower_bound` and `bailingmoe3.attention.layer_norm_rms_epsilon`), bounded `bailingmoe3.attention.head_count_kv` integer arrays (`1...512` layers, nonnegative entries `<= 4096`), and scalar or bounded array `bailingmoe3.expert_feed_forward_length` (`1...512` layers).
2. **Strict pre-load admission (`GGUFModelMetadata`)**:
   - Requires `bailingmoe3.attention.head_count_kv` to be an explicit array matching `block_count` (never silently falling back to `full_attention_interval`), with at least one trunk MLA attention layer (`head_count_kv[il] > 0`), at least one trunk KDA recurrent layer (`head_count_kv[il] == 0`), every nonzero entry dividing `attention.head_count`, `nextn_predict_layers <= 1` (matching `bailingmoe3.cpp`'s `graph_mtp` assertion), and every draft layer having `head_count_kv[il] > 0`.
   - Enforces the KDA invariants that `bailingmoe3.cpp` asserts at load: `kda.safe_gate` must be absent or `true`, `kda.gate_lower_bound` must be finite and strictly `< 0`, `attention.layer_norm_rms_epsilon` must be finite and `> 0`, `kda.head_dim > 0`, and `ssm.conv_kernel` must be explicitly present in `2...64`.
   - Enforces MLA and MoE geometry: `kv_lora_rank > 0`, `rope.dimension_count > 0`, `key_length_mla > rope.dimension_count`, `value_length_mla > 0`, `key_length >= kv_lora_rank + rope.dimension_count`, `leading_dense_block_count < trunk` (with positive `feed_forward_length` when dense leading layers exist), `expert_count` in `1...1024`, `expert_used_count` in `1...expert_count`, `expert_shared_count <= 64`, `expert_gating_func` in `1...4`, and positive `expert_feed_forward_length` (scalar or full-length array).
   - Validates trunk tensor completeness (and MTP layer tensors when `nextn_predict_layers == 1`) matching `bailingmoe3.cpp`: global `token_embd.weight` and `output_norm.weight`; per-layer KDA (`ssm_conv1d_{q,k,v}.weight`, split `attn_{q,k,v}.weight` or fused `attn_qkv.weight`, `ssm_f_a.weight`, `ssm_beta.weight`, `ssm_a`, `ssm_dt.bias`, `ssm_g_a.weight`, `ssm_norm.weight`) vs MLA (`attn_q_a/a_norm/b` or `attn_q`, `attn_kv_a_mqa.weight`, `attn_kv_a_norm.weight`, `attn_k_b.weight`, `attn_v_b.weight`, `attn_gate.weight`); dense vs MoE+shared FFN tensors.
3. **Exact KV and recurrent state memory pricing**:
   - In pinned `llama.cpp` (`llama-kv-cache.cpp`), `bailingmoe3` is MLA (`hparams.is_mla() == true`, `has_v = false`, `build_inp_mem_hybrid_k()`), so its F16 KV cache stores only the compressed latent+RoPE K vector per attention layer:
     `kvBytesPerToken = sum_{il < trunk}(head_count_kv[il]) * key_length * 2`.
     For Ling-3.0-tiny: `6 * 1 * 576 * 2 = 6,912` bytes/token.
   - Its F32 KDA recurrent state across all `R` recurrent trunk layers is:
     `recurrentStateBytes = R * (3 * (ssm.conv_kernel - 1) * heads * kda.head_dim + heads * kda.head_dim * kda.head_dim) * 4`.
     For Ling-3.0-tiny: `18 * (3 * 3 * 2048 + 16 * 128 * 128) * 4 = 20,201,472` bytes (~19.27 MiB).
   - `NativeGGUFMoEGeometry` classifies `ffn_{gate,up,down}_exps.weight` as routed experts while keeping `ffn_*_shexp.weight`, `ffn_gate_inp.weight`, and leading dense FFN layers resident, enabling SSD routed-expert streaming when a larger Ling checkpoint exceeds the resident budget (while refusing loads whose dense + single-layer expert + KV floor cannot fit).
4. **Chat template, tool-call, reasoning and stop-token conventions**:
   - Bailing V3 uses `<role>SYSTEM|HUMAN|ASSISTANT|OBSERVATION</role>` with `<|role_end|>` as the turn-end/EOS token, switchable `<think>...</think>` reasoning (`enable_thinking` / `thinking_option`), `<tool_call>{name}\n<arg_key>{k}</arg_key>\n<arg_value>{v}</arg_value>\n</tool_call>` (matching Orvlet's `.glm4` XML tool-call format), and `<tool_response>` inside `OBSERVATION`.
   - `ArchitectureModelPatches` includes `<|role_end|>` for `bailing_hybrid` and `bailing_moe`.
   - `ChatConventionsRegistry` and `NativeModelLoadConfiguration` map `bailing_hybrid` to `.glm4` tool calls and `.thinkTagsWithEnableThinking` reasoning.
5. **Pre-download GGUF geometry and `bailing_hybrid` fit metadata (`packages/shared`, `ModelFit.swift`)**:
   - `KVCacheGeometry(config:)` prices `bailing_hybrid` using `layer_group_size` (matching `modeling_bailing_moe_v3.py`), KDA recurrent state (`short_conv_kernel_size`, `num_attention_heads`, `head_dim`), and MLA latent dimensions.
   - `packages/shared/src/gguf-geometry.ts` and `gguf-kv-geometry.ts` parse bounded `bailingmoe3.attention.head_count_kv` arrays and `bailingmoe3` KDA/MLA metadata so pre-download `ModelRunPlan` fit estimates charge the exact K-only MLA `bytesPerToken` and `recurrentStateBytes` without downloading weights.
   - Native Swift MLX execution for `bailing_hybrid`, `bailing_moe_v3`, and `bailing_moe_linear` is governed by `specs/orvlet-engine-bailing-ling3-row-3336.md` (`NativeModelFamilies.language` includes all three families with `LLMTypeRegistry` registration and `MambaCache`+`KVCacheSimple` rollback caches); full-weight GPU verification on `inclusionAI--Ling-3.0-tiny` safetensors remains unrun in the CPU-only lane.

## Historical local inventory (2026-11-02)

Earlier snapshot before `Ling-3.0-tiny-Q8_0.gguf` and `Ling-3.0-tiny` safetensors were present on disk:

| Local path | What is there | Bytes |
|---|---|---|
| `Models/inclusionAI--Ling-3.0-tiny-GGUF` | Hugging Face metadata only, no `.gguf` | 6.2 MB |
| `Models/inclusionAI--Ling-3.0-flash-GGUF/Q4_K_M_STOCK` | empty directory; two `.incomplete` shards in `.cache` | 12 GB of 75.3 GB |
| `Models/inclusionAI--Ling-3.0-flash-ref` | `config.json`, modeling code, tokenizer, template, 5.8 MB weight index | 18 MB |
| `Models/inclusionAI--Ling-3.0-tiny-ref` | same, no weights | 13 MB |
| `Models/inclusionAI--Ling-3.1-flash-ref` | same, no weights | 31 MB |

Upstream sizes checked on the Hub the same day: `inclusionAI/Ling-3.0-tiny-GGUF` Q4_K_M 4.8 GB (bf16 15.8 GB);
`AtomicChat/Ling-3.0-flash-GGUF` Q4_K_M 75.3 GB in two shards (the repository holds 2.34 TB across its quant
folders); `bartowski/Ling-3.1-flash-GGUF` starts at about 131 GB (IQ1_S), repository 7.36 TB.

Missing for full family GPU Have verification: GPU inference parity run on `Ling-3.0-tiny-Q8_0.gguf` (deferred out of CPU-only implementation lane) and Ling 3.0 Flash GGUF Q4_K_M (75.3 GB). Ling 3.1 Flash does not fit at any published quant (about 131 GB at IQ1_S). No download was made in this lane.
