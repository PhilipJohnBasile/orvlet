# Measured quantization choice (row 2615)

Extends the rule-based advice of `specs/model-quantization-recommendation-row1241.md` with numbers measured on this Mac.
For a downloaded model family the available MLX quantizations are loaded one at a time by the qualification runner
(`scripts/qualify-local-models-row1594.ts`, mlx-lm lane) which records, per checkpoint, streamed decode tokens per second,
the versioned four-prompt coding check and the weight size. `scripts/generate-measured-quant-choice-row2615.ts` turns those
receipts into `measuredQuantChoiceData.ts`; nothing is estimated.

`recommendMeasuredQuant` (`packages/shared/src/measured-quant-choice.ts`) picks the fastest quantization whose coding result
is within one check of the best measured one; speeds within 2 % go to the smaller download; with fewer than two measured runs
it recommends nothing. Model details shows `MeasuredQuantChoice`: the table (quantization, decode tok/s, coding x of y, size),
the recommendation with its reason, the chip, RAM and date, and what was not measured. Families with no recorded measurement
show nothing.

## Executed
See `docs/parity-workstreams/receipts/p8-blocked-20261030/row2615/README.md`.
## Not run
- Long-context or full-benchmark quality; the coding check is four short prompts.
