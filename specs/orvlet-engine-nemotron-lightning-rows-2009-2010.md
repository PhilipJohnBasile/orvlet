# Nemotron 3.5 Lightning (`nemotron_h`) Configuration, Memory, Chat/Tool/Thinking & Built-in MTP Drafting (Rows #2009 & #2010)

This specification defines the Orvlet Engine's native support for NVIDIA Nemotron 3.5 Lightning (`model_type: "nemotron_h"`, `NemotronHForCausalLM`) and its built-in multi-token prediction (MTP/NextN) drafting head.

## Scope & Ownership

- **Owner**: `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/`.
- **Single-source runtime authority**: The pinned `mlx-swift-lm` `NemotronHModel` and `NemotronHMTPDraftModel` implement the tensor forward passes and Mamba-2 speculative checkpoints; `OrvletEngine` owns configuration admission, memory fit pricing, chat/tool/reasoning protocol resolution, embedded MTP staging, prompt-boundary orchestration, and usage reporting.
- **No fabricated behavior**: No synthetic authentication, no silent fallback that drops an incomplete MTP head, no silent passthrough hiding broken drafter state handoff, and no unverified claims of real 30B GPU throughput without running on the target GPU.

---

## Row #2009 — Nemotron 3.5 Lightning Configuration, Fit Pricing, Tool Calling, Thinking & Budget

### 1. `layers_block_type` Configuration Mapping

Nemotron 3.5 Lightning checkpoints omit `hybrid_override_pattern` and declare a per-layer `layers_block_type` array (52 entries on 30B-A3B: 23 `"mamba"`, 23 `"moe"`, 6 `"attention"`).

- `NativeQwenArchitectureRegistration.denseNemotronHConfiguration(_:)` maps `layers_block_type` to `hybrid_override_pattern` (`"mamba" -> "M"`, `"attention" -> "*"`, `"mlp" -> "-"`, `"moe" -> "E"`).
- Validation invariants:
  - Unknown entries in `layers_block_type` are rejected with `invalid_model`.
  - When `num_hidden_layers` is present, `layers_block_type.count` (and `hybrid_override_pattern.count`) must equal `num_hidden_layers`; mismatches fail with `invalid_model`.
  - The resulting pattern must be non-empty, contain only `M`, `*`, `-`, `E`, and include at least one `M` block.
  - Dense Nemotron-H checkpoints (no `E` block) receive inert MoE placeholder dimensions; MoE checkpoints (such as 30B-A3B) keep their declared dimensions unchanged.

### 2. Hybrid KV + Mamba-2 Memory Fit Pricing (`ModelFit.swift`)

`KVCacheGeometry(config:)` prices `nemotron_h` caches according to the caches `NemotronHModel.newCache` actually constructs:

- **Layer schedule**: reads `layers_block_type` (length == `num_hidden_layers`) or `hybrid_override_pattern` (String or `[String]` joined, length == `num_hidden_layers`):
  - `"attention"` / `"*"`: full-attention KV cache (`fullAttentionLayers += 1`).
  - `"mamba"` / `"M"`: fixed Mamba-2 recurrent state (`stateLayers += 1` when Mamba dimensions are valid; conservatively falls back to `fullAttentionLayers += 1` if Mamba dimensions are absent).
  - `"moe"` / `"E"` and `"mlp"` / `"-"`: stateless feed-forward layers (0 KV bytes, 0 recurrent state bytes).
- **Mamba-2 recurrent state bytes per layer**:
  - `intermediate = mamba_num_heads * mamba_head_dim`
  - `convDim = intermediate + 2 * n_groups * ssm_state_size`
  - `convBytes = (conv_kernel - 1) * convDim * cacheElementBytes`
  - `ssmElementBytes = 2` if `mamba_ssm_cache_dtype` is `"bfloat16"` or `"float16"`, else `4` (`"float32"`, the MLX `ssmUpdate` default)
  - `stateBytesPerLayer = convBytes + intermediate * ssm_state_size * ssmElementBytes`
- For Nemotron 3.5 Lightning 30B-A3B (`52` layers, `num_key_value_heads = 2`, `head_dim = 128`, `mamba_num_heads = 64`, `mamba_head_dim = 64`, `ssm_state_size = 128`, `conv_kernel = 4`, `n_groups = 8`, `mamba_ssm_cache_dtype = "float32"`):
  - `fullAttentionLayers = 6`, `stateLayers = 23`, `slidingLayers = 0`.
  - `kvBytesPerToken = 6 * 2 * 2 * 2 * 128 = 6,144` bytes/token.
  - `stateBytesPerLayer = 3 * 6,144 * 2 + 4,096 * 128 * 4 = 2,134,016` bytes (`49,082,368` bytes fixed across 23 layers).

### 3. End-of-Turn Marker, XML Tool Calling, Thinking & Budget Controls

- **End-of-turn marker**: `ArchitectureModelPatches.endOfTurnCandidates["nemotron_h"] = ["<|im_end|>"]`. Because candidates are gated on the checkpoint's declared added tokens, Nemotron 3.5 Lightning loads `<|im_end|>` into `extraEOSTokens` and `stopStrings`, while earlier Nemotron-H checkpoints without `<|im_end|>` remain untouched.
- **Tool calling**: `NemotronHModel.toolCallFormat` resolves to `.xmlFunction`, matching `tokenizer_config.json` (`"tool_parser_type": "qwen3_coder"`) and `<tool_call><function=NAME><parameter=KEY>VALUE</parameter></function></tool_call>` parsed by `XMLFunctionParser` and constrained by `ToolCallXMLEnvelope`.
- **Switchable thinking & reasoning budget**:
  - `NativeModelLoadConfiguration.nemotronReasoningProtocol(directory:family:)` returns a switchable `ReasoningConfig` for `nemotron_h` checkpoints whose installed chat template references `enable_thinking`, `<think>`, and `</think>`:
    - `startDelimiter: "<think>"`, `endDelimiter: "</think>"`
    - `promptStrategy: .templateFlag(key: "enable_thinking", defaultOn: true)`
    - `isSpecialToken: true`
    - `implicitEndDelimiters: ["<tool_call>"]`
  - Earlier Nemotron-H checkpoints using `/no_think` (without `enable_thinking`) return `nil` and keep their existing behavior.
  - When a request omits thinking or sets `enable_thinking: false`, `NativeChatInput.thinkingContext` sends `enable_thinking: false`, matching Nemotron 3.5 Lightning's template so thoughts do not leak into `message.content`.
  - When a request enables thinking (or sets `reasoning_effort` / `thinking_budget`), `ReasoningControlProcessor`, `ReasoningTextSplitter`, `DedicatedMarkerCounter`, and `NativeReasoningBudgetLoopProcessorRow1703` enforce budgets, early-close control, and thinking-token accounting cleanly.
  - `EngineParsers.available.reasoning` lists `"nemotron_h"` under `"think-tags"`.
- **Hybrid prompt reuse**: `NativeNemotronHPromptReuse` qualifies `nemotron_h` checkpoints declaring both Mamba-2 and attention layers for recurrent-checkpoint prompt reuse (`NativeRecurrentCheckpoints`).
- **BF16 activation preservation & compiled single-token decode (`NemotronH.swift`)**:
  - `NemotronHRMSNormGated` calls `MLXFast.rmsNorm(unflattened, weight: MLXArray.mlxNone, eps: eps)` instead of an untyped Float32 `MLXArray.ones([groupSize])`, and `relu2` uses `compiledRelu2` with `MLXArray(0, dtype: x.dtype)` instead of `MLXArray(0)` (`Int32`), so BF16/FP16 checkpoints stay in their native activation dtype across all 52 layers rather than promoting the residual stream and MoE intermediates to Float32.
  - Plain single-token unmasked decode (`x.dim(1) == 1`, `ssmMask == nil`, `checkpointAfter == nil`) runs each `NemotronHBlock` through `CompiledTrace<NemotronHBlock>` (`.moe` / `.mlp`, `.mamba` with explicit conv/recurrent state boundaries, and `.attention` pre/post projection around `attentionWithCacheUpdate`), preserving exact arithmetic while eliminating per-op Swift dispatch overhead. Multi-token prefill and speculative `checkpointAfter` passes stay on the general path.

---

## Row #2010 — Built-in Nemotron-H MTP/NextN Speculative Drafting

### 1. Head Admission & Accurate Discovery

- **`NativeMTPHeadAdmission.nemotronPlan`**:
  - Supports both unfused per-expert tensors (`mtp.layers.<i>.mixer.experts.<e>.{up_proj,down_proj}.weight`, e.g., NVIDIA NVFP4 checkpoint with 270 tensors) and MLX stacked `switch_mlp` tensors (`mtp.layers.<i>.mixer.switch_mlp.{fc1,fc2}.weight`, e.g., `EigenLabs` MLX-4bit-mtp checkpoint with 34 safetensors arrays).
  - For stacked `switch_mlp` tensors, validates rank 3 and `shape[0] == geometry.expertCount` (rejecting mismatched expert axes with `invalid_model`), and accounts for quantization companions (`.scales`, `.biases`, etc.) in `residentBytes`.
  - When a checkpoint declares `mtp_layers_block_type` in `config.json` but has no `mtp.*` tensors (e.g., `mlx-community/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-4bit`), `plan(...)` returns `nil`.
- **Accurate discovery (`EngineModelHost.mentionsMTPHead` & `LibraryAccelerationComponent`)**:
  - Reads `config.json` up to 16 MiB (covering ModelOpt configs such as the 1.34 MB NVFP4 config).
  - When `model.safetensors.index.json` exists and is readable and no `mtp.safetensors` sidecar is present, verifies that the weight index actually contains MTP tensors (`mtp.*`, `language_model.mtp.*`, or `layers.<num_hidden_layers>.` for `glm5_next`). Checkpoints whose `config.json` inherits MTP keys without MTP weights report `mtp = false` and `supportsMTP = false`.

### 2. Embedded MTP Staging & Unstacked Expert Normalization

- `NativeMTPModel.inspect(_:)` reads `config.json` up to 16 MiB, checks `mtp_layers_block_type` and `num_nextn_predict_layers` in `text_config` or root, and validates embedded Nemotron-H head completeness with `NativeMTPHeadAdmission.plan` + `requireComplete` before loading weights.
- `NativeMTPModel.normalizeNemotronHEmbeddedWeights(_:configuration:)` stacks unfused `mtp.layers.<i>.mixer.experts.<0..N-1>.{up_proj,down_proj}.{weight,scales,biases}` tensors into `mtp.layers.<i>.mixer.switch_mlp.{fc1,fc2}.{weight,scales,biases}` when `switch_mlp` is not already present, allowing both stacked MLX and unstacked checkpoints to load into `NemotronHMTPDraftModel` cleanly.

### 3. Target Unwrapping & Prompt Hidden-State Handoff

- Transparent target wrappers (`NativePromptBoundary`, `NativeMTPReusedPromptBoundary`, `NativeHalfPrecisionKVModelAdapter`, `MegakernelDecodeModel`, `LabPagedKVModelAdapter`) conform to `OrvletRowBatchTarget`, so `NemotronHMTPDraftModel.targetParts(_:)` always unwraps to `NemotronHModel` without trapping.
- `NativePromptBoundary` accepts `requiresSharedKV: Bool = true` (`NativeMTPGeneration` passes `drafter.requiresSharedTargetKV`). When `emitHidden && !requiresSharedKV`, `NativePromptBoundary` seeds empty `mtpSharedKVStatesKey = [:]` and `mtpSharedKVSourceIndicesKey = [:]` on the emitted prefill state when absent. This prevents `MTPSpeculativeTokenIterator` from executing a 1-token re-prime forward that overwrites `[1, promptLength, hidden]` prompt hidden states and forces passthrough.

### 4. Exact Verification Parity & Usage Counters

- Every accepted draft token is verified by `NemotronHModel` with exact Mamba-2 per-prefix checkpoints (`checkpointAfter`) and exact attention KV rewind (`rewindSpeculativePromptCache`), wrapped in `NativeRowExactAttentionCache` on single-stream runs so multi-row verification matches plain decoding token-for-token across depths 1–3 (`blockSize` 2–4).
- `NativeMTPGeneration` always attaches `iterator.onRoundDepth` and populates `completion.draftUsage` whenever `proposed > 0 || !widths.isEmpty` (independent of whether adaptive depth policy is active).
- Usage reporting:
  - OpenAI `usage.speculative_decoding` reports `method: "draft-model"`, `draft_model_id`, `proposed_tokens`, `accepted_tokens`, `rejected_tokens`, and `draft_widths` (when recorded).
  - `orvlet_timings` reports `draft_n` (`proposed`) and `draft_n_accepted` (`accepted`).
  - Loaded engine status reports `mtpDepth` and `mtpAcceptance` via `NativeMTPModel.telemetry`.

---

## Verification Boundary

- **Executed in CPU/synthetic Swift test suite**:
  - Real on-disk checkpoint metadata/config/header/tokenizer/template verification (read-only CPU reads) for all three Nemotron 3.5 Lightning checkpoints (`mlx-community` 4-bit, `EigenLabs` MLX-4bit-mtp, `nvidia` NVFP4).
  - Unit tests for `layers_block_type` validation, KV + Mamba-2 memory fit pricing, XML tool calling & thinking/budget controls, stacked + unfused MTP head admission, and unstacked-expert normalization.
  - Synthetic tiny `NemotronHModel` + `NemotronHMTPDraftModel` end-to-end speculative verification through `NativePromptBoundary` and `MTPSpeculativeTokenIterator` proving 100% token-for-token equality with plain `TokenIterator` across depths 1–3, non-zero drafted/accepted counts, zero passthrough, exact MambaCache rewind on rejection, and usage/telemetry counters.
- **Deferred (not executed here)**:
  - Real 30B checkpoint GPU inference, throughput benchmarking, and live Electron UI end-to-end tests are owned by the serialized M5 Max GPU verification pass after integration.
