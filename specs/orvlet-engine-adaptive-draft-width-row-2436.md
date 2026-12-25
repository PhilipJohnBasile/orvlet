# Orvlet Engine: per-round draft width from measured acceptance (row 2436)

Scope: the MTP chain's `MTPRoundDepthPolicy` (repository-local mlx-swift-lm patch), DFlash 2's
`NativeDFlashDepthPolicy`, DSpark's `NativeDSparkAdaptiveDepth`, the width receipt
(`NativeDraftWidthSink`, `LocalDraftUsage.draftWidths`), and their test suites. The verified
tokens are unchanged in every route: only how many proposals a round verifies changes.

## Acceptance (row 2436)

> MTP, DFlash2 and DSpark speculation pick each round's draft width from measured acceptance,
> treating the bundle's depth as a starting point and never below the speed of ordinary decoding,
> with a receipt of the widths used.

## Decision rule

Every route keeps a decayed count of how often each proposal position was verified and accepted
over a prior (per request), and compares the expected tokens per round against a measured cost:

- **MTP** (`MTPRoundDepthPolicy`, row 2310, extended here): `score(d) = (1 + Σ_{i≤d} Π_{j≤i} p_j)
  / (base + (d+1)·rowCost + d·draftCost)`. The configured `mtpDepth` is the ceiling and the warmup
  / periodic exploration depth. `minDepth` is now 0: a zero result takes the iterator's existing
  single-token step, so a request with no usable acceptance decodes at ordinary speed. The first
  measured round (including a plain one) re-derives `base`.
- **DFlash 2** (`NativeDFlashDepthPolicy`, row 2614): the same decision with the measured verify-row
  cost table, 0 to `blockSize - 1`; already allowed plain rounds and re-probed every 8. Row 2436
  enables it for a hybrid Gated-DeltaNet target (`recurrentLayers` non-empty), not only dense Llama,
  because those verify rows also cost a GDN step.
- **DSpark** (`NativeDSparkAdaptiveDepth`): the bundle's confidence head gives cumulative survival
  and the package's measured step-rate profile gives `SPS(batch)`. The policy converts survival to
  conditionals, multiplies each by the measured correction `acceptance(position) / prior`, and
  picks `d = argmax (1 + Σ survival)·SPS(d+1)`. `d = 0` is a plain round; after eight plain rounds
  it probes width 1 so a recovered draft is noticed. The bundle's block size is the ceiling.

`ORVLET_MTP_FIXED_DEPTH=1`, `ORVLET_DFLASH_FIXED_DEPTH=1` and `ORVLET_DSPARK_FIXED_DEPTH=1` restore
the fixed-width comparators for an A/B measurement.

## Width receipt

Every route records each started round's verified width (0 is a plain round). The completion
reports `usage.speculative_decoding.draft_widths` as a histogram, and DSpark's existing
`scheduled_length_histogram` stays in its statistics. Counts only; no token ids or text.

## Tests

- `NativeAdaptiveDraftWidthRow2436Tests`: the DSpark policy walks from a confident width to a plain
  round under zero measured acceptance, keeps a paying width under full acceptance, never widens
  past the bundle, and re-probes after the interval; the MTP policy chooses 0 when drafted widths
  do not pay and the configured depth when they do; the width sink counts plain rounds.
- `NativeAdaptiveDraftWidthRealRow2436Tests`: real-weight MTP (Qwen3.8-27B-MTP), DFlash 2
  (Qwen3.8-27B + z-lab DFlash2) and DSpark (Qwen3-8B + Qwen3-8B-DSpark) each compare the adaptive
  route against a fixed/plain arm: greedy-token identity, the width histogram used, and decode rate.

## Executed

M5 Max, 2026-11-02, external-drive weights, `lane.sh gpu w53`:

| route | pair | adaptive | fixed comparator | plain | tokens equal | widths used |
|---|---|---|---|---|---|---|
| MTP | Qwen3.8-27B-4bit + its `mtp.safetensors`, depth 3 | 29.57 tok/s | - | 27.35 tok/s | yes | `{1:3, 2:39, 3:5}` |
| DFlash 2 | Qwen3.8-27B-4bit + z-lab Qwen3.8-27B-DFlash2 | 28.91 tok/s | 41.52 tok/s | 20.35 tok/s | yes | `{1:2, 2:23, 3:15}` |
| DSpark | Qwen3-8B-4bit + Qwen3-8B-DSpark (block 7) | 58.41 tok/s | 62.71 tok/s | 56.77 tok/s | yes | `{0:2, 1:1, 2:19, 3:1, 4:19, 5:1, 6:9, 7:2}` |

Each arm used a 128- or 256-token greedy answer after a warm-up request; the fixed comparator is
the bundle's configured depth for MTP/DFlash and the confidence schedule for DSpark, and `plain`
is the same target decoded without speculation. The adaptive route was at or above ordinary
decoding in all three measurements and token-identical to both comparators. The fixed DFlash depth
and the fixed DSpark schedule were faster than the adaptive policy on these short prompt-relative
answers; the adaptive policy pays for measuring first and learns slowly across 128 tokens.
Policy suites: `NativeAdaptiveDraftWidthRow2436Tests` 6/6; the existing `NativeDSparkTests`,
`NativeDFlashDepthPolicyTests`, `NativeMTPHybridRewindRow504Tests`,
`NativeMTPSeededSequentialRow504Tests` and `NativeMTPVerificationRow1114Tests` all pass.
Details in `docs/parity-workstreams/receipts/w53-20261030/2436/`.

## Not run

- Multi-row batch verification (`MLXDecodeBatchModel`) keeps one shared verify width by design and
  does not adapt per stream; a batched request therefore reports fixed widths.
- DSpark's adaptive rule is exercised on the Qwen3-8B package; the paper's multi-request scheduler
  for continuous batching keeps its confidence schedule.
