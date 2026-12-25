---
id: council-r4-wave-a4-frontier-models-steering-and-long-context
title: Wave A4 frontier model contracts, activation steering, M-RoPE, WebClick grounding and long-context planners
type: architecture-design
status: draft
---

# Wave A4 frontier model contracts, activation steering, M-RoPE, WebClick grounding and long-context planners

## Ownership and boundaries

`@orvlet/shared` owns these pure-CPU reference contracts, validators, mathematical planners, and coordinate codecs for parity ledger rows `#3355`, `#3373`, `#3380`, `#3386`, `#3389`, and `#3390`. All functions are deterministic, synchronous-I/O-free, network-free, and GPU-free.

- **Single owner:** each module validates caller-supplied manifests, memory budgets, batch cache descriptors, tool envelopes, and coordinates without holding hidden global mutable state.
- **Engine and host boundary:** native Swift MLX kernel execution, Metal/UMA buffer allocation, screenshot capture, and tool execution approval remain owned by `OrvletEngine` and the Local Host.
- **Migration boundary:** no persisted settings, database tables, or cache wire formats require migration.
- **Verification boundary:** unit tests certify pure-CPU contract logic, numerical invariants, and fail-closed rejection only; real GPU/Metal weights, throughput, and live Electron/VLM runs require separate runtime qualification.

## Row 3355: Raon-1 Mini, multi-stream DFlash2, activation steering, and simultaneous tool calling

1. **Checkpoint and multi-stream DFlash2 admission (`raon1_mini`):**
   - Requires `model_type === "raon1_mini"` and SPDX license `"Apache-2.0"`.
   - Enforces canonical hybrid recurrent-attention (RDA with separate erase and write gates) plus MLA geometry: `hidden_size === 2560`, `max_position_embeddings === 262_144`, `kv_lora_rank === 512`, `q_lora_rank === 576`, `mla_use_nope === true`, `mla_use_output_gate === true`, SiTU activation (`hidden_act === "situ"`, `beta === 4.0`, `linear_beta === 25.0`), and 128 routed experts (top-6 sigmoid) plus 1 shared expert.
   - Enforces the 6x6 Council primary-config correction for `Raon-1-mini-dflash2`: the target MLA layers carry an explicit NoPE layer schedule (`mla_use_nope === true`), while the released DFlash2 drafter retains RoPE with `rope_theta === 10_000_000`, matching top-level `sliding_window === 2048` and `dflash_config.swa_window_size === 2048`, `target_streams_per_layer === 4`, `5` tapped target layers, and exact `5 * 4 * 2560 === 51_200` tap feature width (rejecting legacy 1-stream `12_800` assumptions).
2. **Activation-steered `reasoning_effort_steering.alpha` controller:**
   - Maps reasoning effort levels to bounded steering alpha in `[0, 1]`: `none -> 0`, `low -> 0.3`, `medium -> 0.1`, `high -> 0.05`, `xhigh -> 0.02`, `max -> 0`.
   - Resolves the upstream `config.json` vs `README.md` conflict (`0` vs `0.1` for `none`) fail-closed: `none` MUST enforce `alpha === 0`, skip steering-vector injection, and satisfy exact bit-identical IEEE-754 golden-logit zero-perturbation equivalence.
3. **Simultaneous parallel tool-call envelope parser:**
   - Validates OpenAI and Anthropic multi-tool envelopes alongside active DFlash2 + steering configurations.
   - Enforces unique non-empty call IDs, declared tool membership, bounded JSON/object payload size and depth, prototype-key rejection, schema parameter validation, and deterministic execution ordering.

## Row 3389: Raon-1 Nano smaller-Mac admission (Rapid-MLX 1.0.5)

- Extends Raon-1 family admission to smaller Apple Silicon Macs (`8 GB`, `16 GB`, `24 GB`, `36 GB` unified memory) with Apache-2.0 license enforcement, tool calling, and reasoning-effort steering support.
- Enforces per-tier macOS OS headroom floors (`8 GB -> 2.5 GiB`, `16 GB -> 4.0 GiB`, `24 GB -> 5.0 GiB`, `36 GB -> 6.0 GiB`) and fails closed whenever caller-supplied OS reserve violates the floor or remaining UMA cannot hold quantized weights plus minimum safe KV cache at `0` swap bytes.
- Selects the highest-fidelity safe quantization tier (`8bit`, `6bit`, or `4bit`) and page-aligned maximum context ceiling without swap thrashing.

## Row 3373: Holo4 per-cache M-RoPE BatchKVCache, reasoning discovery, and Qwen3.8-27B OpenCode profile

1. **Per-cache 3D M-RoPE `BatchKVCache` planner:**
   - Assigns independent 3D `(temporal, height, width)` position IDs per batch slot across heterogeneous text and vision-grid segments.
   - Text segments advance all three axes linearly by token count `L`; vision grids `(gridT, gridH, gridW)` assign `(base + t, base + h, base + w)` across `gridT * gridH * gridW` tokens and advance `nextBasePosition` by `max(gridT, gridH, gridW)`.
   - Maintains independent `positionDelta = nextBasePosition - logicalTokens` per slot across split-prefill chunks and decode steps, emits left-padding-aware causal masks, and prevents cross-slot position corruption.
2. **Reasoning-effort capability discovery:**
   - Discovers supported effort levels and reasoning mode (`template_flag`, `think_tags`, `activation_steering`, or `none`) strictly from verified checkpoint metadata and chat templates without fabricating unsupported capabilities.
   - Preserves the explicit skip of noncommercial checkpoints (including `GigaChat 4`) fail-closed.
3. **Qwen3.8-27B OpenCode-adapted repository coding profile:**
   - Validates Apache-2.0 checkpoint compatibility, OpenCode tool schema formatting, context bounds (`32,768` to `262,144`), and bounded deterministic/coding sampling defaults.

## Row 3390: Qwen3.6-35B-A3B 131K-249K ultra-long-context decode planner (Kapitsa 0.2.27)

- Models hybrid MoE attention plus constant-size recurrent GDN state (default 40 layers: 10 full-attention KV layers and 30 GDN recurrent layers) across the `131,072` to `249,000` token decode regime (up to `262,144` max context).
- Computes exact page-aligned KV-cache bytes, optimal bounded prefill chunk and split-KV decode tile sizes, and memory-bandwidth roofline decode throughput and per-token latency estimates.
- Enforces fail-closed context-ceiling clamping before OOM when requested context exceeds safe UMA headroom (rejecting in strict mode or clamping cleanly to the maximum page-aligned safe context in clamp mode).

## Row 3380: Apex-35B-V1.0 and Edge0-145B 1M-context MoE qualification contracts

- Registers commercial-friendly SPDX-gated qualification contracts for `Apex-35B-V1.0` (`40` layers, `35.95B` total / `3.0B` active MoE + ViT, `1,048,576` max context) and `Edge0-145B` (`48` layers, `145B` MoE + Per-Layer Embeddings `PLE`, `1,048,576` max context) while explicitly rejecting noncommercial checkpoints (`GigaChat 4`).
- Prices resident weights, ViT or PLE tables, context KV cache, and scratchpad against available UMA after OS headroom reserve and fails closed on insufficient unified memory.

## Row 3386: RicursiveForCausalLM (Ripple-65B), macaq_mxfp4, Groot/KQuant/Ling-3.2-air RCO, and Holo4 [0,1000] WebClick grounding

1. **`RicursiveForCausalLM` (`Ripple-65B Preview`):**
   - Validates `model_type === "ricursive"`, `"RicursiveForCausalLM"`, SPDX `"Apache-2.0"`, `80` effective layers, `hidden_size === 5120`, `max_position_embeddings === 2_097_152` (2M context), recursive loop schedule depth consistency, and shared-block parameter binding.
2. **Calibrated `macaq_mxfp4` loader contract:**
   - Enforces `quant_method === "macaq_mxfp4"`, W4A16 (`bits === 4`, `activationBits === 16`), `group_size === 32`, `trust_remote_code === false`, E8M0/UE8M0 block scales, and exact packed-weight and scale tensor byte dimensions.
3. **Mixed-bit and sub-3-bit RCO admission (`Groot-19B-A3B`, `KQuant`/`OptiQ`, `Ling-3.2-air` RCO 2.75bpw):**
   - Validates `Groot-19B-A3B` (`qwen3_5_moe` + native MTP), `KQuant`/`OptiQ` affine packs, and `Ling-3.2-air` RCO `2.75 bpw` (`bailing_hybrid` / `BailingMoeV3ForCausalLM`, 2-bit routed + 8-bit dense trunk, and strictly positive finite `expert_swiglu_limit_list` per layer).
   - Separates RAM fit from terminal/coding fidelity: any pack below `3.0 bpw` requires fidelity disclosure and blocks autonomous shell execution fail-closed.
4. **`Holo4 [0, 1000]` WebClick CUA grounding codec:**
   - Parses inclusive `[0, 1000]` normalized points and ordered bounding boxes `[x1, y1, x2, y2]`, rejecting NaN, non-finite, malformed, out-of-range, or inverted coordinates fail-closed.
   - Projects normalized coordinates to content-local logical pixels, window logical pixels with chrome insets, document coordinates with scroll offsets, and Retina DPR physical framebuffer pixels.
   - Provides inverse screen-to-`[0, 1000]` unprojection and deterministic sub-pixel round-trip verification (`<= 0.5` physical pixel quantization error).
