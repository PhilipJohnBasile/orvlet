# Opt-in float16 attention and feed-forward compute for image models (row 2631)

A companion to [`orvlet-engine-images.md`](orvlet-engine-images.md). Off by default.

## Behavior

- Per-run request field `compute_precision`: `default` (absent) or `float16_attention_ffn`. Panel field
  `computePrecision`; optional `comparePrecision` (`compare_precision` on the engine route). Both are
  runtime-validated (`engine-images.ts`; `ImageGenerationRequest`); `compare_precision` requires
  `float16_attention_ffn`. Unknown values are refused with 400, never dropped.
- Only the linear layers inside attention and feed-forward blocks switch (`ComputeLinear`): SD 1.x/2.x
  `DiffusionAttention` and GEGLU, FLUX.1 and FLUX.2 Klein joint/single attention and feed-forward.
  Convolutions, norms, embeddings, modulation, the text encoders, the scheduler and the VAE keep the
  model's own precision. A switched layer casts its input to float16, multiplies with a cached float16
  copy of its weights and returns the input's dtype, so the residual stream is unchanged in type.
- The mode is applied for one request and always reset to the default afterwards (cancel or error too).
- Memory: families whose weights are not float16 (FLUX.1, Klein: bfloat16) hold a float16 copy of the
  attention/feed-forward weights during the run; the engine reserves the model's weight size extra
  and refuses with the usual resource error when it does not fit. Stable Diffusion loads float16
  weights already, so the option changes nothing there; the metadata says so (`changes_numerics` false).

## Run metadata

The image response gains `compute_precision`: `mode`, `base_dtype`, `compute_dtype`, `layers`,
`layers_changed`, `changes_numerics`, `seconds` (first image with the option on) and, with the
comparison, `reference`: `seconds` of the default-precision run of the same seed, `speedup`,
`psnr_db` (null when identical), `max_abs`, `mean_abs`, `identical`. The comparison generates the
first image twice (default first, then float16) and costs one extra generation; later images of the
request only run with the option. The Images panel shows the sentence and Main keeps it on the
gallery entry for the session. Timings include first-run kernel warm-up unless the model was warm.

## Verification

- `ImageComputePrecisionRow2631Tests`: request parsing, tiny synthetic float32/bfloat16/float16 modules
  (only attention/feed-forward layers switch; default is bit-identical after reset), pixel difference
  math, report JSON; plus an env-gated real-model default-versus-float16 same-seed run.
- Real model and app receipts: `docs/parity-workstreams/receipts/n5-20261031/2631/`.
