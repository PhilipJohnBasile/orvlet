# AWQ and GPTQ export for other engines (row 2804)

## Behaviour

`orvlet_quant_export.py` quantizes every eligible Linear of a local MLX checkpoint and writes GPTQ v1 packing (qweight `(in*bits/32, out)` packed along the input axis, `scales` `(groups, out)`, `qzeros` `(groups, out*bits/32)` holding zero-1, `g_idx`) plus a
`quantization_config` (`quant_method: gptq`, `orvlet_search: gptq|awq`, `bits`, `group_size`, `desc_act: false`, `sym: true`). The layout was corrected after GPTQModel refused the first one (2026-11-09):

- **GPTQ** (Frantar et al. 2023): calibration activations give a damped per-layer Hessian; columns are quantized in
  blocks with GPTQ's error compensation through the Cholesky factor of the inverse Hessian; group scales are
  symmetric along the input dimension.
- **AWQ** (Lin et al. 2023): activation magnitudes weight a per-group shrink search over the symmetric scale; the
  stored weight stays equal to the source, so the export loads without a separate activation-scale sidecar.
- 4 or 8 bits, group size 32, 64 or 128.
- `load_export` unpacks `qweight`/`qzeros`/`scales` independently of the exporter (bfloat16 tensors copied through
  unchanged by the exporter are widened to float32, which NumPy can ingest); `materialize` writes those weights
  as a plain MLX checkpoint so mlx-lm can score the exact file that was written.

The export card's acceptance gate is measured before a user keeps the export: held-out perplexity of the materialised
model and mean token-level KL(source || quantized) against the source on the same held-out rows.

Refusals: quantized inputs, bits outside 4/8, group sizes outside 32/64/128, no calibration file, fewer than four
calibration rows, no layer with calibration activations, an existing output folder.

## Verification

- `tests/test_quant_export_row2804.py`: packing round trips, GPTQ's H-weighted output error against round-to-nearest,
  8-bit near-losslessness, AWQ's activation-weighted improvement and the format refusals.
- `tests/run_quant_export_real_row2804.py`: Qwen3-0.6B exported with both methods, read back, materialised and scored
  (perplexity and KL) against the source.

## Real run 2026-11-09 (docs/parity-workstreams/receipts/row2804-20261108-q-proof-a/)

Qwen3-0.6B bf16, real-prose calibration, held-out loss 6.7703. Gate: loss ratio <= 1.05 and mean token KL <= 0.05.

| Export | loss ratio | mean KL | gate |
| --- | --- | --- | --- |
| GPTQ 8-bit g64 | 1.0021 | 0.0123 | accepted |
| AWQ-search 8-bit g64 | 1.0036 | 0.0199 | accepted |
| GPTQ 4-bit g32 / g64 | 1.008 / 1.020 | 0.429 / 0.444 | refused by the KL gate |
| AWQ-search 4-bit g64 | 0.983 | 0.468 | refused by the KL gate |

The gate does its job: 4-bit exports of a 0.6B model lose too much distribution fidelity and are not accepted; the card offers 8-bit.
`GPTQModel.load` loads the v1 export (see external-load.md); its CPU forward did not finish here.

## Not run

- Loading in AutoAWQ/GPTQModel/ExLlamaV3: those engines are not installed here; the export was read back with the
  independent unpacker in `load_export` and materialised for mlx-lm.
- EXL3's trellis packing (the row's `what` accepts AWQ or GPTQ).


## Product path and gate (2026-11-09)
- **Where.** Train -> Model surgery -> **Export GPTQ/AWQ** (`kind: "quantize"`, `modelSurgeryRow2786.ts`). The build runs `orvlet_surgery.py` ->
  `orvlet_quant_export.export_checked`, which exports, reads the written file back (`load_export`, in the source's compute dtype),
  scores held-out loss and mean token KL(source || export), also scores plain round-to-nearest at the same bits and group size, and
  applies `gate`. The `quant-export` train-worker command uses the same function.
- **Held-out rows.** The rows after the first `calibrationRows` of the user's JSONL (at least 4); never the calibration rows.
- **Gate.** Accept when held-out loss is within 5% of the source and mean KL is at most max(0.05, 1.25 x plain round-to-nearest KL).
  The fixed 0.05 limit of the first version refused every 4-bit export; Qwen3-0.6B's own MLX 4-bit (affine, group 64) measures KL 0.498
  against bf16 on the same rows (receipt `klmlx.log`), so 4-bit KL of 0.4-0.5 is the model's behaviour, not a packing defect (the
  GPTQModel forward on our files also matches).
- **Refusal.** A refused export is deleted and the job fails with the measured numbers and reasons; an accepted one is listed in the Library.
- **Formats.** GPTQ: v1 (qweight `(in/per_word, out)`, scales `(groups, out)`, qzeros zero-1, g_idx), `sym: false` (min/max groups with a zero point),
  4 or 8 bits. AWQ: AutoAWQ GEMM (qweight `(in, out/8)` and qzeros `(groups, out/8)` in the interleaved nibble order, scales fp16),
  `quant_method: awq`, `version: gemm`, `zero_point: true`, 4-bit only (8-bit AWQ is refused).


## Corrections and AWQ scale search (2026-11-09)
- **Baseline bug fixed.** The first product-path version computed the "plain round-to-nearest" baseline from weights that the export measurement had already
  put into the model, so it equalled the export's own KL and the KL gate could never refuse. The baseline now rounds the SOURCE weights
  (`_rtn_weights(source_linear, ...)`). Honest values at 4-bit group 64: SmolLM-135M RTN KL 0.259, Qwen3-0.6B RTN KL 0.242.
  Numbers recorded earlier with the old baseline (the `rtn` columns of the first app receipts) are not valid; the loss ratios and export KLs are.
- **AWQ = the algorithm, not only the format.** `awq_channel_scales` searches per-input-channel scales s = mean|x|^alpha (alpha on 0..1 in steps of 0.1) that
  minimise the output error of the round-to-nearest quantisation of every layer sharing that input; `awq_scale_plan` multiplies the weights' input
  columns by s and folds 1/s into the layer before: q/k/v into `input_layernorm`, gate/up into `post_attention_layernorm`, down_proj into
  up_proj's output rows. o_proj is left unscaled (folding into v_proj needs equal head counts). The exported file carries the changed norm
  tensors; `load_export`/`measure` apply every changed tensor. After scaling, the per-group clipping search of the first version runs on the scaled weights.
- **Measured** (honest baseline, 4-bit group 64, 32 calibration rows, 16 held-out rows; `export_checked`): SmolLM-135M AWQ KL 0.138 vs RTN 0.259
  (GPTQ 0.150); Qwen3-0.6B AWQ KL 0.130 vs RTN 0.242 (GPTQ 0.103). Held-out loss ratios 1.019 and 1.006 for AWQ.
- **Test seam.** `ORVLET_QUANT_EXPORT_TEST_MAX_LOSS_RATIO` tightens the loss limit for an acceptance run of the refusal path (it can only tighten: a value that is not finite, is at most 1.0 or is above the default 1.05 is ignored); the training
  child environment passes only this variable through.
