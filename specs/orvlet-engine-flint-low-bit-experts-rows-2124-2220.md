# Flint 2- and 3-bit routed experts (ledger rows 2124, 2220)

`FlintExpertRequantizer` (Sources/OrvletEngine/FlintExpertRequantizer.swift) dequantizes the stacked routed-expert
tensors (`*.mlp.switch_mlp.*.weight`) of a published Flint INT4 build and quantizes them again at 2 or 3 bits with
`FlintMSEGroupQuantizer` (group 64). All other tensors are copied unchanged. The new config records
`mlx_export.routed_expert_bits` and a per-module `quantization` entry for each requantized module; the checksum
manifest is not carried over. `NativeFlintConfiguration` accepts 2-, 3- or 4-bit routed experts (never wider than the
projections); the loader already reads each module's width from its tensors (row 2170).

## Cause of the 2026-10-26 quality failure (found 2026-11-08)
The requantizer used MLX's `quantized`, which snaps each group's grid to its extreme edge, flips `scale` negative on
~50 % of groups (`|w_max| >= |w_min|`), and pins `0.0` onto the grid (`q0 = round(edge / scale); scale = edge / q0`).
Flint's INT4 build uses an unconstrained MSE scale rule (`mlx_export.scale_rule: mse`), so MLX's zero-pinned edge grid
differs: re-quantizing even 4-to-4 with MLX shifted every weight by about a quarter step (measured on real layer 10 and
layer 46 `down_proj`: mean relative L1 error 8.4 % / RMS 8.2 % for 4-to-4 with MLX versus 0.0 % with the MSE refit; at
3-bit, RMS 18.6 % with MLX versus 14.9 % with the MSE refit; at 2-bit, RMS 38.4 % versus 31.6 %). `FlintMSEGroupQuantizer`
initializes with the exact full-range affine endpoint baseline, searches a range shrink factor per group, refits scale
and bias by least squares from the assigned codes with a positive-covariance and `1e-30` scale-floor guard (preserving
the 3,014 real Flint groups whose scale falls below `1e-12`, down to `5.66e-16` in layer 48 `up_proj`, and preventing
division-by-zero NaN poisoning), keeps the lowest finite squared error, and packs MLX's LSB-first UInt32 layout (checked
against `dequantized` for 2, 3, 4, 5 and 8 bits). `FlintExpertRequantizer` dequantizes source expert weights in `float32`
before MSE fitting, stores scales and biases in the source scales/biases dtype, skips carrying forward a prior
`flint-requantized.json` when chaining conversions, and writes every shard with a 16-byte-aligned space-padded
safetensors header and tensors ordered by descending element byte width (`8 -> 4 -> 2 -> 1`, then key ascending) so
Orvlet's alignment-aware mmap loader maps every tensor zero-copy (`0` copied bytes instead of the `11.58 GB` copied when
`MLX.save` wrote unpadded headers with 4-byte `U32` expert tensors).

## Executed
- `NativeFlintLowBitExpertsRows2124And2220Tests` structure tests, 5 passed: small Flint with 2- and 3-bit experts loads,
  other modules stay 4-bit, logits equal the dequantized-float form within 2 %; folder requantization; refused widths.
- Real flint-int4 requantized to 3-bit (141 tensors, 17,837,739,551 bytes, 43 s), loaded, peak 18.35 GB.
  Quality: FAILED. Teacher-forced agreement with rec's greedy tokens 0/240 (INT4 baseline 236/240), perplexity on the
  fixed audit text about 1e6 (INT4 30.3). MSE-clipped and unclipped ranges both fail; with clipping even a 4-to-4 pass
  broke the model, so Flint's outlier weights are sensitive. Files verified correct (every non-expert tensor identical,
  expert dequantization error as expected). This October measurement predates the November scale-rule fix.
- 2026-11-08 real flint-int4 requantized to 3-bit with `FlintMSEGroupQuantizer` (141 tensors, 17,837,739,995 bytes,
  279 s) and measured on this Mac: teacher-forced agreement 222/240 (was 0/240; INT4 236/240), audit-text perplexity
  33.98 (was ~1e6; INT4 30.3), peak 18.59 GB, 15.6 tok/s decode (receipt
  `row2124-20261105-p8-build/flint-3bit-measurement.json`). 3-bit is a reduced-quality variant.
- 2026-12-11 real flint-int4 requantized to 2-bit and 3-bit on M5 Max 128 GB (receipt
  `2124-flint-lowbit-20261211/`): 2-bit 13,106,564,363 bytes, peak 13.86 GB, agreement 208/240, audit perplexity 41.93
  (INT4 233/240, 31.48); 3-bit 17,837,739,835 bytes, peak 18.54 GB, agreement 222/240, audit perplexity 33.98.

## Library label
The model library marks a requantized build as a reduced-quality variant. `ModelDiscovery.folderEntry` reads
`mlx_export.routed_expert_bits` and sets `EngineCatalogEntry.reducedQuality` to true when the expert width is below the
projections' declared width (`quantization.bits ?? 4`) and to false when it matches; folders without that field carry no
value. The shared model schema carries `reducedQuality`, and the installed-model row renders a "Reduced quality" badge
(data-testid `model-library-reduced-quality`) next to the quantization. The structure test
`theLibraryMarksLowBitExpertBuildsReducedQuality` covers 2, 3 and 4 bits.

## Not run
- Any M1 Pro or 16 GB Mac (row 2124 needs 40 tok/s there), the unsloth GGUF-derived build, the 32 GB Mac peak check,
  the 4.62 audit-text perplexity (that text is not published).

## Runtime contract clarification

The packed operator contract also covers batched routed experts with distinct signed and offset distributions. For each group, the MSE-fit grid must achieve squared error at most that of rounding onto the full-range affine grid. Both MLX dequantization and transposed quantized matmul must interpret the same codes, scales, expert axis and last-axis groups.

On the deterministic two-expert fixture, the legacy edge grid produced maximum weight errors of 0.05620 at 2 bits and 0.03010 at 3 bits. Its maximum projection errors against float32 were 0.69764 and 0.49278 respectively. The regression limits for the refit are 0.00025 on these near-grid weights and 0.01 on their projections. Real expert weights have a separate per-group squared-error bound based on their actual range.

For the first two experts, 32 output rows and 256 input columns of layer 10's published Flint INT4 down projection, the relative RMS projection errors against the decoded float32 weights were 0.29268 at 2 bits and 0.14656 at 3 bits. Both widths satisfied the squared-error bound in every sampled group. These measurements cover the tensor slice. The full-checkpoint perplexity measurement above is from November 8.
