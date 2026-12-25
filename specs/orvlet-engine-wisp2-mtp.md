# Native Swift MLX Wisp-2 MTP Speculation and Multi-Anchor Hybrid Prefix Cache

Wisp-2 0.8B (`philipjohnbasile/Wisp-2-0.8B-MLX-8bit`) is a text-only hybrid `qwen3_5` checkpoint (18 Gated DeltaNet `linear_attention` layers interleaved with 6 `full_attention` layers) shipped with a 1-layer native Multi-Token Prediction (MTP) sidecar (`mtp.safetensors`), a 65,536-entry `int32` draft-to-target vocabulary map (`d2t.npy`), and a sidecar contract (`mtp_config.json`, `schema_version == "wisp_mtp_config_v2"`).

This specification defines native Swift MLX admission, drafting, greedy verification identity, auto-depth enablement, and multi-anchor hybrid FIM prefix caching purely inside `OrvletEngine`, without modifying pinned `mlx-swift-lm` packages or `embedding-runtime-identity.json`.

## 1. Bundle Detection and Fail-Closed Admission

A checkpoint folder is treated as a Wisp-2 MTP bundle when `mtp_config.json` is present alongside `config.json`. `NativeWisp2MTPContract` inspects and validates the bundle fail-closed before any draft weights or vocabulary tables are admitted:

- `mtp_config.json` must be a readable JSON object no larger than 1 MiB.
- `schema_version` must be `"wisp_mtp_config_v2"`. Any malformed file or unrecognized `wisp_mtp_config_*` schema version is refused with a typed `CoreFailure`.
- `sidecar_file` (default `"mtp.safetensors"`) and `d2t_file` (default `"d2t.npy"`) must be safe single-component filenames (non-empty, not absolute, containing no `/`, `\`, or `..`) that exist inside the checkpoint directory.
- `enable_d15_fusion` must be `false` (or omitted). Multi-layer D-15 residual fusion is refused until explicitly supported.
- `full_vocab_size` must be positive and equal `config.json`'s text `vocab_size`.
- `draft_vocab_size` must satisfy `1 <= draft_vocab_size <= full_vocab_size`.
- `recommended_draft_depth` must lie within `NativeMTPModel.depthRange` (`1...3`).
- `num_mtp_layers` must lie within `1...32` and match `config.json`'s `mtp_num_hidden_layers` when declared.
- The target's normal weight selection must exclude the MTP sidecar (`NativeMTPModel.targetWeightSelectionExcludesMTP`), and `NativeMTPModel.validateSidecarHeader` must validate `mtp.safetensors`.
- `d2t.npy` is parsed by a strict pure-Swift NumPy `.npy` reader (v1.0, v2.0, v3.0):
  - Rejects invalid magic (`\x93NUMPY`), unsupported version, header exceeding bounds, or truncated files.
  - Requires `descr` to be little-endian 32-bit signed integer (`<i4` or `=i4`), `fortran_order == False`, and 1-D `shape == (draft_vocab_size,)`.
  - Requires exact file byte length (`headerEnd + draft_vocab_size * 4 == fileSize`) so truncated or trailing-garbage payloads fail closed.
  - Requires every token ID `t` in `d2t.npy` to satisfy `0 <= t < full_vocab_size` and requires all entries in `d2t.npy` to be unique (no duplicate target token IDs).
- When `meta.json` is present beside `mtp_config.json`:
  - If `d2t_sha256` is declared, the SHA-256 digest of `d2t.npy` must match it exactly.
  - If `draft_vocab_size`, `d2t_dtype`, or `enable_d15_fusion` are declared, they must agree with `mtp_config.json` (`d2t_dtype == "int32"`).
  - If `norms_shifted` is declared, it must not contradict the sidecar norm convention (`NativeMTPModel.sidecarNormConvention`).

## 2. Native Swift MLX Wisp-2 Drafter (`NativeWisp2MTPDraftModel`)

`NativeWisp2MTPDraftModel` implements `StatefulMTPDrafterModel` in `Sources/OrvletEngine/` and registers under model type `"wisp2_qwen3_5_mtp"` on `MTPDrafterTypeRegistry.shared`.

- **Parameter layout**: Matches Wisp-2's 31-tensor `mtp.safetensors` namespace:
  `mtp.pre_fc_norm_embedding.weight`, `mtp.pre_fc_norm_hidden.weight`, `mtp.fc`,
  `mtp.layers.<i>.{input_layernorm, post_attention_layernorm, self_attn.{q_proj, k_proj, v_proj, o_proj, q_norm, k_norm}, mlp.{gate_proj, up_proj, down_proj}}`, and `mtp.norm.weight`.
  Pre-shifted MLX norms (`norms_shifted: true` / `.final`) are preserved unchanged; zero-centred norms are shifted by `+1` only when unshifted.
- **Quantize-then-slice `d2t` draft head**:
  - Borrows the target's tied `embed_tokens` (or untied `lm_head`) via `OrvletMTPQwenTargetSource`.
  - Slices quantized `(weight[d2t], scales[d2t], biases[d2t])` (or dense `weight[d2t]` / `bias[d2t]`) once per target head identity and caches the sliced tensors on the drafter.
  - Projects draft hidden states through `MLX.quantizedMM` (or `matmul`) over only `draft_vocab_size` rows (65,536 vs 248,320 on Wisp-2, 3.79x smaller), preserving exact numeric parity against computing the full quantized target head and gathering `d2t`.
  - Maps the draft `argMax` index to a real target token ID lazily on GPU via `d2tArray.take(localIndex, axis: -1)` with zero host synchronization inside the draft loop.
- **RoPE Origin and PM-8 Trim-and-Replay**:
  - `prepareDrafterState` runs shifted tokens `[prompt[1...], firstBonus]` paired with `targetHidden[0..<L]` starting at RoPE `positionOffset = 1`, matching Wisp-2's training alignment (`start_rope_pos == mtp_kv.offset + 1`).
  - `draftBlock` returns `state.seedToken` as candidate 0 and chains up to `blockSize - 2` additional tentative MTP steps (up to depth 3 / `blockSize = 4`), advancing `positionOffset = state.nextPosition + 1`.
  - `commitDrafterState` always trims all `state.proposalAppended` tentative entries from the private MTP KV cache and replays `[accepted..., finalToken]` paired with the target's verified `targetHidden[0..<(accepted + 1)]` at `positionOffset = state.nextPosition + 1`, then computes the next round's `seedHidden` and `seedToken`.
- **100% Greedy Token Identity**:
  - The target `Qwen35TextModel` verifies every proposed block with `MLXRowExactQuantizedMatvec` installed at load and native 3-token Gated DeltaNet rollback (`maximumNativeTargetCacheRewind == 3`).
  - Every emitted token is decided by the target verifier; greedy output at depths 1, 2, and 3 matches plain autoregressive decoding token-for-token.

## 3. Auto-Depth Activation and Raw FIM Routing

- **Automatic recommended depth**: When `NativeMLXEngine.load` loads a local MLX checkpoint with `profile.mtpDepth == nil`, no stale `mtpTuning`, no incompatible load options (`draftModel`, `adapter`, `adapters`, `kvCacheMode`, non-`float16` KV precision, asymmetric KV, `pagedKVCache`, `isq`, `gpuLayers`, `fusedDecode`, `expertShare`, `parallel > 1`, `selfSpeculation`), and `ORVLET_WISP2_MTP != "0"`:
  - If `mtp_config.json` is present and valid, `NativeMLXEngine.load` automatically selects `profile.mtpDepth = contract.recommendedDraftDepth` (`3` for Wisp-2).
  - If `mtp_config.json` is present and corrupt or fails `d2t.npy` / `meta.json` validation, load fails closed rather than silently falling back to a broken or unverified sidecar.
  - Explicit `profile.mtpDepth` overrides the recommendation (within `1...3`); `ORVLET_WISP2_MTP=0` disables auto-enablement without blocking plain loads; per-request `speculationRequest == .off` runs plain decoding on an already-loaded MTP model.
- **Raw completion (`/v1/completions`) admission**:
  - `NativeMTPGeneration.accepts` admits non-tool, non-qualification raw completion requests (`request.rawPrompt != nil`) when sampling constraints allow MTP.
  - `NativeMTPGeneration` tokenizes raw prompts with `context.tokenizer.encode(text: raw, addSpecialTokens: true)`, matching `NativeAPIGeneration`.
  - For Wisp-2 `d2t` heads (`mtp.isWisp2`), `NativeMTPGeneration` keeps the configured/recommended draft depth (`depthPolicy = nil`) rather than throttling with the uncalibrated 27B 7.5 ms/row heuristic.

## 4. Multi-Anchor Hybrid FIM Prefix Cache (`NativeHybridFIMPrefixCache`)

Editor FIM prompts end in a structural middle token. The editor omits token healing. A raw Qwen FIM request ending at that delimiter also preserves it when a caller asks for healing. Other sampling controls still apply.

Consecutive editor keystrokes share most of their repository/file prefix and suffix blocks while changing only the active cursor window. Existing chat prompt reuse (`NativePromptReuse`) deliberately excludes raw completions so editor ghost text never evicts an agent's chat cache, and captures recurrent checkpoints only at 2048-token prefill steps.

`NativeHybridFIMPrefixCache` is a dedicated, single-owner hybrid prefix cache on `NativeMLXEngine` strictly isolated from `NativePromptReuse`:

- **State**: Holds at most one live append-only hybrid cache (`MambaCache` recurrent layers + `KVCacheSimple` / `NativeHalfPrecisionKVCache` full-attention layers), the cached token sequence, lease-bounded prompt hidden rows `[1, L, H]` for MTP priming, and a sorted list of anchors (default `maxAnchors = 16`, `anchorStride = 64`).
- **Anchor structure**: Each anchor records its exact `tokenIDs` prefix as an `ArraySlice<Int>` sharing the prompt buffer, `position`, compacted row-major `MambaCache` recurrent states (`NativeRecurrentCheckpoints.compacted`), `pinned` flag, and monotonic `lastUsed` counter.
- **Structural FIM pin**: Detects the deepest FIM/repo structural boundary token (such as `<|file_sep|>`, `<|fim_suffix|>`, or `<|fim_middle|>`) inside the prompt and pins that anchor against LRU eviction while active 64-token anchors track cursor edits.
- **Prefix lookup and stale-branch protection**:
  - Computes the longest common prefix against `cachedTokens` and verifies the full-attention cache minimum offset.
  - Searches anchors deepest-first requiring `anc.position <= lcp`, `anc.position <= faMinOffset`, exact `anc.tokenIDs == Array(promptTokens.prefix(anc.position))`, and `anc.position < promptTokens.count` (leaving at least one suffix token to evaluate logits and emit MTP verify state).
  - Before writing past `anc.position`, drops all descendant anchors `> anc.position`, trims full-attention KV caches to `anc.position`, and restores all `MambaCache` layers to `anc.recurrentStates` at `offset = anc.position`.
- **Delta prefill (`NativeHybridFIMPrefillBoundary`)**:
  - Walks uncached delta tokens in `anchorStride` (64-token) segments, splitting at the pinned boundary when it falls inside a segment, capturing only the stride boundaries, structural pin and prompt end that fit the anchor budget.
  - Emits and concatenates retained + newly computed hidden rows `[1, prompt.count, H]` for MTP priming, and adapts offsets through `NativeMTPReusedPromptBoundary` so `KVCacheStorage` never double-counts reused positions.
- **Lifecycle and memory ownership**:
  - On completion or cancellation after prompt evaluation, rewinds the hybrid cache back to prompt end via the prompt-end anchor and reserves its base cost and evictable interior snapshots separately with the governor (dropping it cleanly if refused or cleared mid-turn).
  - Cleared on model unload, `setPromptReuse(false)`, `clearPromptCache`, `wipePromptCache` (with in-memory zeroization of removed buffers), and memory pressure (`.warning` trims unpinned interior anchors and releases their exact reservation; `.critical` evicts the cache).
  - Never reads, writes, or evicts any partition in chat `NativePromptReuse`.

## 5. Verification

Unit tests (`NativeWisp2MTPTests`) verify using miniature synthetic Wisp-2 checkpoints (without requiring multi-GB weights):

1. Valid `wisp_mtp_config_v2` + `mtp.safetensors` + `d2t.npy` + `meta.json` admission and `recommendedDraftDepth == 3`.
2. Fail-closed rejection on bad magic, truncated header/payload, trailing bytes, wrong dtype/shape, out-of-bounds or duplicate `d2t` entries, `meta.json` SHA-256 mismatch, path traversal, and unsupported `schema_version` / `enable_d15_fusion`.
3. Quantize-then-slice `d2t` draft head logit identity vs full quantized `QuantizedEmbedding.asLinear` gathered at `d2t`, and verification that drafted IDs are real target vocabulary IDs in `d2t`.
4. 100% greedy token identity for Wisp-2 MTP depths 1, 2, and 3 vs plain autoregressive decoding on raw FIM prompts.
5. Auto-enabling `recommended_draft_depth: 3` on default loads, explicit depth override, and fail-closed refusal on corrupt `d2t.npy`.
6. Consecutive FIM keystroke prefix reuse (append and mid-prefix edit) on hybrid GDN + full-attention caches, exact greedy parity vs cold prefill, stale-branch protection, cancellation/clear/memory-pressure cleanup, and zero eviction of chat `NativePromptReuse`.

Live multi-GB real-weight M5 Max latency measurements are not claimed by unit tests and must be measured separately on a quiet machine.

## 6. Experimental in-memory GDN reuse

The FIM cache supports the optional GDN checkpoint compression and reuse policies specified in
[hybrid SSD prefix caching](orvlet-engine-hybrid-ssd-prefix-cache-row-2143.md#experimental-in-memory-recurrent-reuse).
`ORVLET_ENGINE_DASC=1` compresses supported interior anchors. Set
`ORVLET_ENGINE_HYBRID_REUSE_POLICY=approximate-tail-replay` to use bounded replay at an unaligned
hit. These experiments are independent and off by default. Replay uses fresh recurrent slots and
read-only full-attention KV views. A hit that requires retained target hidden rows continues to use
its checked anchor, because the replay cannot reproduce those rows for MTP priming. The FIM owner
drops descendant anchors before appending a different suffix.

## 7. Sub-1B Hybrid FP32 Quantization Scales & Linear-Recurrence Precision Policy

Empirical Apple Silicon hybrid testing showed that FP16 quantization scales on an 8-bit `group_size=64` sub-1B hybrid (`qwen3_5` Gated DeltaNet + full attention) produce `0.015625`-spaced logit ties that cause speculative greedy verification tie flips (`4/1000` rounds), whereas promoting only `scales`/`biases` and Gated DeltaNet decay/state (`A_log`, `dt_bias`, recurrent state) to `float32` eliminates speculative drift (`0/1000`), improves blind FIM exact match, and runs faster. Below `~1.2B` parameters, mixed 4/8-bit quantization is both less accurate and slower than uniform 8-bit because Metal dispatch and dequantization overhead (~80% of round time) dominate DRAM bandwidth.

`NativeHybridPrecisionPolicy` (`NativeWisp2MTPContract.swift`) encodes these invariants:

- **FP32 quantization scale promotion**: `promoteQuantizedScalesToFP32(in:)` promotes affine `QuantizedLinear` / `QuantizedEmbedding` `scales` (and `biases` when present) to `.float32` on sub-1B 8-bit hybrid loads (`ORVLET_HYBRID_FP32_SCALES != "0"`) and `EngineQuantizationRecipe` supports `"scales_dtype": "float32"` so new sub-1B 8-bit builds emit FP32 scales on disk.
- **FP32 linear-recurrence decay and state**: Gated DeltaNet decay/state parameters (`A_log`, `dt_bias`, and recurrent state updates) stay in `.float32` (`NativeHybridPrecisionPolicy.enforceLinearRecurrenceFP32`).
- **Sub-1B dispatch-bound mixed-4bit guard**: `NativeHybridPrecisionPolicy.evaluateQuantizationRecommendation(parameterCount:proposedBits:isHybrid:)` warns or refuses 4-bit / mixed 4/8-bit recommendations when `parameterCount < 1_200_000_000` and recommends uniform 8-bit with `float32` scales unless the caller explicitly forces low-bit mode.
