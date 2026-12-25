# Speculative decoding for Ternary Bonsai 2 27B (prism_hadamard_qwen35)

Status: DFlash 2 drafting and borrowed-MTP-head drafting for the Prism Hadamard Qwen3.5 target, with a
per-load proposal count and a recurrence-only rollback, implemented in
`packages/desktop/native/orvlet-engine`. Opt-in: nothing changes unless a load names a DFlash 2
package or an MTP head folder as its `draftModel`. Measurements are listed under
"Verification status"; nothing here claims a speed that was not measured.

## Scope

The target is a `prism_hadamard_qwen35` pack qualified in
`orvlet-engine-prism-hadamard-qwen35.md` (`prism-ml/Ternary-Bonsai-2-27B-mlx-2bit` or
`prism-ml/Ternary-Bonsai-2.5-27B-mlx-2bit`, ternary weights stored as MLX affine 2-bit with folded
Hadamard rotations; 48 Gated DeltaNet and 16 full-attention layers). Bonsai 2 has no MTP head;
Bonsai 2.5 ships an optional sidecar `mtp/mtp-v2-head.safetensors` alongside `components.mtp: false`.
MLX only; GGUF packs and drafts are not this path.

## Draft candidates (what was checked)

- **Same-tokenizer small models.** `Qwen/Qwen3.5-0.8B` has the target's byte-level BPE vocabulary
  (248,044 entries), merges, normalizer, pre-tokenizer and decoder; the target adds seven special
  audio/TTS tokens (ids 248,070–248,076) the small model does not list. The engine's draft check
  (`NativeDraftModel.sameVocabulary`) therefore refuses the pair, and the autoregressive draft
  iterator needs trimmable caches, which neither hybrid model has. The small PrismML Bonsai models
  (Ternary Bonsai 1.7B/4B/8B, Bonsai 1.7B/4B/8B) are Qwen3 models with a 151,669-entry vocabulary:
  not usable as drafts for this target.
- **DFlash 2.** `z-lab/Qwen3.8-27B-DFlash2` (Apache-2.0, revision `50307d4c`, mirror of
  `incoai/Qwen3.8-27B-DFlash2`) drafts for the target's base model, Qwen3.8-27B, with the same
  hidden size, layer count and vocabulary, and loads through the existing DFlash 2 path
  (`dflash2-speculation.md`). It shares the target's embedding and head, which are the Prism
  layers, so the draft sees the unrotated embedding rows and the head applies the rotation.
- **DSpark** (`orvlet-engine-dspark-speculation-row1583.md`, branch `wf/row1583`) has no checkpoint
  loader and no published DSpark drafter for this base was loaded here; not applicable yet.
- **Borrowed MTP heads.** Qwen3.8-27B's own one-layer MTP head (the base model's, for example the
  int4/g64 head in `Youssofal/Qwen3.8-27B-MTPLX-Optimized-Speed`, Apache-2.0) predicts the token
  after next from the target's final hidden state and the next token, and shares the target's
  embedding and head. It drafts for this target through the same decode loop as DFlash 2
  ("Borrowed MTP head" below).

## DFlash 2 on this target

- **Proposals per round.** `draftTokens` on the load sets how many of the draft block's proposals
  are verified (1 to `block_size − 1`; `dflash2-speculation.md`, "Proposals per round"). The verify
  forward is `draftTokens + 1` rows.
- **Recurrence-only rollback.** The target adapter installs `NativeGDNRecurrentReplay` for this
  family (`dflash2-speculation.md`, "Recurrence-only rollback"): a partially accepted block keeps
  its verified attention rows and rebuilds each Gated DeltaNet layer's conv and recurrent state by
  replaying only the layer's conv and gated-delta recurrence over the kept rows, from inputs recorded
  during the verify forward. The whole-model replay of the generic hybrid path is not used.
- **Quantized drafts.** A package quantized with MLX affine 4-bit, group 64 (the projections
  Splash quantizes; norms, base kernels and codebooks unchanged) loads as is.
- **Sampling.** Greedy requests accept a proposal while it equals the target's argmax; sampled
  requests use the existing lossless acceptance (`dflash2-speculation.md`, "Lossless verification").
- **Requests served.** As for every DFlash 2 target: text or tool requests without thinking,
  response formats, log-probabilities, DRY, controls, images or audio. Other requests decode
  without the draft.

## Borrowed MTP head

- **Selection.** A load of a `prism_hadamard_qwen35` target may name, as `draftModel`, either:
  1. a library folder holding a Qwen3.5-family checkpoint with a one-layer MTP head in
     `mtp.safetensors` (`NativeMTPHeadDraft.isSource`), or
  2. a `prism_hadamard_qwen35` pack folder (including the target pack itself) carrying Bonsai 2.5's
     separately published `mtp/mtp-v2-head.safetensors` sidecar.
  Only the MTP sidecar file is read; the folder's other weights are not loaded again. `draftTokens`
  sets the proposals per round (1–7, default 3). Any other target keeps the existing draft rules
  (such a folder is not an autoregressive draft).
- **Admission (`NativeMTPHeadDraft.load`).** For a borrowed Qwen3.5 checkpoint's `mtp.safetensors`:
  the head's `hidden_size` and `vocab_size` must equal the target's; `mtp_num_hidden_layers` must
  be 1; every tensor of `mtp.safetensors` must be under `mtp.`
  (`NativeMTPModel.validateSidecarHeader`); the projections are either all floating point or all
  MLX affine planes whose width (4 or 8 bits) and group (32, 64, 128) are read from `mtp.fc`'s
  shapes. The norm layout must be recorded by the folder's `mtplx_runtime.json`:
  `mtp_norm_layout: raw_hf_delta` means raw Hugging Face weights (the loader adds 1); an MTPLX pack
  without that field stores MLX's shifted layout; a folder without `mtplx_runtime.json` is refused
  rather than guessed.
  For a bundled Bonsai 2.5 `mtp/mtp-v2-head.safetensors` sidecar: `NativePrismHadamardBonsai25VLM.discoverHead`
  validates symlink-free paths, the exact 31-tensor schema (8 4-bit group-32 affine projections and
  7 preshifted floating-point norms), geometry matching the target (`hidden_size`, `vocab_size`),
  contiguous byte ranges and stable file identity; `NativeSafetensorsSlice` reads the 31 tensors on
  CPU, re-checks file identity, renames keys via the binding map to `mtp.*`, and writes them into
  the private temporary `NativeMTPHeadStaging` folder alongside a generated `qwen3_5_mtp`
  `config.json` (`mtp_num_hidden_layers: 1`, `quantization: {group_size: 32, bits: 4}`,
  `preconvertedNorms: true`).
  In both cases, the head is loaded by the pinned `MTPDrafterModelFactory` from the private staging
  folder (cleaned up on release), and its memory is reserved: the sidecar's bytes and one float32
  key/value row per served token.
- **Drafting (`NativeMTPChainDrafter`).** Both `NativePrismHadamardQwen35Model` and `MLXVLM.Qwen35`
  conform to `OrvletMTPQwenTargetSource` and expose their final post-norm hidden rows (the model's
  own MTP state emission, preserving `ropeDeltasKey` in `modelState` on vision targets) and
  `NativeGDNRecurrentReplay` covers both targets for recurrence-only rollback. The head's cache
  holds only verified pairs (hidden of row i, token of row i + 1): after the prompt, and after each
  round the verified rows re-run through the head with the target's own hidden rows. A round's
  first proposal comes from the pair (last verified row, anchor); each further proposal from the
  head's own output and the token it just proposed; those chain entries are removed before the next
  round. Proposals are the head's argmax (a one-hot `q`), so greedy and sampled acceptance are both
  the loop's lossless rules.

## Exactness at temperature 0

Every emitted token is the target's argmax for its verify row. The verify forward runs several rows
in one pass where plain decoding runs one row per pass; the pinned kernels then add the same terms
in a different order (attention over a different key count, batched conv and matmul shapes), so
logits can differ in the last bits and a near-tie can resolve differently. Token identity with plain
decoding is therefore measured on a prompt set, not assumed; see "Verification status".

## Tuning

`ORVLET_SPECULATION_PROFILE=1` in the engine's environment prints, per DFlash request, the time spent
in draft, verify, accept, rollback and commit and the accepted-length histogram to the engine's
standard error (`NativeSpeculationProfile`). Counts and times only.

## Not done

- A draft path for `Qwen3.5-0.8B` (needs a vocabulary rule for the seven extra special tokens and
  a rollback for both hybrids).
- Thinking requests (all speculative paths refuse them).

## Verification status

Executed on Apple M5 Max (128 GB, macOS 27.0.1) with `MLX_ENABLE_TF32=0` in a
release build on a quiet machine against
a local `Ternary-Bonsai-2.5-27B-mlx-2bit` pack with its bundled
`mtp/mtp-v2-head.safetensors` sidecar (`draftModel` set to the Bonsai 2.5 pack;
receipt `docs/parity-workstreams/receipts/row3341-bonsai25-20261221/mtp-v2-sidecar-real-pack.json`):

- Synthetic unit tests: `NativeMTPChainDrafterTests` (3/3 pass) and
  `NativePrismHadamardBonsai25Tests/discoverHeadAndBundledMTPStagingWorkOnSyntheticV2Sidecar`
  (pass on both `NativePrismHadamardQwen35Model` and `MLXVLM.Qwen35` with
  `NativeGDNRecurrentReplay` active).
- Real-pack lossless greedy parity: **18/18 exact token-ID and text matches**
  (`firstDivergence: null`) across `vision` (`MLXVLM.Qwen35`) and `language`
  (`NativePrismHadamardQwen35Model`) targets at `draftTokens = 1, 2, 3` on 3
  prompts (`code-square`, `ice-floats`, `printing-press`, 128 max tokens).
- Measured acceptance rate (`mtp/mtp-v2-head.safetensors`): `code-square`
  96.9% at depth 1 (62/64), 92.1% at depth 2 (82/89), 85.8% at depth 3 (91/106);
  `printing-press` 72.6% / 51.2% / 45.9%; `ice-floats` 60.7% / 41.8% / 34.1%.
- Measured M5 Max tok/s gain:
  - Vision target (`MLXVLM.Qwen35`, plain 35.4–37.2 tok/s): `code-square`
    reaches **45.4 tok/s (1.22×)** at depth 1, **48.8 tok/s (1.31×)** at depth 2,
    and **49.3 tok/s (1.32×)** at depth 3 (end-to-end host 40.5 tok/s at depth 1).
    Lower-acceptance prose runs 21.9–33.7 tok/s (0.60×–0.95×), protected by
    `NativeDraftSpeedGateRegistry`.
  - Language target (`NativePrismHadamardQwen35Model`, plain compiled decode
    45.6–49.2 tok/s): `code-square` host end-to-end reaches **51.5 tok/s (1.05×)**
    at depth 3 (`NativeDFlashIterator` 44.6–45.8 tok/s), while prose runs
    22.7–37.5 tok/s (0.47×–0.82×) because multi-row verify forwards (`T = 2..4`)
    currently take the stock uncompiled path rather than shared-rotation precast
    projections.
- Not run here: DFlash 2 real-pack run, borrowed external `mtp.safetensors`
  real-pack run, sampled (`temperature > 0`) acceptance measurements.
