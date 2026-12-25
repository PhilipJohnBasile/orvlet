# Difficulty banding of training data by a verifier

Row 2798. Pure TypeScript in `packages/shared/src/train-and-export/difficultyBandingRow2798.ts`, plus a local
scorer `packages/desktop/native/train-worker/orvlet_difficulty_band.py`. No network, no hosted model.

## Vocabulary

A verifier is a command that reads one JSON object on stdin (`prompt`, `completion`, `expected`, `id`) and exits 0 for
pass, non-zero for fail (a crash or timeout counts as a fail and is tallied as an error). It is the same kind of
verifier that rows 2796 and 2797 audit.
The scorer samples `k` completions per training prompt from a local MLX model (temperature sampling), runs the
verifier on each, and records `passes` out of `attempts`. The pass rate is `passes / attempts`.

## Banding

- `easy`: pass rate >= `easyMin` (default 0.8). `hard`: pass rate <= `hardMax` (default 0.3). Otherwise `medium`.
- Both thresholds are user-settable. They must satisfy 0 <= hardMax < easyMin <= 1; otherwise the call throws.
- A sample with zero attempts has no pass rate; it is listed as `unscored`, in no band, and never trained on.
- `selectBand(rows, scores, bands)` returns the rows whose band is in the requested set, in the original order.
  `hard` rows include pass rate 0 (the model never solved them). The user decides whether that is wanted by choosing
  `hardMax`; the report states how many hard rows have pass rate exactly 0.

## Verifier audit gate

When the caller supplies a `VerifierAuditReport` (row 2796), `bandSamples` refuses with `VerifierRefusedError` unless
the report is `usable` (false-positive rate within the user's limit, enough good and bad gold samples, few errors).
When no audit is supplied the report records `verifierAudit: null` so the UI can say the verifier is unaudited. The
module never runs the audit itself.

## Report

`DifficultyBandReportSchema` (zod): thresholds, `k`, sample count, per-band sizes and pass-rate means, hard rows with
pass rate zero, unscored count, the verifier audit summary or null, and an optional `heldOut` list that compares
training runs (full set vs hard band): train size, held-out score before and after, and the delta. `parseDifficultyBandReport`
validates untrusted input. The held-out numbers come from a measured run; the module only records them. A negative or
zero delta is reported as is.

## Training recipe used by the real run

Targets are the model's own first verified completion for each row (`passingCompletion`), so the model's answer format is
kept. A hard row whose k attempts all failed has no verified target and cannot be trained on by this recipe; the run reports
that count (`hardWithoutTarget`). Attempt notes: bare-answer SFT on about 100 rows memorised the answers and dropped
held-out accuracy from 0.85 to near 0 in two attempts; those results are not used as evidence for banding.

## Scorer and limits

`orvlet_difficulty_band.py` loads the model with mlx-lm, samples with a seeded sampler, and writes
`{id, attempts, passes}` rows as JSON. Verifier commands run with a timeout and no shell. Limits: a small k gives noisy
pass rates; the band is only as trustworthy as the verifier; banding by a 0.6B model's pass rate measures difficulty
for that model, not for any other.

## Verification

`tests/difficulty-banding.row2798.test.ts` (thresholds, boundaries, refusal, selection, schema round trip),
`packages/desktop/native/train-worker/tests/test_difficulty_band_row2798.py` (unittest on a tiny fixture with a fake
generator), and a real run on Qwen3-0.6B bf16 over an arithmetic fixture
(`tests/run_difficulty_band_real_row2798.py`), with receipts under `docs/parity-workstreams/receipts/n5-20261031/2798/`.
