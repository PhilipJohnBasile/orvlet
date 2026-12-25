# MTP head admission for native model families (parity rows 2010, 2011, 2013)

These three rows ask for MTP (multi-token prediction) heads in checkpoints whose model graphs are
native or pinned, and for drafting that is exactly verified by the target. Today every one of those
heads is dropped: `NativeGlm5NextModel.isDropped` and `NativeQwen4ExpModel.isDropped` discard
`mtp.*` and any layer index past `num_hidden_layers`, and the pinned `NemotronH` has no `mtp` module.
A checkpoint with a partial or wrongly-shaped head therefore loads and silently decodes without it.

This note covers the first bounded mechanism: **admission and pricing of the head from safetensors
headers, with every missing tensor named**. It does not draft, and it does not build the MLX block.
The plan is the input that step needs, and `orvlet-engine mtp-head-report --model <folder>` exposes
it without touching the load path.

## Shared mechanism

`NativeMTPHeadAdmission` (Foundation only):

- `family(_:)` reads `model_type` from the root or `text_config`, including the `_text` halves
  (`glm5_next_text`, `qwen4_exp_text`).
- `geometry(_:family:)` reads the trunk's hidden size, vocabulary, attention heads, key/value heads,
  head dimension, routed experts, experts per token, intermediate size and hyper-connection count,
  and refuses a config that cannot size the head.
- `plan(directory:configuration:)` reads every safetensors header in the folder, then applies the
  family's required-tensor rules. **A folder with no head tensor at all plans to nil** and keeps
  loading exactly as before; a folder with some head tensors and some missing is reported incomplete
  and `requireComplete` refuses it by name.
- `Plan` carries the required tensor list, the missing ones, the stored head bytes, the key/value
  bytes one token adds to the head's own cache, and the proposals one head pass can make (1 for
  these single-head families).

A real check, not just a synthetic one: a sparse, header-only replica of the published shard that
holds the Nemotron head (no payload bytes allocated; 1.2 MB on disk) plans to the same 270 tensors
and 2,670,652,160 bytes that an independent sum over the published index and header gives.

## Row 2010 — Nemotron-H MTP

The head lives under `mtp.*` and is described by `mtp_layers_block_type`; `num_nextn_predict_layers`
counts heads, not blocks, so the published pack's two block types with one next-token layer is
consistent.

| Block kind | Required tensors |
|---|---|
| every block `i` | `mtp.layers.i.norm.weight` |
| first `attention` block | `enorm.weight`, `hnorm.weight`, `eh_proj.weight`, `mixer.{q,k,v,o}_proj.weight` |
| `moe` block | `mixer.gate.weight`, `mixer.gate.e_score_correction_bias`, either stacked MLX `mixer.switch_mlp.{fc1,fc2}.weight` (rank 3, axis 0 == `n_routed_experts`) or unfused `mixer.experts.<e>.{up,down}_proj.weight` for every routed expert, and `mixer.shared_experts.{up,down}_proj.weight` |
| last block | `final_layernorm.weight` |

Other block kinds are refused, and a `moe` block in a config with no routed experts is refused.

Executed on the published checkpoint's config and shard 52 header (2026-10-30): 270 tensors,
complete, **2,670,652,160 bytes (2.55 GiB)** — that is the head's real cost on top of an 18.5 GB
pack — with 1,024 bytes of key/value per served token. On the synthetic four-expert fixture: 22
tensors, 214,160 bytes, 256 bytes per token; dropping one expert tensor names exactly that tensor;
`requireComplete` throws `invalid_model`; an unrelated family plans to nil.

See `specs/orvlet-engine-nemotron-lightning-rows-2009-2010.md` for the follow-up Row #2010 runtime
implementation: stacked `switch_mlp` admission, embedded MTP staging and unstacked-expert stacking,
`NativePromptBoundary` target unwrapping and shared-KV handoff, exact Mamba-2 speculative
verification, and usage/telemetry counters.

## Row 2011 — GLM-5.3-Flash MTP

The head is **not** a `mtp.*` namespace in this checkpoint. It is one extra decoder block at
`model.language_model.layers.<num_hidden_layers>` (layer 45 of 45) plus that block's
`shared_head.norm.weight`, and it owns its own embedding/hidden fusion (`enorm`, `hnorm`, `eh_proj`)
as well as the trunk's rotary-free MLA with the pooled sparse indexer and the routed MoE. Because
`NativeGlm5NextModel.isDropped` drops every layer index at or past `num_hidden_layers`, that whole
block is discarded today.

Required tensors, per head layer: `enorm`, `hnorm`, `eh_proj`, `input_layernorm`,
`post_attention_layernorm`, `self_attn.{q_a_proj,q_a_layernorm,q_b_proj,kv_a_proj_with_mqa,
kv_a_layernorm,kv_b_proj,o_proj}`, `self_attn.indexer.{wk,wq_b,weights_proj,k_norm.weight,
k_norm.bias,index_kpool_compress_ape,index_kpool_compress_gate}`, `mlp.gate.weight`,
`mlp.gate.e_score_correction_bias`, `mlp.shared_experts.{gate_proj,up_proj,down_proj}`,
`mlp.experts.<e>.{gate_proj,up_proj,down_proj}` for every routed expert, and `shared_head.norm`.

Executed against `mlx-community/GLM-5.3-Flash-4bit` (revision at 2026-10-30) with sparse,
header-only replicas of the two shards that hold layer 45: **889 required tensors, complete,
4,573,936,256 bytes (4.26 GiB)**, 2,048 bytes of MLA latent per token. That is the same byte total an
independent sum over all 2,631 stored layer-45 tensors (weights plus `.scales`/`.biases`) gives.

**Owner artifact correction.** This 204 GB MLX pack already contains the MTP block, so row 2011 does
not need the 328.4 GB `zai-org/GLM-5.3-Flash` checkpoint to test drafting; the gap is only the MLX
block and the drafting pass. The synthetic two-expert fixture plans to 31 tensors and 206,152 bytes.

Runtime follow-up: `specs/glm53-native-drafting-and-dsa.md` describes the private MLX head,
Metal drafting and target verification. The trunk continues to exclude the extra layer.

## Row 2013 — Qwen3.8-Flash-Next MTP

`mtp.*` in the original `Qwen/Qwen3.8-Flash-Next` checkpoint: a hidden and an embedding fusion
projection behind two zero-centred norms, one full QSA block over the four hyper-connection streams,
the head's own mixer, and the trunk's pooled sparse indexer. Required tensors: `fc_hidden`,
`fc_embedding`, `pre_fc_norm_hidden`, `pre_fc_norm_embedding`, `hyper_connection_mixer.{hc_norm,
input_mix_weight_down,input_mix_weight_up}`, and per head layer `self_attn.{q,k,v,o}_proj`,
`self_attn.{q,k}_norm`, `self_attn.indexer.{index_qk_proj,q_layernorm,k_layernorm}`,
`mlp.{gate.weight,shared_expert.*,shared_expert_gate.weight,experts.gate_up_proj,experts.down_proj}`,
and `{attn,mlp}_hyper_connection.{block_inject_weight,hc_norm,input_mix_weight_down,
input_mix_weight_up}`. The stacked expert tensors are checked for rank 3 and the declared expert
count (512 here) instead of enumerating them.

Executed against `Qwen/Qwen3.8-Flash-Next` with sparse, header-only replicas of the 28 shards that
hold the head: **31 required tensors, complete, 5,214,301,696 bytes (4.86 GiB)**, 2,048 bytes of QSA
key/value per token. Synthetic stacked-expert fixture: 31 tensors, 204,480 bytes; an expert axis of 8
against a declared 2 is refused.

The `mlx-community/Qwen3.8-Flash-Next-4bit` 111.5 GB repack contains **no** `mtp.*` tensor, so it
plans to nil and keeps loading as today; it cannot prove drafting. The owner artifact for this row is
the original 360 GB checkpoint (or a repack that preserves `mtp.*`).

Not built here: the MLX head (`NativeQwen4ExpModel` still drops `mtp.*`), Metal drafting, exact draft
verification.

## Verification (2026-10-30)

The merged tree builds (engine plus test target) and the three admission suites run to
**4/4 passing each** under `swift test --skip-build`: `MTPHeadAdmissionRow2010Tests`,
`MTPHeadAdmissionRow2011Tests` (its footprint case now prices stored bytes, so the enlarged `.scales`
companion is counted) and `MTPHeadAdmissionRow2013Tests`. Gates on the same tree: `pnpm typecheck`,
`pnpm lint`, `pnpm architecture:check`, `pnpm check:english`, engine runtime identity — all pass.
Still absent for all three rows: the MLX MTP block and the Metal drafting pass.

## Row 2010 runtime — Nemotron-H MTP drafting (2026-10-31)

The head is no longer only admitted and priced; it drafts. Pieces:

- **Pinned library patch** `mlx-swift-lm-nemotron-h-mtp-head-row-2010.patch` (chained after the
  `layers_block_type` patch in the same manifest) edits `NemotronH.swift` only:
  `NemotronHModel.callAsFunction(_:cache:state:)` publishes the post-`norm_f` hidden states when the MTP
  iterator sets `mtp.emitDrafterState`; the Mamba-2 mixer saves a conv + SSM checkpoint after each of the
  first `n` verified tokens (`mtp.cacheCheckpointIndex`) by running the recurrence in one-token chunks, the
  same arithmetic as one pass; the model advertises `maximumNativeTargetCacheRewind = 3` so a rejected
  draft rewinds Mamba state exactly while attention caches trim; the trunk sanitizer drops `mtp.*`.
- **Drafter** `NemotronHMTPDraftModel` (same file; the block types are private to it) is a
  `StatefulMTPDrafterModel` registered for `nemotron_h`: `eh_proj([enorm(embed), hnorm(hidden)])`, then the
  blocks in `mtp_layers_block_type` (attention with its own private key/value cache, then MoE, each
  pre-normed and residual), then `final_layernorm`, scored with the target's own embedding/output head. It
  is prefilled over the shifted prompt (`requiresPromptPrefill`), chains its own output for deeper blocks
  (block size up to 4) and re-runs over the verified tokens at commit so its cache never holds a rejected
  token. The target verifies every candidate, so emitted tokens never depend on the head.
- **Engine admission** `NativeMTPModel.inspect` accepts `model_type: nemotron_h` with a supported
  `mtp_layers_block_type`, sizes the private cache from its attention blocks, reads the embedded `mtp.*`
  tensors from the main shards (the existing embedded-head path) and registers the drafter type before the
  factory load. The existing `NativeMTPTelemetry` supplies accepted/proposed counters.

Real-weight run (EigenLabs 4-bit + embedded head, debug build, shared machine): greedy output is
byte-identical to the no-MTP run at depths 1, 2 and 3 (chat 192 tokens, stream 128, tool call). Acceptance
at depth 1: 0.745 chat / 0.802 stream / 0.802 tool; depth 2: 0.65-0.72; depth 3: 0.55-0.63. Counters
(`speculativeVerification`) report drafted/accepted/rejected/rounds. No speedup was measured: in this
contended debug run MTP was slower than serial (chat 35 s vs 14 s at depth 1); a quiet release benchmark is
still needed. One earlier depth-1 launch died with a Metal GPU timeout under heavy shared-GPU load and did
not recur in four later runs.

## Row 2013 & 2616 runtime — Qwen3.8-Flash-Next (`qwen4_exp`) MTP admission, drafting and vision acceptance

- **Admission (`NativeMTPHeadAdmission.qwenPlan`)** accepts both raw Hugging Face stacked experts
  (`mlp.experts.gate_up_proj`, `mlp.experts.down_proj`) and MLX-converted `switch_mlp` experts
  (`mlp.switch_mlp.gate_proj.weight`, `mlp.switch_mlp.up_proj.weight`, `mlp.switch_mlp.down_proj.weight`),
  normalizing `mtp.` / `language_model.mtp.` / `model.mtp.` / `model.language_model.mtp.` prefixes,
  checking rank-3 expert axes against the declared `num_experts`, and summing quantization companion
  bytes (`.scales`, `.biases`). Checkpoints without `mtp.*` tensors (such as
  `mlx-community/Qwen3.8-Flash-Next-OptiQ-2bit`) plan to `nil` and keep loading without MTP.
- **Drafting & exact-draft verification**: `NativeQwen4ExpMTPDraftModel` loads the embedded `mtp.*`
  tensors (or `mtp.safetensors` sidecar) via `NativeMTPModel` with single ownership (trunk drops
  `mtp.*` by default), applies the `residual_linear_shared` fusion
  (`fc_hidden(pre_fc_norm_hidden(h)) + fc_embedding(pre_fc_norm_embedding(e))` per stream -> QSA + MoE
  decoder layer(s) -> `mtp.hyper_connection_mixer` output mixdown -> target `lm_head`), and proposes
  up to 3 chained candidates per round. `NativeQwen4ExpModel` advertises
  `maximumNativeTargetCacheRewind = 3`, checkpoints Gated DeltaNet (`MambaCache`) and 4-slot PLE host
  layers (`NativeQwen4ExpPLECache`) after every verified prefix `1...depth`, and runs row-exact QSA
  verify attention so every accepted/rejected prefix matches plain non-drafted `qwen4_exp` decoding
  token-for-token at greedy (`temperature == 0`) and seeded sampling (`seed != nil`).
- **Vision coexistence**: `EngineVisionLoader.effectiveLoader` preserves `.vision` for `qwen4_exp`
  packs with `vision_config`, processor files, and embedded `mtp.*`, so text turns draft with MTP
  while image turns run through `NativeQwen4ExpVision`.
- `Qwen4ExpMTPRealWeightsRow2013Tests` exercises a real user-downloaded MLX `qwen4_exp` MTP checkpoint
  (`ORVLET_ROW2013_FOLDER`) end-to-end over HTTP (plain vs `mtpDepth: 2` greedy parity, SSE streaming,
  Qwen XML tool-call parsing, multimodal image input, and receipt persistence). Fast synthetic CPU
  verification lives in `NativeQwen4ExpMTPVerificationTests`, `NativeQwen4ExpMTPRow2296Tests`, and
  `MTPHeadAdmissionRow2013Tests`.
