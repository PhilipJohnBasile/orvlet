# Qwen3.8-27B Astra-Stop weight edit as a local derived model

Status: artifacts built and verified on an Apple M5 Max; no product code change (see
"Catalog" below). Receipt: `docs/parity-workstreams/receipts/astra-stop-20261104-l18/`.

## What this is

`jarrodwatts/Qwen3.8-27B-Astra-Stop` (Hugging Face, Apache-2.0) is a 20 KB weight edit,
not a checkpoint: a unit direction `u` (5,120 float32 values) plus `edit.json`. Applied to
`Qwen/Qwen3.8-27B` (bf16 safetensors, pinned revision
`1d4bf0f2ff6012fd82039f2fa52739d0dd7c60c0`) it changes exactly one matrix,
`model.language_model.layers.63.mlp.down_proj.weight`, by `W' = W + u (uᵀ W)`, doubling
that layer's output component along `u` (cosine 0.995 with the lm_head row of `</think>`).
The reported effect is shorter thinking on open-ended generation with unchanged accuracy
on maths/code. Orvlet support means: the edited variant exists as a distinct local model
the Engine can list, load and generate from, with honest provenance. It is not a vendor
catalog entry, a download offer, or a default; nothing is fetched at runtime.

## Contract

- **Base is never mutated.** The edit is applied only to a copy. The writer refuses to run
  unless the source shard sha256 equals the value pinned in `edit.json`, and refuses an
  output path equal to (or inside) the base folder.
- **The third-party `apply.py` is never executed.** `scripts/apply-astra-stop-edit.py`
  reimplements the same pinned math with numpy: float64 accumulation, round-to-nearest-even
  back to bf16, and a byte-range patch of the one tensor inside a copy of the shard file,
  so the safetensors header and every other tensor stay byte-identical. Success for the
  bf16 artifact is exact: the edited shard sha256 must equal the model card's published
  `44ad2e65ea6f5eabf6399f6ddcb18fd156cb65a8a08030bec81df9f0807689af`.
- **Artifacts, all on the owner's model volume** (`$ORVLET_LOCAL_MODELS_DIR`, the
  root the owner's library folders already scan):
  1. `Qwen--Qwen3.8-27B-Astra-Stop` — the exact bf16 edit (hard-links to the base for all
     unchanged files; only shard 17 is new bytes). This is the canonical, hash-verified
     realisation of the upstream edit.
  2. `mlx-community--Qwen3.8-27B-4bit-Astra-Stop` and
     `mlx-community--Qwen3.8-27B-8bit-Astra-Stop` — the runnable MLX variants: copies of
     the matching mlx-community builds in which only the layer-63 `down_proj` triple
     (`weight`, `scales`, `biases`) is replaced by the affine (group 64, bit-width read
     from the base build's config) requantisation of the edited bf16 matrix. Every other
     tensor is byte-identical to the base MLX build; the `mtp.safetensors` sidecar is
     carried over unchanged. The edit is realised up to that one matrix's quantisation
     error, which each folder's card states with measured numbers: at 4-bit the
     requantisation noise exceeds the edit's 1.4% relative change (direction preserved,
     projection ratio ~1.97), at 8-bit the realised delta has cosine 0.87 with the ideal
     rank-1 delta (projection ratio ~1.99). The 8-bit pair is therefore the primary
     behavioral test; the 4-bit pair is the app-qualified build (row 2310).
- **Provenance in the folder.** Each variant folder carries a `README.md` model card
  (derived-from, edit source and revision, formula, hashes, Apache-2.0 with a statement of
  changes), `.orvlet-lineage.json` and `.orvlet-model-card.md` in the shapes defined by
  `specs/model-lineage-and-card-rows-2815-2816.md`, plus copies of `edit.json` and `u.npy`
  under `astra-stop-edit/` so the derivation is reproducible offline. The base model's own
  `LICENSE` stays in place (hard-linked). These metadata files are excluded from the model
  tree hash by the existing lineage rules.

## Catalog

No new catalog code and no parallel registry. The Engine owns discovery
(`specs/model-library-folders.md`, `specs/orvlet-engine.md`): folders under the configured
models directory and library folders that pass the existing MLX assessment are returned by
`listModels` and become selectable through the existing provider settings path. The MLX
variant is wired in solely by existing as a complete folder in that root; removing the
folder removes the model. The bf16 folder is a complete Transformers checkpoint for
external runtimes; whether the Engine lists unquantised MLX-loadable folders follows the
existing assessment unchanged.

## Verification

Behavioral, with the real Engine binary (`packages/desktop/resources/orvlet-engine/`),
one model loaded at a time, identical prompts and sampling settings for base and variant:

- the variant appears in `listModels`, loads, tokenises and generates;
- thinking-length A/B on the card's own demonstration task (SVG pelican on a bicycle) and
  a maths control: thinking-token counts and verbatim outputs recorded for both sides;
- the claim is directional, not exact: fewer thinking tokens on the open-ended task,
  coherent completions, no repetition loops. Token counts come from the Engine's usage
  accounting, split at `</think>` via `/tokenize` on the recorded text.

Weights-level checks (hash oracle, byte-identity outside the edited tensors, cosine of
`u` against the local lm_head `</think>` row, dequantised-delta direction) are recorded
in the receipt alongside the A/B outputs.

## Non-goals

No UI, no provider/settings change, no download path, no strength slider (the edit is
pinned at ×2; other strengths are reported harmful), no GGUF build, and no change to the
base Qwen3.8 qualification (rows 2014/2297/2310 receipts stand for the unedited builds).
