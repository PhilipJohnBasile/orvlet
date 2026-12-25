<!-- SPDX-License-Identifier: Apache-2.0 -->

# Native Raon-1 family (rows 3340, 3355, 3389)

The Swift engine owns configuration admission, cache geometry, weight sanitization, per-request
activation steering, multi-stream DFlash2 feature capture, and inference primitives for KRAFTON's
Apache-2.0 Raon-1 family (`raon1_mini`, 28.8B/4.3B active; `raon1_nano`, 3.1B).
`NativeRaon1Model.swift` registers both `raon1_mini` and `raon1_nano` in `LLMTypeRegistry.shared`
with one shared MLX decoder, while `NativeRaon1MiniModel.swift` retains the standalone math and
contract primitives. Full serving qualification additionally requires a real-checkpoint GPU run
against local `KRAFTON/Raon-1-mini` and `KRAFTON/Raon-1-nano` checkpoints.

## Native decoder and state ownership

- **Single owners:**
  - `RaonNativeModel` (`NativeRaon1Model.swift`) owns weights, module structure, MXFP8 expert
    packing, and per-layer cache creation (`MambaCache` for RDA layers, `KVCacheSimple` for MLA
    layers).
  - Task-local `RaonSteeringSelection.$alpha` owns the active request's resolved steering
    coefficient so concurrent or back-to-back requests never mutate shared model state; prompt
    reuse keys include `/raon-steer:<alpha>` so cached prefixes from different efforts never
    collide.
  - Task-local `RaonLayerCapture.$current` owns multi-stream residual capture for DFlash2 targets
    so plain decoding sees zero capture overhead.
- **Raon_mHC (4 streams):** every attention and MLP site routes `n` streams (`n = 4`) through its
  own selector. The selector GEMM runs in the model dtype, followed by FP32 RMS scaling and the
  Raon_mHC chart `E = Q Z Q^T`, `rho = max(0, max(-E / B))`, `Phi = B + E / (1 + rho)`,
  `H = (1 - gamma) I + gamma Phi` (Helmert basis `Q`, `B = (I + 11^T / n) / 2`,
  `gamma = sigmoid(eta)`), `h_pre = sigmoid(t_pre)`, `h_post = post_factor * sigmoid(t_post)`.
  Mixing rounds once to the model dtype. Raon Hyper-Connections are distinct from DeepSeek and Hy4
  mHC and are never conflated with them.
- **RDA (Raon Delta Attention):** 18 layers in both `raon1_mini` (`40` heads × `128`, 1-based
  `rda_layers`) and `raon1_nano` (`16` heads × `128`). Each layer keeps two `MambaCache` slots:
  slot 0 is the raw `q|k|v` depthwise causal convolution window (`kernel - 1 = 3` rows, model
  dtype, width `3 * heads * head_dim`) and slot 1 is the FP32 V-first recurrent state
  `[B, H, V, K]`. Separate write gate `sigmoid(beta + delta)` and erase gate `sigmoid(beta)` are
  applied after per-key-channel log decay
  `gate_lower_bound * sigmoid(exp(A_log) * (f_b(f_a(x)) + dt_bias))` (realized via FP32 value
  scaling `exp(logsigmoid(beta + delta) - logsigmoid(beta))` to match `modeling_raon1_*.py`
  exactly). On GPU, recurrence runs via custom Metal kernel `orvlet_raon_rda_delta_v1`; on CPU,
  exact MLX ops execute the same equations.
- **Compressed NoPE gated MLA:** 7 layers in `raon1_mini` (`[4, 8, 12, 16, 20, 24, 25]`, 1-based)
  and 6 layers in `raon1_nano` (`[4, 8, 12, 16, 20, 24]`). Both set `mla_use_nope=true`,
  `mla_use_output_gate=true`, `qk_nope_head_dim=128`, `qk_rope_head_dim=64`, `v_head_dim=128`, and
  `kv_lora_rank=512` (`q_lora_rank=576` on Mini, `512` on Nano). The 64 extra key channels are
  shared across heads and never rotated; attention scores use scale `1 / sqrt(192)`. Each MLA
  layer's trimmable `KVCacheSimple` stores compressed `keys = kLatent [B, 1, S, 512]` and
  `values = kExtra [B, 1, S, 64]` in BF16 (`1,152` bytes/token/layer):
  - `raon1_mini`: `7 × (512 + 64) × 2 = 8,064` bytes/token (`2.0 GiB` at `262,144` tokens) plus
    `18 × (40 × 128 × 128 × 4 + 3 × 40 × 128 × 3 × 2) = 48,844,800` fixed recurrent bytes.
  - `raon1_nano`: `6 × (512 + 64) × 2 = 6,912` bytes/token plus
    `18 × (16 × 128 × 128 × 4 + 3 × 16 × 128 × 3 × 2) = 19,537,920` fixed recurrent bytes.
  Single-token decode and short verify blocks over cached prefixes run absorbed compressed
  attention (`q_nope @ W_k` concatenated with `q_extra` against `[kLatent, kExtra]`, readout
  `attended @ W_v^T`), avoiding per-step decompression of the KV history; full cold prefill uses
  expanded `kv_b_proj(kLatent)` + SDPA. Both paths are mathematically equivalent. `ModelFit.swift`
  (`KVCacheGeometry`) prices `sharedLatentBytesPerLayer` and `stateBytesPerLayer` using these exact
  formulas and sets `refusesQuantizedKV = true`.
- **MLPs, MXFP8 MoE, and Nano PLE:**
  - `raon1_mini`: layer 0 is dense SiTU-GLU (`intermediate_size = 12,032`), layers `1...24` are
    128-expert top-6 sigmoid-routed MoE with selection-only `e_score_correction_bias`,
    renormalization (`1e-20` epsilon), 1 shared expert (`moe_intermediate_size = 1,088`), and
    SiTU-GLU computed in FP32 as `[4 tanh(g/4) sigmoid(g)] [25 tanh(v/25)]`. Routed expert weights
    stored as MXFP8 (`quantization_config.quant_method == "mxfp8"`, `F8_E4M3` weights + `U8` E8M0
    `weight_scale_inv` per 32 inputs) load directly into MLX `QuantizedSwitchLinear`
    (`groupSize: 32, bits: 8, mode: .mxfp8`) via `sanitize(weights:)` without dequantizing;
    `NativeModelReadiness` admits direct packed MXFP8 `raon1_mini` checkpoints.
  - `raon1_nano`: dense SiLU-gated MLP (`intermediate_size = 6,144`) in all 24 layers, layout-2
    per-layer embedding (`per_layer_embedding_dim = 256`, `per_layer_inputs` +
    `per_layer_input_gate`), and untied/tied head (`tie_word_embeddings = true`).
- **Chat template, EOT, and tool calling:** both checkpoints ship ChatML `<|im_start|>` /
  `<|im_end|>` (`eos_token_id = [259202, 259200]`) with `<think>...</think>` toggled by
  `enable_thinking` and XML `<tool_call><function=NAME><parameter=KEY>VALUE</parameter></function></tool_call>`
  tool calls (`.qwen35` format). `ArchitectureModelPatches` registers `<|im_end|>` and
  `<|endoftext|>`, and `RaonConventionsResolver` binds `.qwen35` tools and
  `.thinkTagsWithEnableThinking` reasoning so OpenAI and Anthropic response adapters parse the same
  tool calls and JSON arguments, including requests paired with DFlash2 speculation.

## Request steering and authoritative resolution of `none` (0 vs 0.1)

The pinned `KRAFTON/Raon-1-mini` checkpoint resolves the upstream
`none` steering-alpha conflict (`0` vs `0.1`) unambiguously in favor of **`0.1`** (with **`max` =
`0.0`** as the unsteered level):

1. `config.json` (lines 33–50) declares:
   `"alpha": { "none": 0, "low": 0.3, "medium": 0.1, "high": 0.05, "xhigh": 0.02, "max": 0 }`,
   `"default": "high"`, `"layers": [12, 14, 16, 18, 20]`.
2. `README.md` (lines 163–166 and 196–201) states: *"All levels except `max` are applied with
   steering vectors that ship with the checkpoint"* and under *Turning thinking off (`none`)*: *"The
   thinking block is then closed in the prompt (`<think></think>`), and the model answers directly.
   Steering stays on at a low strength (alpha 0.1)."*
3. `modeling_raon1_mini.py` (lines 1217–1242) — the executable reference shipped in the pinned
   checkpoint — defines `NO_THINKING_ALPHA = 0.1` with the comment
   `# alpha with thinking off, unless the config's "none" entry is above 0`, and resolves:
   `elif effort == "none": value = float(steering.get("alpha", {}).get("none", 0) or self.NO_THINKING_ALPHA)`
   (matching KRAFTON's Transformers, vLLM, llama.cpp, and MLX `raon_mlx_model.py` runtimes).
4. `model-00007-of-00007.safetensors` stores five non-zero FP32 `[2560]` steering buffers at
   `model.layers.{12,14,16,18,20}.moe.reasoning_effort_steering`.
5. Pure-CPU golden-logit verification against KRAFTON's own `modeling_raon1_mini.py` output
   (`Tests/fixtures/raon1-tiny/mini/reference.json`, `effort_full_logits["none"]`) proves that
   resolving `"none"` to `0.1` reproduces the PyTorch reference within `< 2e-4`, whereas using
   `0.0` diverges by `> 1.0`.

Therefore, the native engine parses `reasoning_effort_steering.alpha` at admission and resolves each
request to an immutable FP32 coefficient:

| `reasoning_effort` | Effective `alpha` (pinned release) | Steering injection |
| --- | --- | --- |
| `none` (or `thinking == false`) | `alpha["none"] > 0 ? alpha["none"] : 0.1` (`0.1` in release) | Active (`0.1`) |
| `low` | `0.3` | Active (`0.3`) |
| `medium` | `0.1` | Active (`0.1`) |
| `high` (configured default) | `0.05` | Active (`0.05`) |
| `xhigh` | `0.02` | Active (`0.02`) |
| `max` | `0.0` | Skipped (unsteered, zero perturbation) |

At each declared zero-based layer (`[12, 14, 16, 18, 20]` in the release), when `alpha != 0`, add
`alpha * direction` in FP32 to the MoE branch output and round once to the branch dtype before
Raon_mHC write-back (`bf16(fp32(moe_out) + alpha * c)`). Thinking template rendering
(`enable_thinking`) and steering remain distinct controls; `LocalInferenceRequest` preserves the
un-collapsed `rawReasoningEffort` (`xhigh`, `max`, etc.) alongside legacy normalized
`reasoningEffort`. Note: the Wave A4 TS/Swift pure-contract mirror (`Raon1MiniNanoRow3389.swift` /
`raon1-mini-and-nano-contracts.ts`) predated checkpoint inspection and retains its existing Row 3389
contract tests unchanged.

## Multi-stream DFlash2 draft features (`NativeDFlashDraft.swift`)

DFlash2 for `raon1_mini` concatenates four Raon_mHC streams per tapped layer, in layer order and
then stream order (`[batch, tokens, streams, hidden]` flattened per layer to
`[batch, tokens, streams * hidden]`, then concatenated across `target_layer_ids`). Released taps are
zero-based layers `[1, 6, 11, 16, 21]`, with `target_streams_per_layer = 4`,
`target_embedding_size = 2,560`, and `target_feature_size = 5 × 4 × 2,560 = 51,200` input channels
to `fc`. `NativeDFlashDraftConfiguration` validates `target_streams_per_layer` against the target's
`raon_mhc_streams` (refusing legacy 1-stream `12,800`-width drafts for a 4-stream target), validates
`dflash_config.swa_window_size` / `dflash_config.use_swa` alongside top-level `sliding_window`
(`2,048` in the release), and **explicitly retains RoPE (`rope_type = "default"`,
`rope_theta = 10_000_000`) on drafter queries and keys** even though the `raon1_mini` target is
NoPE. `NativeDFlashMLXTarget` admits `RaonNativeModel` via task-local `RaonLayerCapture` and rolls
back RDA `MambaCache` snapshots plus MLA `KVCacheSimple` trims on rejected draft tokens.

## Verification boundaries

- **Pure-CPU unit/parity tests (no GPU, no 28.8B weight load):**
  - `NativeRaon1Tests`: tiny PyTorch golden-logit parity (`< 2e-4`) for `raon1_mini` (full sequence,
    cached prefill+decode, absorbed vs expanded MLA equivalence, all steering efforts including
    `'none' = 0.1` vs `0.0` divergence proof and `'max' = 0.0` zero-perturbation), `raon1_nano`
    (PLE layout 2 + tied head), MXFP8 `QuantizedSwitchLinear` sanitization + forward parity, real
    on-disk `config.json` and safetensors header schema verification (header-only, zero weight load),
    end-to-end 4-stream `RaonNativeModel` + `NativeDFlashDraftRuntime` (`rope_theta = 10_000_000`)
    greedy identity with forced rejections and rollback, ModelFit cache pricing, readiness, and
    EOT/tool conventions.
  - `NativeRaon1MiniTests` & `Raon1MiniNanoRow3389Tests` & `NativeDFlashTests`.
- **Unrun GPU qualification (required after merge on exclusive GPU lane):**
  - Real-checkpoint greedy token parity against `Tests/scripts/raon1_real_greedy.py` on
    local `KRAFTON/Raon-1-mini` and `KRAFTON/Raon-1-nano` checkpoints (via
    `ORVLET_LOCAL_MODELS_DIR`), plus live `KRAFTON/Raon-1-mini-dflash2` acceptance and
    OpenAI/Anthropic simultaneous tool calling.

Sources: [KRAFTON target](https://huggingface.co/KRAFTON/Raon-1-mini),
[KRAFTON DFlash2](https://huggingface.co/KRAFTON/Raon-1-mini-dflash2),
[KRAFTON compressed MLA reference](https://huggingface.co/KRAFTON/Raon-1-mini-mlx/blob/main/raon_mlx_model.py).
