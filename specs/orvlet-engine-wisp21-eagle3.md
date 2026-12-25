# Native Swift MLX Wisp-2.1 (`wisp_qwen2_eagle3_v2`) EAGLE-3 v2 Pre-Norm 3-Tap Drafter, S-1 Hybrid PLD, Pure-FA LCP Prefix Cache, and `/v1/fim/completions`

Wisp-2.1 (`philipjohnbasile/Wisp-2.1-1.5B-Pro-MLX` and `philipjohnbasile/Wisp-2.1-0.5B-Fast-MLX`, Apache-2.0) is a Pure Full-Attention Qwen2.5-Coder checkpoint (`model_type == "qwen2"`, 28 layers on 1.5B-Pro and 24 layers on 0.5B-Fast, uniform 8-bit `group_size = 64` quantization with `float32` runtime scales) paired with a 1-layer EAGLE-3 v2 Pre-Norm 3-Tap speculative drafter (`mtp_eagle3.safetensors`), bijective `d2t.npy` / `t2d.npy` 65,536-entry vocabulary maps, and inline SHA-256 verification digests in `mtp_config.json` (`schema_version == "wisp_qwen2_eagle3_v2"`).

This specification defines native Swift / MLX support purely inside `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/`, without modifying pinned `mlx-swift-lm` packages or `embedding-runtime-identity.json`, while preserving existing Wisp-2.0 (`wisp_mtp_config_v2`), ordinary `MLXLLM.Qwen2Model` loads, and `/v1/completions` compatibility.

## 1. Bundle Detection and Fail-Closed Admission (`NativeWisp21Eagle3Contract`)

A checkpoint directory is admitted as a Wisp-2.1 EAGLE-3 v2 bundle when `mtp_config.json` declares `schema_version == "wisp_qwen2_eagle3_v2"`. `NativeWisp21Eagle3Contract` validates every artifact fail-closed before any target or draft weight tensor is loaded:

- **Config bounds and exact integer parsing**: `mtp_config.json` must be a readable JSON object at most 1 MiB. `schema_version` must equal `"wisp_qwen2_eagle3_v2"`. Integer fields in both Wisp-2.0 (`NativeWisp2MTPContract`) and Wisp-2.1 (`NativeWisp21Eagle3Contract`) contracts preserve integer-valued `NSNumber` / `Int64` values without lossy `Double` conversion, use failable `Int(exactly:)` for floating-point inputs (rejecting fractions and out-of-range values such as `Double(Int.max)` / `2^63` without trapping), and reject booleans.
- **Target alignment**: `config.json` must declare `model_type == "qwen2"`, matching `hidden_size`, `num_hidden_layers`, `intermediate_size`, `num_attention_heads`, `num_key_value_heads`, and `vocab_size`. `hidden_size % num_attention_heads == 0` and `num_attention_heads % num_key_value_heads == 0`.
- **Drafter geometry**:
  - `mtp_num_kv_heads` must satisfy `1 <= mtp_num_kv_heads <= num_attention_heads` and `num_attention_heads % mtp_num_kv_heads == 0`.
  - `enable_3tap_fusion` must be `true`, `fusion_mode` must be `"eagle3_prenorm"`, and `recurrent_norm_mode` must be `"prenorm"` (or `"eagle31_postnorm"` when explicitly configured).
  - `tap_layers` must contain 3 strictly ascending valid layer indices `0 <= l0 < l1 < l2 < num_hidden_layers` (canonical `[2, 13, 27]` for 28-layer 1.5B-Pro and `[2, 11, 23]` for 24-layer 0.5B-Fast).
  - `recommended_draft_depth`, when present, must lie in `1...3`; when omitted (matching exported Wisp-2.1 bundles), reads `extra_meta.spec_policy.draft_depth` when present and valid in `1...3`, otherwise defaults to `3`. Similarly, `hvd_gating` and `pld_max_draft` are read from `extra_meta.spec_policy` first, falling back to top-level `extra_meta` (`false` / `3` defaults).
  - Quantization metadata (`quantized_mtp_8bit`, `bits == 8`, `group_size == 64`, `runtime_scale_dtype` in `{"float32", "float16", "bfloat16"}`) must be internally consistent.
- **Artifact paths and SHA-256 digests**:
  - `sidecar_file` (default `"mtp_eagle3.safetensors"`), `d2t_file` (default `"d2t.npy"`), `t2d_file` (default `"t2d.npy"`), and trunk file `"model.safetensors"` must be safe single-component names with no path separators or traversal.
  - When `mtp_safetensors_sha256`, `d2t_sha256`, `t2d_sha256`, or `trunk_safetensors_sha256` are declared, every digest must be a valid 64-character lowercase hex string and match the streaming SHA-256 of the corresponding on-disk file (with an explicit verification policy parameter only for synthetic test paths that opt out of re-hashing multi-GB trunks when already verified).
- **Strict `mtp_eagle3.safetensors` header allowlist**:
  - Unlike Wisp-2.0 (`mtp.*` prefixed), Wisp-2.1 sidecars store unprefixed keys:
    - Norms (`F32`, `[H]`): `norm_early.weight`, `norm_mid.weight`, `norm_late.weight`, `pre_fc_norm_embedding.weight`, `pre_fc_norm_hidden.weight`, `layers.0.input_layernorm.weight`, `layers.0.post_attention_layernorm.weight`, `norm.weight`.
    - Unquantized 3-tap fusion (`F32`, `[H, 3*H]`): `fc_fuse.weight`.
    - Linear projections (quantized `{weight, scales, biases}` when `quantized_mtp_8bit == true`, or dense `{weight}` when unquantized): `fc`, `layers.0.self_attn.{q_proj, k_proj, v_proj, o_proj}`, `layers.0.mlp.{gate_proj, up_proj, down_proj}`, plus dense `F32` attention biases `layers.0.self_attn.{q_proj, k_proj, v_proj}.bias`.
  - Any unexpected tensor name, missing required tensor, or invalid byte offset fails closed before loading weights.
- **Strict `d2t.npy` + `t2d.npy` bijection and pinned Qwen2.5 stops**:
  - Both files are parsed via the strict pure-Swift `<i4` C-contiguous NumPy `.npy` reader (`d2t` shape `(draft_vocab_size,)`, `t2d` shape `(vocab_size,)`).
  - Every `t = d2t[i]` satisfies `0 <= t < vocab_size`, all `d2t` entries are unique, `t2d[t] == i` for every `i`, every unmapped entry of `t2d` equals `-1`, and `count(t2d >= 0) == draft_vocab_size`.
  - For Qwen2.5 vocabularies (`vocab_size == 151_936`), all 8 pinned Qwen2.5 FIM/EOS stop tokens `[151643, 151645, 151659, 151660, 151661, 151662, 151663, 151664]` must be present in `d2t`.

## 2. Native Pure-FA Qwen2 Target (`NativeWisp21Qwen2TargetModel`)

Ordinary `qwen2` checkpoints continue to load through `MLXLLM.Qwen2Model` unchanged so existing continuous batching, phase admission, and DFlash checks remain untouched. When `EngineVisionLoader.load` detects a validated Wisp-2.1 bundle (`wisp_qwen2_eagle3_v2`), `NativeWisp21TargetLoader.loadIfApplicable` loads `NativeWisp21Qwen2TargetModel`:

- **Architecture**: Pure Full-Attention Qwen2 (`embed_tokens`, `num_hidden_layers` transformer blocks with GQA `q/k/v` biases, full NeoX RoPE `traditional = false`, `rope_theta = 1_000_000.0`, SwiGLU MLP, final `RMSNorm`, tied `embed_tokens` or untied `lm_head`).
- **Pre-final-norm 3-tap capture**: When `state?[mtpEmitFlagKey] == true`, captures the post-block residual hidden state immediately after each layer in `tap_layers` (before final `model.norm`), concatenates `[tap_0, tap_1, tap_2]` along `axis = -1` into `[B, L, 3 * H]`, and publishes it in `LMOutput.state[mtpLastHiddenStatesKey]` alongside empty `mtpSharedKVStatesKey` / `mtpSharedKVSourceIndicesKey` markers so `MTPSpeculativeTokenIterator` and `NativePromptBoundary` retain full-prompt tap rows.
- **`T > 32` Separate-QKV Parity Guard**: For prompt prefill chunks with `L > 32`, attention executes separate `q_proj`, `k_proj`, and `v_proj` projections (matching stock `mlx_lm` Qwen2 bit-for-bit on narrow `kv_dim = 256` geometries). Short verify/decode chunks (`L <= 32`) may use fused/row-exact projections without disturbing prefill parity.
- **FP32 Runtime Scale & Norm Promotion**: When `runtime_scale_dtype == "float32"`, floating-point parameters (`scales`, `biases`, norm weights, attention biases, dense weights) are cast to `.float32` at load time while packed `uint32` quantized weight payloads stay untouched.
- **Speculative Contracts**: Conforms to `Module`, `LLMModel`, `KVCacheDimensionProvider`, `OrvletMTPQwenTargetSource`, `SpeculativeCacheRewindModel` (`maximumNativeTargetCacheRewind = 3`), and `OrvletMTPPromptHiddenOnAnySchedule`.

## 3. Native EAGLE-3 v2 Pre-Norm 3-Tap Drafter (`NativeWisp21Eagle3DraftModel`)

`NativeWisp21Eagle3DraftModel` implements `StatefulMTPDrafterModel` and registers under `"wisp21_qwen2_eagle3"` on `MTPDrafterTypeRegistry.shared`. `NativeMTPModel.load` detects Wisp-2.1 bundles directly, validates `mtp_eagle3.safetensors`, selectively quantizes only linear modules whose `.scales` tensor exists in the sidecar (keeping `fc_fuse` dense `F32`), promotes floating parameters per `runtime_scale_dtype`, and verifies `verify: [.all]`.

- **FP32 RMSNorm**: All drafter RMSNorm operations (`norm_early`, `norm_mid`, `norm_late`, `pre_fc_norm_embedding`, `pre_fc_norm_hidden`, `input_layernorm`, `post_attention_layernorm`, `norm`) compute in `.float32` and cast back to input dtype, matching `_fp32_rms_norm` to prevent massive-activation overflow or crushing.
- **3-Tap Pre-Norm Fusion**: Splits target `[B, L, 3 * H]` tap features into `(t0, t1, t2)`, applies FP32 RMSNorm with `(norm_early, norm_mid, norm_late)`, concatenates along `axis = -1`, and projects through dense `fc_fuse` to `[B, L, H]`.
- **Pre-Norm Recurrence vs. Normed Logit Branch**:
  - Draft block computes `x = fc(concat(fp32RMSNorm(tok_embed, pre_fc_norm_embedding), fp32RMSNorm(h_in, pre_fc_norm_hidden)))`, applies 1-layer Qwen2 GQA with `q/k/v` biases and full NeoX RoPE (`traditional = false`, `base = rope_theta`, `positionOffset = startRopePos`), residual + SwiGLU MLP producing `out_raw`, and `out_normed = fp32RMSNorm(out_raw, norm)`.
  - On `prepareDrafterState` and `commitDrafterState`, `h_in` comes from `fuse3Tap(targetTaps)` at `startRopePos = state.nextPosition + 1` (initial `1`).
  - When `recurrent_norm_mode == "prenorm"`, autoregressive draft steps `k = 2, 3` feed un-normed `out_raw` back as `h_in`, while logits ALWAYS project `out_normed` through the cached quantize-then-slice `d2t` head (`QuantizedEmbedding` / `QuantizedLinear` / dense `[d2t]`) and map `argMax` lazily via `d2tArray.take(localIndex, axis: -1)`.
- **PM-8 Trim-and-Replay Synchronization**:
  - Every `commitDrafterState` trims `state.proposalAppended` tentative entries from `state.cache` (if `> 0`), replays `[accepted..., finalToken]` paired with `fuse3Tap(targetTaps[0..<(accepted + 1)])` at `startRopePos = state.nextPosition + 1`, and refreshes `state.seedHidden` (`out_raw`) and `state.seedToken` (from `out_normed`).
  - Works identically after both EAGLE-3 draft rounds (`proposalAppended > 0`) and S-1 Suffix PLD rounds (`proposalAppended == 0`), keeping `mtp_kv` synchronized across PLD <-> EAGLE-3 transitions.
- **Auto-Depth & Depth Stability**:
  - `NativeWisp2MTPContract.recommendedAutoDepth` recognizes `wisp_qwen2_eagle3_v2` and returns `contract.recommendedDraftDepth` (`3`) when `ORVLET_WISP2_MTP != "0"`.
  - `NativeMTPModel.isWisp2` covers both Wisp-2.0 and Wisp-2.1 so `NativeMTPGeneration` keeps depth `3` without throttling on the uncalibrated 27B heuristic.

## 4. S-1 Incremental Hash-Dict Suffix PLD (`NativeWisp21SuffixPLDDrafter`)

`NativeWisp21SuffixPLDDrafter` conforms to `NativeSpeculativeCandidateSource` and maintains an O(1) incremental n-gram hash table (`n` from `minNgram = 3` to `maxNgram = 8`) over the active token stream (`promptTokens + generatedTokens`), matching `SuffixPLDDrafter`:

- Looks up the longest suffix match `m` from `maxNgram` down to `minNgram` (ignoring self-overlapping positions `pos + m >= history.count`).
- Copies up to `draftLen` following tokens (`maxDraft`, or extended to `min(limit, maxDraft + 1)` when `m >= 6` and `limit > maxDraft`).
- Optional **HVD gating** (`hvdGating`): rejects degenerate constant-token loop proposals (all identical tokens or matched on a single repeated token) so pathological repetition loops fall back to EAGLE-3.
- Wired into `NativeMTPGeneration`'s `sourceMux` for Wisp-2.1 loads (unless `ORVLET_MTP_PROMPT_COPY=0`). Every proposed token is verified by the target model, and `commitDrafterState` always runs PM-8 trim-and-replay afterward.

## 5. Pure-FA Arbitrary-Offset Token-LCP Prefix Cache (`NativeWisp21PrefixCache`)

Because Wisp-2.1 is Pure Full-Attention (zero Gated DeltaNet layers), KV rollback to any arbitrary token offset `lcp` is exact and O(1). `NativeWisp21PrefixCache` is a single-owner cache isolated from chat `NativePromptReuse` and hybrid `NativeHybridFIMPrefixCache`:

- **State**: Holds one live Pure-FA `[KVCache]` trunk cache, `cachedTokens: [Int]`, lease-bounded `[1, L, 3 * H]` captured 3-tap tensor (`retainedTaps`), optional model/schedule key, and memory lease.
- **`minReuseLCP` Parity Guard**: Computes exact token-identity LCP `lcp = longestCommonPrefix(cachedTokens, promptTokens)` clamped to `min(faOffset, promptTokens.count - 1)`. When `promptTokens.count >= 32`, requires `lcp >= 16` (`minReuseLCP`); for prompts `< 32` tokens, requires `lcp >= 1`. Shorter matches return a cold miss rather than reusing a tiny prefix that could drag KV bucket sizing or introduce borderline tie shifts.
- **O(1) Rewind**: Trims every full-attention `KVCache` layer by `layer.offset - lcp` and slices `retainedTaps[0..., 0..<lcp, 0...]`, leaving the remaining delta suffix `promptTokens[lcp...]` for delta prefill and concatenation into `[1, promptTokens.count, 3 * H]`.
- **Lifecycle**: Rewinds back to prompt end on completion or cancellation; cleared on unload, `setPromptReuse(false)`, `clearPromptCache`, `wipePromptCache` (zeroizing removed buffers), and memory pressure (`.warning` and `.critical`).

The native chain may retain the private EAGLE KV with the target KV and taps. For a common prefix of L tokens it may reuse at most L−1 shifted draft rows. The final verified bonus and any speculative descendants are recomputed from the live input. The same admission, model identity, workspace scope, capacity lease, cancellation and memory-pressure controls govern both caches. A missing or incompatible private cache takes a cold draft prefill. A newer admission prevents a stale completion from publishing either cache.

The Local Host supplies its approved workspace index to the structured FIM endpoint. The engine uses the active tokenizer to encode the anonymous repository name, workspace-relative paths and admitted sibling bodies as separate structural header segments before the FIM markers. The header and cursor text share a hard token cap. Oversized siblings are dropped before discarding the repository header, and the target prefix keeps the text nearest the cursor. Exact assembled IDs determine reusable positions.

## 6. Safe Qwen2.5 FIM Assembly and `POST /v1/fim/completions` (`FIMCompletionsAPI`)

To preserve `/v1/completions` backwards compatibility (`specs/orvlet-engine-runtime-parity.md` refuses non-empty `suffix` on `/v1/completions`), structured Fill-in-the-Middle requests are served on **`POST /v1/fim/completions`** (registered in `LocalModelServer` and `EngineKeyTable` under `.inference` scope):

- **Request fields**: `model` (optional when a model is loaded), `prefix` (required string; alias `prompt` accepted when `prefix` is absent), `suffix` (optional string, default `""`), `fim_format` (`"spm"` default or `"psm"`), `stop_mode` (`"token"` default, `"line"`, or `"block"`), `trim_suffix_overlap` (optional boolean, default `false`), `max_tokens`, `temperature`, `top_p`, `top_k`, `min_p`, `seed`, `stop`, `stream`, `stream_options`, `priority`, `single_flight` (optional boolean, default `true`). Unknown fields fail closed with HTTP `400`.
- **Safe Token-ID Assembly (`NativeWisp21FIMHelpers`)**:
  - Neutralizes untrusted `prefix` and `suffix` via `NativeFIMRetriever.neutralizeUserText` before encoding with `addSpecialTokens: false`.
  - Rejects any encoded user token ID `>= dialect.firstSpecialID` (`151_643` for Qwen2.5, `248_044` for Wisp-2.0) to prevent control-token forgery.
  - Enforces prompt budget (`maxPromptTokens`, default `1792`, reserving 4 structural tokens): caps suffix at `min(suffix.count, max(64, Int(Double(budget) * 0.35)))` from the start and keeps the trailing `max(64, budget - suffixCap)` prefix tokens.
  - Exact warm-cache SPM layout: `[151659, 151661, *s_ids, 151660, *p_ids]`.
  - Exact PSM layout: `[151659, *p_ids, 151661, *s_ids, 151660]`.
  - Stops on all 8 Qwen2.5 FIM/EOS stop IDs `[151643, 151645, 151659, 151660, 151661, 151662, 151663, 151664]`.
- **Usage**: The reply's `usage` (and the final stream chunk's, with `stream_options.include_usage`) carries `prompt_tokens_details.cached_tokens`, the number of prompt tokens served from the prefix cache for this request (`0` on a cold prefill), next to `speculative_decoding` when a drafter ran.
- **Streaming**: Emit irrevocable non-empty text as generation progresses. Keep an undecided tail for split stop sequences, Unicode boundaries and optional suffix overlap. Once a stop is seen, withhold its tail until the final receipt is validated. The concatenated successful stream must match the non-streaming result.
- **Serving Stop Post-Processing**:
  - `stop_mode == "line"`: truncates at first `\n` (or `\r\n`).
  - `stop_mode == "block"`: truncates at first `\n\n`.
  - `trim_suffix_overlap == true`: trims the longest exact boundary match (8 to 128 characters) where a suffix of the generated completion matches a prefix of `suffix`.
- **Single-Flight Cancellation**: When `single_flight` is enabled on `/v1/fim/completions`, an arriving keystroke request cancels any superseded in-flight FIM completion task cleanly while preserving prefix cache state.

## 7. Nested `<model_dir>/dflash2/` Companion Auto-Discovery and Safety Invariants

MLX bundles may ship an optional nested `<model_dir>/dflash2/` DFlash 2 draft package. `EngineModelHost` resolves the effective drafter once per load or reuse turn with these fail-closed invariants:

- **Full `NativeLoadProfile` compatibility gating**: Automatic nested discovery activates only for non-GGUF targets when `ORVLET_DISABLE_NESTED_DFLASH != "1"` and the load profile has no conflicting options (`draftModel == nil`, `mtpAssistant == nil`, `mtpAdapter == nil`, `mtpDepth == nil`, `selfSpeculation == nil`, `adapter == nil`, `adapters` nil or empty, `kvCacheMode == nil`, `kvPrecision == .float16`, `explicitAsymmetricKVPrecision == nil`, `pagedKVCache != true`, `kvHotCacheMB == nil`, `isq == nil`, `gpuLayers == nil`, `fusedDecode == nil`, `expertShare == nil`, and `(parallel ?? 1) <= 1`). Valid user load options outside that compatible default envelope bypass nested discovery cleanly rather than failing with draft-model incompatibility errors.
- **Activation without mutating saved profiles**: `NativeMLXEngine.replaceDraft` resolves the effective draft identifier as `profile.draftModel ?? next.identity`, activating `NativeDFlashDraftPackage.load` for compatible nested packages while leaving the caller/slot `profile.draftModel` `nil`.
- **VLM target loader trade-off (`preservesDFlashVisionTarget`)**: Dense `qwen3_5` vision checkpoints retain the VLM loader when prompt reuse is off (`!promptReuseEnabled`). Multimodal MoE checkpoints (such as `qwen3_5_moe`) and other VLM families with text-only implementations switch to the `.language` loader (disabling image input and paired-text reuse) while a DFlash 2 drafter is attached because DFlash 2 vision-target verification is qualified only for dense `qwen3_5`. Operators who require VLM image input on a bundle carrying a nested `dflash2/` drafter disable automatic attachment via `ORVLET_DISABLE_NESTED_DFLASH=1`.
- **Bounded, symlink-safe, off-actor discovery**: Nested `<model_dir>/dflash2/` traversal opens every directory component and final child file (`config.json` and optional `wisp_spec_receipt.json`) with `O_NOFOLLOW` / `O_NONBLOCK`, verifies `S_IFREG` and realpath containment inside the validated directory, enforces separate strict byte caps (256 KiB for `config.json`, 64 KiB for `wisp_spec_receipt.json`), and executes off the `EngineModelHost` actor so discovery never blocks host turns.
- **Signature admission and in-place replacement invalidation**: Auto-discovered companions pass through the same `ModelSignatureTrust` admission as explicit draft models before load, before slot publication, and on resident reuse (see `specs/model-artifact-signatures.md`), and bind a concrete artifact fingerprint to `EngineModelSlot` so in-place weight or config replacement invalidates stale resident slots and aborts mid-load slot publication.

## 8. Verification Scope

Pure-CPU unit tests (`NativeWisp21Eagle3Tests`, executed strictly under `Device.withDefaultDevice(.cpu)` with zero Metal/GPU execution) verify:

1. Fail-closed `NativeWisp21Eagle3Contract` validation on miniature 1.5B-style and 0.5B-style synthetic `wisp_qwen2_eagle3_v2` bundles and rejection of corrupt schemas, SHA-256 mismatches, non-bijective `d2t`/`t2d`, missing pinned Qwen2.5 stops, unexpected sidecar tensors, invalid `mtp_num_kv_heads`, bad `tap_layers`, path traversal, and exact integer boundary inputs (`Int.max`, `Int.min`, `2^63` / `Double(Int.max)`, fractions, and booleans) for both Wisp-2.0 and Wisp-2.1 contracts.
2. Read-only pure-CPU header, JSON, `d2t`/`t2d` bijection, and SHA-256 verification against a local real Wisp-2.1 bundle when `ORVLET_LOCAL_MODELS_DIR` is configured and the bundle is present on disk (skipped cleanly when unset or absent; zero GPU calls).
3. Miniature synthetic `NativeWisp21Qwen2TargetModel` + `NativeWisp21Eagle3DraftModel` on `.cpu`: pre-final-norm 3-tap capture, FP32 RMSNorm `fc_fuse`, pre-norm recurrence (`out_raw` vs `out_normed`), quantize-then-slice `d2t` logit parity vs full head, `T > 32` separate-QKV vs `T <= 32` parity, 100% greedy token identity across depths 1, 2, and 3, and PM-8 trim-and-replay synchronization after PLD hits.
4. `NativeWisp21SuffixPLDDrafter` n-gram 3..8 O(1) lookup, HVD gating, and dynamic draft width.
5. `NativeWisp21PrefixCache` arbitrary-offset O(1) LCP rewind, `minReuseLCP = 16` guard for prompts `>= 32`, exact token-identity check, and tap + KV parity vs cold prefill.
6. `NativeWisp21FIMHelpers` and `POST /v1/fim/completions` HTTP parsing, exact SPM/PSM token-ID layouts, sentinel-forgery rejection, `stop_mode` (`token`, `line`, `block`), `trim_suffix_overlap`, and single-flight cancellation.

Live M5 Max GPU throughput benchmarks and real-weight `0/1,100` parity certification are explicitly outside pure-CPU unit tests and must be verified separately in an uncontended GPU window.
