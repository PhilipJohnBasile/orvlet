# Context extension by RoPE scaling with a measured long-context check (row 2792)

Status: implemented in the local training worker (`packages/desktop/native/train-worker/orvlet_context_extend.py`).
Row text: "A model's context window can be extended with a chosen RoPE scaling method (linear, NTK-aware, YaRN), and the
result is accepted only after a needle-in-a-haystack and perplexity check at the new length, with both numbers
recorded in the model's card." Nothing here uses the network; weights are never rewritten.

## Methods (checked against mlx_lm 0.32.2, `mlx_lm/models/rope_utils.py::initialize_rope`)

| Method | `rope_scaling` written | mlx_lm implementation | `max_position_embeddings` written |
|---|---|---|---|
| `linear` | `{"rope_type":"linear","factor":F}` | `nn.RoPE(scale=1/F)` (position interpolation) | original x F |
| `ntk` | `{"rope_type":"dynamic","factor":F}` | `DynamicNTKScalingRoPE` (NTK-aware base rescale, applied when the sequence exceeds `max_position_embeddings`) | original (unchanged: the class reads it as the trained length) |
| `yarn` | `{"rope_type":"yarn","factor":F,"original_max_position_embeddings":O}` | `YarnRoPE` (ramped interpolation plus attention mscale) | original x F |

`ntk` is the dynamic NTK-aware variant, the only NTK-aware form mlx_lm implements; a static NTK base change is not offered.
For `ntk` the extended length is recorded as `orvlet_context_extension.extendedMaxPositions` instead.
A model family is supported only if its mlx_lm module routes rope construction through `initialize_rope`
(`family_supported(model_type)`); other families are refused rather than silently ignored. Existing non-null
`rope_scaling` / `rope_parameters` scaling in the source is refused (no stacking of scalings). When the source has
`text_config`, that block is edited. A `rope_parameters` block (transformers 5 layout) is kept in step.

## Building the candidate

`extend_checkpoint(src, dst, method, factor, link)` creates `dst` containing a rewritten `config.json` (every other key kept,
plus `orvlet_context_extension` = method, factor, original and extended lengths, tool version) and every other file of
`src` as a symlink (default) or hard link (`link="hardlink"`, refused across volumes). Weights are never copied or modified.
`factor` must be > 1. Existing `dst` is never overwritten.

## Measured check at the new length

`evaluate(model_dir, text, length, depths, seeds)` loads the checkpoint with mlx_lm and reports:

- Perplexity: next-token perplexity of one window of exactly `length` tokens of the supplied text (loss accumulated in
  chunks so logits for the whole window never exist at once), plus the tail perplexity of positions beyond the source's
  original window. The text must contain at least `length` tokens or the check is refused.
- Needle in a haystack: for every depth fraction (default 0, 0.25, 0.5, 0.75, 1.0) and every seed, a prompt of at most
  `length` tokens is built from sentence-aligned filler taken from the text, with the sentence
  "The secret passkey for vault N is CODE." (N, CODE seeded) inserted at that depth, followed by the question. Greedy
  decoding generates up to 12 tokens; the trial passes when CODE appears in the answer. Same seed, same prompts.
- The baseline is the unextended source evaluated on the same text, length, depths and seeds.

## Accept / refuse rule

The user supplies thresholds: `minNeedleAccuracy` (fraction of passing trials, required) and at least one of
`maxPerplexity` (absolute) or `maxPerplexityRatio` (extended / baseline perplexity at the same length). The candidate is
accepted only when every supplied threshold holds. No default threshold exists; missing thresholds are refused.
Accepted: the card is written to `dst/context_extension_card.json` and a summary is merged into `config.json`.
Refused: `dst` is deleted (links and config only) and the card, with `accepted:false` and the failing reasons, is written
to the sibling `<dst>.context-extension-card.json`. The card holds method, factor, lengths, thresholds, extended and
baseline perplexity (overall and tail), needle accuracy overall and per depth, seeds, token counts and the mlx_lm version.

## Limits

A 0.6B model may fail the needle check at long length; failing is a valid, recorded outcome. Perplexity on prose does not
prove task quality. Fine-tuning at the new length is outside this row. Only mlx_lm checkpoints are covered; GGUF
conversion of the extended config is not.
