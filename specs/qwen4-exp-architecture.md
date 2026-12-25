# Qwen3.8-Flash-Next architecture adapter (qwen4_exp)

Status: text backbone, vision input, and built-in native MTP head + exact-draft
verification implemented in `packages/desktop/native/orvlet-engine` (contract,
model graph, QSA cache with optional quantized storage and row-exact verify,
file-backed PLE table and speculative-rewindable PLE cache, JANGH2 bank reuse,
EXL3 routed experts and the sushi merged n-gram table, YaRN rotary, Qwen3-VL
vision tower, M-RoPE media prefill, `NativeQwen4ExpMTPDraftModel`, registration
and directory preflight). No real GPU generation has been executed in this lane;
see "Verification status".

## Scope

The native MLX runtime loads `model_type: qwen4_exp`
(`Qwen4ExpForConditionalGeneration`, text model type `qwen4_exp_text`): 48-layer hybrid Gated DeltaNet / Qwen sparse
attention (QSA) over four hyper-connection streams, a 512-expert top-10
softmax MoE with a sigmoid-gated shared expert, and a hashed n-gram per-layer
embedding (PLE). Registration follows `qwen-text-architecture-compatibility.md`:
no type rewriting. One model class (`NativeQwen4ExpModel`) is registered in
`LLMTypeRegistry` (text-only build) and in `VLMTypeRegistry` (build with the
vision tower); readiness selects the vision loader only when the folder has a
`vision_config` and processor files (`EngineVisionLoader.readiness`), so
text-only packs stay on the language loader. See "Vision".

- **Native MTP head (rows 2013, 2296, 2616).** Single ownership: the target
  trunk drops `mtp.*`, `model.mtp.*`, `language_model.mtp.*` and
  `model.language_model.mtp.*` by default (`includeMTP: false`) so trunk loads
  never double-load the head and repacks that declare `mtp_num_hidden_layers`
  without `mtp.*` tensors (such as `mlx-community/Qwen3.8-Flash-Next-OptiQ-2bit`)
  load cleanly. When native MTP is enabled, `NativeMTPModel` stages the
  embedded `mtp.*` tensors (or `mtp.safetensors` sidecar) into
  `NativeQwen4ExpMTPDraftModel` and verifies every proposal against the target
  model (see "Native MTP head" below).

Reference semantics: Osaurus `osaurus-ai/vmlx-swift` (MIT) revision
`a428d30f64cf38ac9ee19a65c5c7cace8752b053`, files
`Libraries/MLXVLM/Models/Qwen4Exp.swift`, `Qwen4ExpQSA.swift`,
`Qwen4ExpNGram.swift`, `Qwen4ExpNGramTable.swift`, `Qwen4ExpHCCombine.swift`,
`Libraries/MLXVLM/Qwen4ExpJANGHPreparation.swift` and the Gated DeltaNet / MoE
blocks of `Libraries/MLXVLM/Models/Qwen35.swift`. The formulas were also
cross-read against `Blaizzy/mlx-vlm@4f4634bb` `mlx_vlm/models/qwen4_exp`
(no code copied) and the official configuration and chat template of
`Qwen/Qwen3.8-Flash-Next@de4b8e4d43b917e7706784d8bb445c9af86a3540`.

## Architecture contract

`NativeQwen4ExpContract` decodes `config.json` with typed, strict field access
(absent values take the reference default, explicit nulls and wrong types are
refused) and throws `CoreFailure(code: "invalid_model")` before any layer is
constructed for:

- a root `model_type` other than `qwen4_exp`, a text `model_type` other than
  `qwen4_exp_text`, or an `architectures` list without
  `Qwen4ExpForConditionalGeneration`;
- engine-specific packs: a root `expert_quant` whose format is not `exl3` or
  whose EXL3 declaration fails `NativeEXL3ExpertQuant`
  ([exl3-sushi-packs](exl3-sushi-packs.md)); a root `ngram_table` that is not a
  plain file name in the folder, is not the raw bf16 arm (`bits` 16,
  `group_size` 0), or is declared for other than exactly one PLE layer;
  `text_config.ple_storage` manifests, legacy `weight_format` (JANGTQ v1 /
  TurboQuant), `quantization_config.quant_method` layouts and nested
  `text_config` quantization ownership;
- `tie_word_embeddings`, `attention_bias`, a non-SiLU `hidden_act`, an
  `output_gate_type` other than `sigmoid`/`silu`, `indexer_kv_heads != 1`, an
  `indexer_budget` that is not a multiple of `indexer_compress_ratio`,
  `hc_count < 2`, routes above the expert count and inconsistent head groups;
- rotary variants other than `default` and `yarn` (`rope_parameters.rope_type`
  llama3, longrope and the rest, any `rope_scaling`), a `yarn` block with an
  unreviewed key, a missing or below-1 `factor`, or non-positive betas or
  attention factor, text-level `rope_theta` /
  `partial_rotary_factor` that contradict `rope_parameters`, rotary dimensions
  that are odd or exceed the attention or indexer head, and an `mrope_section`
  that does not cover the rotary half;
- `mamba_ssm_dtype` other than `float32`, an unknown compute `dtype`, and an
  unknown `jang_config.norm_convention`;
- `layer_types` that do not name every layer with `linear_attention`,
  `full_attention` or `qwen_sparse_attention` (without `layer_types`,
  `full_attention_interval` selects full layers at completed intervals);
- a missing `ple_layer_ids` (the references disagree on its default: mlx-vlm
  `[]`, vmlx `[2]`), ids that are not strictly increasing one-indexed layers or
  that name a non-linear layer, `ple_embed_dim` not divisible by the n-gram
  heads, and PLE without an `eos_token_id` (text, then root).

Norm convention: Qwen4Exp RMSNorm weights are centered at zero and applied as
`1 + weight` (hyper-connection `hc_norm`, attention `q_norm`/`k_norm`, indexer
`q_layernorm`/`k_layernorm`, PLE `norm_key`/`norm_query`/`norm_conv`).
`jang_config.norm_convention: runtime_plus1_applied` declares the shift already
applied (`normShift == 0`). OptiQ / `mlx-lm` `.model` namespace packs (such as
`mlx-community/Qwen3.8-Flash-Next-OptiQ-2bit`, identified by `optiq_vision`
and/or the `.model` quantization namespace) likewise fold the `+1` shift into
the checkpoint RMSNorm weights at conversion time, so `NativeQwen4ExpContract`
sets `normShift == 0` for them rather than double-shifting by `+1`. Checkpoint
values are never rescaled in `sanitize`; the norm modules apply the declared
convention. The Gated DeltaNet output norm is an ordinary RMSNorm.

## Graph

- Embedding (cast to the declared compute dtype), tiled to
  `hc_count * hidden_size`.
- Each layer: optional PLE added to the residual streams; attention
  hyper-connection mix (grouped zero-centered RMSNorm, rank-`hc_lowrank`
  mixing, per-stream `2 * sigmoid(inject / hc_count)` injection); Gated
  DeltaNet or QSA; combine; MLP hyper-connection mix; MoE; combine.
- Final `hyper_connection_mixer` (no injection), then `lm_head`; logits are
  cast to the declared compute dtype. There is no separate final norm.
- Gated DeltaNet: Qwen3.5 projections (`in_proj_qkv`, `in_proj_z`,
  `in_proj_b`, `in_proj_a`), depthwise causal convolution, unit-normalized and
  scaled q/k, the pinned public `gatedDeltaUpdate` Metal kernel with F32
  recurrent state, and an RMSNorm output gate in F32 with the declared
  activation (`sigmoid` for the released model).
- QSA: q/k/v with per-head output gate in `q_proj`, rotary on the first
  `head_dim * partial_rotary_factor` dims (`MLXFast.RoPE`, non-interleaved).
  YaRN (`NativeQwen4ExpContract.Rotary`, transformers 5.15
  `_compute_yarn_parameters`): correction dims
  `d·ln(orig / (β·2π)) / (2·ln θ)` for `beta_fast` (default 32) and
  `beta_slow` (default 1), floored/ceiled unless `truncate: false`, clamped to
  `[0, d-1]`; inverse frequency `inv/factor · ramp + inv · (1 - ramp)`; the
  attention factor is the declared `attention_factor`, else
  `mscale(factor, mscale) / mscale(factor, mscale_all_dim)` when both are
  non-zero, else `0.1·ln(factor) + 1` (1.1386 for the Sushi pack's factor 4 over
  `original_max_position_embeddings` 262144). The kernel receives the periods
  `1 / inv` (`freqs`), and the rotated query/key dims are multiplied by the
  attention factor (equal to scaling cos and sin). The indexer rotates its
  queries and pooled keys with the same spectrum and factor, as sushi does
  (`src/qwen4_qsa.zig`); M-RoPE tables use the same inverse frequencies with
  cos/sin scaled.
  The indexer projects `indexer_n_heads + 1` heads, mean-pools complete
  `indexer_compress_ratio` key blocks in F32, normalizes them and rotates each
  at its block start; scores are `sum_heads ReLU(q·k̄) / sqrt(d)` in F32; each
  query keeps its top `indexer_budget / indexer_compress_ratio` complete blocks
  plus the incomplete tail, and queries with too few complete blocks stay
  dense-causal. Without any sparse row, decode uses no mask and chunks use the
  bottom-right causal mode over the cached prefix.
- MoE: softmax router, top-k, optional renormalization (`norm_topk_prob`,
  default true, accelerated via the shared Row-1704-verified 1-simdgroup
  `NativeHotPathTopKRouter` kernel when `expertCount` is a multiple of 32 and
  `<= 1024`), routed experts (with `NativeHotPathWeightedMoESum` on the
  `SwitchGLU` path and `NativeHotPathLHSIndexCache` in `SwitchLinear`) plus
  `sigmoid(shared_expert_gate) * shared_expert`.
- Hyper-connection `mix` / `combine` stages compile per fixed decode/verify
  width (`B == 1, L <= 16`) via `NativeCompiledDecodeStage` (`[unowned self]`,
  evicted on weight updates and model unload).
- PLE: hashed n-gram rows (splitmix64-derived odd multipliers per shift, XOR
  mixing, remainder by consecutive prime head vocabularies, EOS-segmented
  shifts) gathered from the table, key/value projections, a signed square-root
  sigmoid gate in F32, and a depthwise causal convolution dilated by
  `ngram_size` over the normalized gated values.

## Checkpoint namespaces

The module tree follows the namespace the bundle's own quantization map names,
so per-layer quantization resolves through the ordinary loader unchanged:

- flat (vmlx / JANG / JANGH packs, and the default):
  `language_model.{embed_tokens,layers,hyper_connection_mixer}` and `lm_head`;
- nested (mlx-vlm conversions): `language_model.model.*` and
  `language_model.lm_head`;
- model (OptiQ mixed-precision packs such as `mlx-community/Qwen3.8-Flash-Next-OptiQ-2bit`):
  `model.{embed_tokens,layers,hyper_connection_mixer}` and root `lm_head`.

A map that mixes namespaces, or names `model.language_model.*` ordinary modules,
is refused. `sanitize` maps raw Hugging Face (`model.language_model.*`),
mlx-vlm, OptiQ (`model.*`), and vmlx spellings into the chosen namespace;
converts HF depthwise convolutions; renames the PLE convolution to
`ple.conv1d_weight` `[hc*hidden, kernel]`; splits raw fused
`mlp.experts.gate_up_proj` at its midpoint; keeps the MTP head's tensors when
the configuration declares MTP layers, and drops them otherwise; and drops the
vision tower (when built text-only), PLE row tables and their derived hash
constants (`layer_multipliers`, `ngram_heads_*`). Unknown keys pass through so
strict loading names them.

`model.safetensors.index.json` may place auxiliary shards in safe relative
subdirectories inside the checkpoint folder (such as `optiq/optiq_vision.safetensors`
in OptiQ packs); path traversal (`..`), absolute paths, backslashes and empty
segments remain refused. When a multimodal `qwen4_exp` checkpoint loads through
the text-only `.language` path (`textOnly: true` or no processor files),
`NativeSafetensorsIndex` excludes vision-only tensor bytes from the text-only
memory admission estimate and `EngineVisionLoader.load(_, loader: .language)`
registers `OrvletSkippedWeights` to drop vision tensors as each shard opens.

## Native MTP head (rows 2013, 2296, 2616)

Implemented across `NativeQwen4ExpContract.swift`, `NativeQwen4ExpMTPRow2296.swift`,
`NativeQwen4ExpMTPDrafter.swift`, `NativeQwen4ExpModel.swift`, `NativeMTPModel.swift`,
`NativeMTPHeadAdmission.swift`, and `EngineVisionLoader.swift`:

- **Contract.** `NativeQwen4ExpContract` parses `mtp_num_hidden_layers` (falling
  back to `text_config.mtp.num_hidden_layers` and `num_nextn_predict_layers`),
  validates `text_config.mtp` (`num_hidden_layers`, `layer_types` containing
  only `full_attention` / `qwen_sparse_attention`, optional `rope_theta`, and
  refuses `mtp_use_dedicated_embeddings: true`), and exposes `mtpRotary`.
- **Head equation (`residual_linear_shared`).** `NativeQwen4ExpMTPHead` matches
  the shipped 76-tensor `mtp.*` layout (`Jundot/Qwen3.8-Flash-Next-oQ4e-mtp`):
  1. `e = fc_embedding(pre_fc_norm_embedding(embed))` (`[B, T, H]`, broadcast
     over the `hc_count` streams);
  2. `h = pre_fc_norm_hidden(hidden).reshaped(B, T, hc_count, H)` (zero-centred
     RMSNorm over `hc_count * H`);
  3. `hyper_in = (fc_hidden(h) + e).reshaped(B, T, hc_count * H)` (shared
     `fc_hidden` applied per stream);
  4. `hyper_out = mtp.layers(hyper_in, caches: ...)` (one or more full-attention
     QSA + routed-MoE decoder layers using `mtpRotary` and private
     `NativeQwen4ExpQSACache` instances, with no PLE);
  5. Output mixdown through the head's own `mtp.hyper_connection_mixer`
     (`outputMixer.mix(hyper_out).mixed`), then scored by the target's shared
     `lm_head`. Chained multi-step drafting feeds pre-mixdown `hyper_out`
     (`[B, T, hc_count * H]`) into the next draft step.
- **Single ownership and loading.** `NativeQwen4ExpModel` defaults to
  `includeMTP: false` so trunk loads (`LLMTypeRegistry` and `VLMTypeRegistry`)
  drop `mtp.*` tensors — avoiding double-loading the ~1.51 GB head on `oQ4e-mtp`
  and avoiding missing-weight failures on checkpoints that declare
  `mtp_num_hidden_layers > 0` without `mtp.*` tensors (such as `OptiQ-2bit`).
  `NativeMTPModel.load` inspects `qwen4_exp` / `qwen4_exp_text`, stages the
  embedded `mtp.*` (also normalizing `language_model.mtp.`, `model.mtp.` and
  `model.language_model.mtp.`) tensors and per-layer quantization overrides into
  a private directory, prices the private QSA KV + indexer lane cache, and loads
  `NativeQwen4ExpMTPDraftModel` through `MTPDrafterModelFactory`.
  `NativeQwen4ExpMTPDraftModel.sanitize(weights:)` normalizes MTP prefixes and
  splits raw Hugging Face fused `mlp.experts.{gate_up_proj,down_proj}` into
  `mlp.switch_mlp.{gate_proj,up_proj,down_proj}.weight`; `prepare()` precomputes
  applied norm weights.
- **Target integration & exact-draft verification.**
  - `NativeQwen4ExpModel` conforms to `SpeculativeCacheRewindModel`
    (`maximumNativeTargetCacheRewind = 3`) and `OrvletMTPQwenTargetSource`
    (supplying `(text.embedding, head)` through `NativePromptBoundary`,
    `NativeMTPReusedPromptBoundary`, and direct targets).
  - Under `mtpEmitFlagKey`, `NativeQwen4ExpModel.callAsFunction` emits the
    pre-mixdown hyper state under `mtpLastHiddenStatesKey`, captures per-prefix
    (`1...requested`) Gated DeltaNet checkpoints via `gatedDeltaUpdate(..., snapshots:)`
    (with chunked fallback when the kernel omits snapshots) into `MambaCache`,
    and captures combined 4-slot GDN + PLE checkpoints into
    `NativeQwen4ExpPLECache` on PLE host layers.
  - Multi-row speculative verify (`rowExact: true`) runs row-exact QSA
    attention (fused causal multi-query SDPA when dense and supported, else
    per-row 1-query SDPA over each row's exact visible keys/mask) so multi-row
    verify logits match plain 1-token decoding bit-for-bit across both dense and
    sparse indexer regimes.
  - `NativeQwen4ExpMTPDraftModel` slices the final position before output
    mixdown and `lm_head` projection in `prepareDrafterState` and
    `commitDrafterState`, avoiding projecting full prompts over the 248K vocab.
- **Vision loader preservation.** Unlike pinned Qwen3.5 VLM (which skips
  `sanitize` on MLX shards), `NativeQwen4ExpModel` always sanitizes MLX shards.
  `EngineVisionLoader.effectiveLoader` therefore keeps `.vision` for `qwen4_exp`
  packs with `vision_config`, processor files, and embedded `mtp.*` (such as
  `oQ4e-mtp`), so text turns use MTP exact-draft verification while image turns
  use the vision tower.

## JANGH2 routed banks

Every decoder layer is routed. The converter writes the banks in the bank
namespace `model.layers.N.mlp.switch_mlp.{gate,up,down}_proj.tq2_{packed,scales}`
while ordinary tensors keep `language_model.*` (vmlx
`Qwen4ExpJANGHPreparation`); `sanitize` maps the banks onto the model's
`switch_mlp`. `NativeQwen4ExpJANGHAdmission` (`NativeJANGHFormat.swift`)
applies the shared `NativeJANGHFormatContract` (version 2, lsb-bitstream, F16
scales, odd-cubic codebooks, bits {2,3,4,6,8}, complete gate/up/down triples)
and requires the bank layers to equal every decoder layer. Kernels and
compute are the existing `NativeJANGHRoutedBlock` (fused gate/up + weighted
down decode kernels below 64 dispatches, decoded-bank GEMM prefill above) with
no SwiGLU clamp. Bundles without banks use MLX affine `SwitchGLU`.

## EXL3 routed experts

A root `expert_quant` with `format: exl3` builds `NativeEXL3RoutedExperts`
(`NativeEXL3Experts.swift`) as every decoder layer's `switch_mlp`, under the
checkpoint names `…layers.N.mlp.switch_mlp.{gate,up,down}_proj.{trellis,suh,svh}`.
The preflight reads every indexed shard header holding a `.trellis` tensor and
admits it with `NativeEXL3Headers.admit` (stamp, geometry, rate not wider than
`k`, data region equal to the file size); the index must place each bank's
three tensors in that shard, no indexed EXL3 tensor may lie outside an admitted
bank, and every decoder layer needs exactly one gate, up and down bank. MTP
banks are admitted and then dropped with the MTP head. JANGH2 banks and EXL3
`expert_quant` together refuse; a registry build without admitted EXL3 banks
refuses.

## PLE table

The n-gram table (18–95 GiB on released packs) is never a GPU-resident
weight. `NativeQwen4ExpPLEFileTable` resolves each PLE layer's
`split_ngram_parts` row shards from `model.safetensors.index.json` (vmlx,
mlx-vlm and raw HF spellings), validates their safetensors headers, and reads
only the requested rows with `pread`. Unquantized F16/BF16/F32 rows and MLX
affine rows (continuous LSB-first bitstream, `code * scale + bias` per group,
F16/BF16/F32 metadata) are accepted; bit width and group size are derived from
the tensor shapes and the contract row width and must match
`jang_config.bit_map` when it declares them. The total row count must equal
the head vocabulary total padded to `make_ngram_vocab_size_divisible_by`.
Larger gathers spread over cores; a read failure during a forward stops the
process loudly rather than producing output without PLE.

Reads overlap the forward (row 2403). `NativeQwen4ExpTextModel.prefetchPLE` runs at the top of
`forwardWithHidden` and asks each PLE layer's table for the exact rows its `gather` will need
(`NativeQwen4ExpPLE.rowIDs`, shared by both paths); the table reads them on its own queue. The
forward dispatches the layers ahead of the first PLE layer with `asyncEval`, so their GPU work runs
while the reads are in flight, and the PLE layer's `gather` joins the read instead of repeating it.
One prefetch slot per table: a later request replaces it, and a gather for different rows does not
join a stale one. `ORVLET_QWEN4_PLE_PREFETCH=0|false|off` runs the plain blocking path for parity and
speed comparisons; the default overlaps. Prefetched and blocking reads return identical rows
(`Qwen4ExpPLEPrefetchRow2403Tests`). The model-level prefill A/B against the real 75 GB pack was
not run (receipt `w63-20261030/2403`); no speedup is claimed yet.

### PLE row cache (row 2533)

A streamed PLE table reads misses with `pread` through a bounded LRU of decoded rows
(`NativeQwen4ExpPLERowCache`, 64 MiB by default). `ORVLET_QWEN4_PLE_ROW_CACHE_MB=<MiB>` sets the
size (up to 1 TiB); `off` (or `0`) turns the cache off and decodes the whole table into memory on
first use, refusing tables too large to hold. Resident bytes never exceed the budget; a budget below
one row caches nothing. Every mode returns exactly the rows the plain path returns
(`Qwen4ExpPLERowCacheRow2533Tests`). The size is a saved Settings choice (Settings → Model library → Engine → Streamed embedding-table
cache, setting `orvletEnginePleRowCacheMiB`: 16, 32, 64, 128, 256 or 1024 MiB, or Off = `0`), sent to
the engine as the option `pleRowCacheMiB` in `hello` and `configure`. The saved choice wins over
`ORVLET_QWEN4_PLE_ROW_CACHE_MB`, which still applies when no choice is saved. A change applies to
tables opened after it. The loader does not choose `off` automatically from free memory: the user
decides.

A root `ngram_table` (sushi packs) replaces the indexed shards with one merged
file. Per sushi@3fb7c409e35641040d1ae9cc16a04ff439b7f351 (`docs/qwen4-arch.md`:
"n-gram PLE at layer 1 (host gather from `ngram_table.bin`, never resident)";
`src/qwen4_exp.zig`: a safetensors-format file holding one merged table, raw
`weight` BF16 `[R, dim]` at `bits` 16) the table is the PLE weight itself, not
a drafting aid, so a pack cannot run correctly without it and it is read, not
ignored. `NativeQwen4ExpPLEFileTable(mergedTable:)` requires `__metadata__`
`format` `mlx-serve-ngram` when stamped, `bits` "16", `group_size` "0", and a
single BF16 `weight` of exactly `[paddedRows, rowDimensions]` (the Sushi-4bpw
header: `[320001536, 160]`); indexed PLE shards beside it refuse. The pack's
`ngram_embedding.weight_scale` (`[1]`) is read at preflight and must be 1 (the
Sushi-4bpw value is bf16 `0x3F80`); any other value refuses rather than being
dropped.

## Admission and load order

`EngineVisionLoader.load(.language)` runs `NativeQwen4ExpPreflight.loading`:
for a `qwen4_exp` folder it validates the contract, JANGH2 bank headers
(legacy JANGTQ co-presence refused) and PLE shard headers before any weight
byte is loaded, then binds the prepared bundle (config digest, sidecar, opened
tables, admitted EXL3 banks) in a task-local for that load only. The registry creator, which
receives only config bytes, builds the complete model from the bound bundle
and refuses when the config bytes no longer match the admitted digest, or when
PLE is declared and no folder was admitted (other load paths). No process-wide
state is kept. Other families pass through unchanged.

The pinned generic loader still maps every indexed tensor, including the PLE
row shards, before `sanitize` drops them: with Orvlet's memory-mapped
safetensors path that is a virtual mapping, but its buffered fallback (for
example a file system without clone support) would read the table. The model
weight reservation also counts the table's bytes, which is conservative.

## Vision

Reference: vmlx `Qwen4Exp` media prefill (tower `Qwen3VLVision.VisionModel`,
deepstack outputs discarded) and mlx-swift-lm `Qwen3VLVision` /
`Qwen3VLLanguage.getRopeIndex` (MIT), ported module-internally in
`NativeQwen4ExpVision.swift`.

- **Contract** (`NativeQwen4ExpVisionContract`, vision builds only): every
  `vision_config` geometry field is required (`in_channels` defaults to 3),
  `out_hidden_size` must equal the text hidden size, the head width a multiple
  of four, `num_position_embeddings` a square, `hidden_act` a reviewed GELU.
  Non-empty `deepstack_visual_indexes` is refused (the shipped config has
  none). `image_token_id` is required and `video_token_id` enables video:
  the Qwen3.5 defaults the reference falls back to (248056/248057/248045)
  disagree with the shipped `vision_start_token_id` 248053, so no default is
  taken. `text_config.rope_parameters.mrope_section` must cover the rotary
  half with `mrope_interleaved: true`. Quantization entries naming
  `model.visual.*` / `vision_tower.*` are refused (the module tree is
  `visual.*`).
- **Tower**: Conv3d patch embedding, bilinear interpolation of the square
  learned position grid in merge-block order, 2-D rotary (`headDim/2` table
  over h and w) block attention per image or frame (zero-padded to a fused
  SDPA width), LayerNorm/GELU blocks, and the 2×2 merger into the text width.
- **Weights**: the vision build maps `visual.*`, `model.visual.*`,
  `vision_tower.*`, `model.vision_tower.*` to `visual.*`, transposes HF Conv3d
  `[out, in, t, h, w]` to channels-last and drops `position_ids`; the text
  build drops them.
- **Processor**: the checkpoint declares `processor_class: Qwen3VLProcessor`
  (`Qwen2VLImageProcessorFast`), which the pinned `VLMProcessorTypeRegistry`
  already provides; it is reused unchanged (images and video).
- **Media prefill**: one sequence; pixels cast to the patch-embedding dtype,
  image rows scattered onto image placeholders and video rows onto video
  placeholders (counts must match, else `invalid_input`); 3-channel positions
  from the Qwen-VL index (text sequential, media `next + (t, h, w)`, next
  advancing by `max(t, h, w)`), shifted by the cached prefix offset plus its
  delta. Attention applies interleaved M-RoPE (frequency `i` takes height when
  `i % 3 == 1 && i < 3·s₁`, width when `i % 3 == 2 && i < 3·s₂`, else time) in
  F32 over the rotary half; the QSA indexer keeps sequential token positions
  (vmlx). PLE hashes the placeholder ids. The prompt is chunked by the prefill
  parameters and returns logits. Every QSA cache records the accumulated
  `ropeDelta`; later text and decode rotate at `offset + ropeDelta`. A
  text-only prompt on an empty cache resets it.
- **Engine gates not changed here**: video input is still refused by the
  engine because `LocalVideoInput.videoModelTypes` (EngineVideoInput.swift)
  does not list `qwen4_exp`; the model accepts `LMInput.video`. A persisted
  prompt-cache slot with a non-zero `ropeDelta` (or quantized storage) carries
  extended metadata that `NativeCachePersistenceCodec` refuses on restore
  rather than misreading.

## Caches and memory pricing

`newCache` builds `NativeQwen4ExpQSACache` on sparse layers (attention keys
and values plus raw indexer keys appended, trimmed, copied and restored
together; a derived lane of pooled blocks is rebuilt after any trim or
restore and never serialized), `MambaCache` on non-PLE linear layers, and
`NativeQwen4ExpPLECache` on PLE host layers (four slots: GDN convolution,
GDN recurrent state, PLE token history, and PLE dilated convolution history,
plus `offset` and bounded per-prefix speculative checkpoints with fail-closed
`trim(_:)` that rewinds all four slots atomically on draft rejection and
returns `0` outside a checkpointed speculative round). `NativeCachePersistenceCodec`
persists `NativeQwen4ExpPLECache` under kind `"qwen4_exp_ple"` alongside
`"qwen4_exp"` QSA and `"mamba"` layers. `NativeShortPrefillPad`,
`NativeShortFollowUpVerify`, `NativePromptBoundary`, and `NativeMTPGeneration`
never treat `NativeQwen4ExpPLECache` as arbitrarily trimmable. Recurrent caches
record their processed offset.

`KVCacheGeometry` adds, for `qwen4_exp` only, the per-token indexer lane
(`indexer_head_dim * 2` bytes plus a pooled row per `indexer_compress_ratio`
tokens on each sparse layer) and spreads the PLE hosts' fixed history over the
recurrent layers' state bytes. `NativeMTPModel.privateCacheBytes` includes the
same per-token QSA indexer lane bytes for `qwen4_exp` MTP layers.

Quantized keys/values: `newCache(parameters:)` honours `kvBits`/`kvGroupSize`
(or an `affine4`/`affine8` `kvScheme`) by storing sparse-layer keys and values
in the pinned `QuantizedKVCache` from the first token (state: its 4/6 arrays
plus the 16-bit indexer lane; metadata `[identifier, affine<bits>g<group>,
ropeDelta]`) and attending with `quantizedScaledDotProductAttention` under the
same sparse/causal mask. Bits other than 4/8, groups that do not divide the
head width and a non-zero `quantizedKVStart` are refused. The engine's
`LabQuantizedKVModelAdapter` replaces only exact `KVCacheSimple` layers and
passes no precision to the model, so it cannot reach this cache; to keep price
equal to storage, `KVCacheGeometry` marks `qwen4_exp` (`refusesQuantizedKV`:
no quantization group), and the engine refuses int8/int4 for this family before
load ("cannot be stored at …") and suggests no smaller precision. Enabling it
in the engine needs the adapter to build this model's caches with the selected
precision. Batched decoding is not admitted (custom cache
classes), and saved prompt-cache slots refuse the three-lane QSA state.

## Chat conventions

From the official template: tool calls use the Qwen3-Coder XML function
envelope (`ToolCallFormat.xmlFunction`); reasoning is think-XML toggled by the
template's `enable_thinking` flag (on by default; the generation prompt opens
the span). `reasoning_effort` (`xhigh` default, `medium`, `low`; anything else
raises in the template) is a template kwarg, not budget enforcement, so no
budget transition or implicit end delimiter is declared. EOS ids and sampling
defaults come from the bundle's `generation_config.json`.

## Precision notes

Applied norm weights are `1 + weight` rounded once to the activation dtype
(vmlx behaviour) and precomputed at load; weight updates invalidate them.
Rotary uses `MLXFast.RoPE` (F32 angles, one output rounding) where the
references build cos/sin tables in the activation dtype. Indexer scores are F32
(mlx-vlm); the PLE gate is F32 (vmlx). The vmlx fused decode kernels (compiled
mHC and HC combine, early submission, row-exact verification) are not ported;
the eager reference math is.

## Verification status

Executed (`NativeQwen4ExpVisionTests`, synthetic tensors only): int8 QSA
cache continuation within 1e-2 of the 16-bit cache over prefill chunks and
decode (sparse rows live), quantized state/copy/restore round trips and trim,
int4 storage, refusal of ungroupable/unsupported cache precisions and of
int8/int4 by the engine geometry; vision contract decode and refusals;
readiness selecting `.vision` only with processor files and both registries'
builds; vision weight mapping; tiny tower forward shape, determinism and
block-diagonal independence; M-RoPE index against hand-derived Qwen-VL
positions and mismatch refusal; equal M-RoPE channels reducing to the text
rotary; image prefill (chunked equals unchunked, pixels affect logits, decode
at `offset + ropeDelta`, text build and mismatched placeholders refused);
`Qwen3VLProcessor` with the shipped preprocessor config patchifying exactly as
the Qwen2-VL reference layout and expanding the image placeholder.

Executed earlier (`NativeQwen4ExpTests`, synthetic tensors only):
contract decode and refusals (including EXL3 / external-table packs and
namespace conflicts), n-gram hashing against reference goldens, canonical
paths in both namespaces, sanitize mappings and drops, registry and readiness,
media refusal, JANGH2 coverage, preflight of PLE shards (affine and BF16 row
reads) and bank headers, forward cache continuation and single-token decode
equal to the full forward (sparse QSA, PLE with EOS at a chunk boundary, cache
copies), a brute-force QSA selection oracle, sparse/PLE liveness, JANGH2
decode versus prefill bank paths, load-time norm preparation, and cache
pricing.

Executed (`NativeQwen4ExpSushiPackTests`; the real-header test gated by
`ORVLET_ENGINE_SUSHI_PACK_HEADERS`): YaRN inverse frequencies and attention
factor against a float64 transcription of transformers 5.15
`_compute_yarn_parameters` (truncated, untruncated, declared factor and
mscale-ratio arms) and the rotation against the pinned mlx-swift-lm `YarnRoPE`
at small offsets (at ~1e6 positions the two F32 angle products differ by the
one-ulp period rounding, up to 0.15, so large offsets compare the periods);
contract admission and refusals of the sushi declarations; preflight of a
synthetic EXL3 + merged-table pack (bank coverage, stamp mismatch, row
gathers) and an EXL3-routed forward; and, on all 203 real Sushi-4bpw shard
headers plus the `ngram_table.bin` header (byte-ranged at
`f25c0c4acdc44289a9cc6dab7f0eb788d1125ded`): readiness accepts, the EXL3 banks
of all 48 layers admit, the registry builds the model, and after sanitize all
3070 indexed tensors map with 0 missing, 0 unused and 0 shape mismatches
(74 dropped: MTP head and PLE hash constants/scale; row 2296 keeps the MTP
tensors only when the configuration declares MTP layers).

Not run: loading or generating with any real `qwen4_exp` artifact (affine
mlx-vlm conversions, JANGH2 or Sushi EXL3 packs) through either loader, the vision
loader's weight load of a real `visual.*` tower (quantized or not) and JANGH2
banks through `VLMModelFactory`, image or video answers from the real model,
output parity against the vmlx or mlx-vlm references (text or vision),
quantized-cache quality on real weights, tool/reasoning behaviour on the shipped template,
long-context memory, throughput, cancellation, restart persistence and
offline checks.

## Verification (2026-10-30)

The merged tree builds and `NativeQwen4ExpMTPRow2296Tests` runs to **3/3 passing** under
`swift test --skip-build`; the head is now actually compiled against MLX and runs. Fixes this lane
made: the head inserts a batch axis for a bare `[tokens, hidden]` state (the decoder layer is
`[batch, length, …]`, so a 2-D state used to reach `q_proj` with the wrong length and crash on a
reshape) and squeezes it back, which matches the documented interface; and the test fixture declares
`ple_layer_ids: []` instead of omitting the key the contract requires. Gates: `pnpm typecheck`,
`pnpm lint`, `pnpm architecture:check`, `pnpm check:english`, runtime identity — pass. Still absent:
the oQ4e/mix6-mtp checkpoint, selection of the head by generation, and the speed/memory numbers.
