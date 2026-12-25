# Short prefill exactness (row 2155)

Ledger row 2155 (Kapitsa): *prefill passes of 128 tokens or fewer give bit-identical logits however
they are split, so a cached-turn follow-up stays identical to a single cold prefill.*

## What the row needs

A follow-up turn whose **unprefilled part** is at most 128 tokens must produce the same answer, and
the same first-token logits, as if the whole conversation had been prefilled in one cold pass. The
engine splits prefill in fixed-position chunks (`fixed-boundary-v4`); a short follow-up is a chunk of
its own, and rows 2181/2142 want to shape that chunk differently (a batched verify pass, a
read-ahead warm). Those shapes are only admissible when the split does not move the numbers.

## Rule

`NativeShortPrefillExactness` (engine, no behaviour of its own):

- `maximumTokens = 128`: the largest prefill pass whose logits must not depend on its split.
- `admits(tokens:split:)`: a split is admissible when the pass is 1…128 tokens, every piece is at
  least one token, the pieces sum to the pass, and there are at most 128 pieces. Nothing else is
  admitted; a longer pass keeps the schedule it already had.
- `canonicalSplits(tokens:)`: the splits the engine's own tests compare — one piece, halves, the
  halves split again, quarters, and (for 8 tokens or fewer) every token on its own.

The engine does not choose a split by itself. It records the property so the paths that do — the
short cached follow-up's verify pass (row 2181), the draft read-ahead (row 2142) — can check it
before they rely on it, and so a regression in the pinned runtime's kernels is caught by a test
instead of by a changed answer.

## Why it holds (and what is being asserted)

Attention and the projections reduce over the key/hidden axis for every row independently: a token's
row is a function of that row's inputs and the keys/values of all positions up to it, and MLX's
matmul/metal kernels accumulate over that axis in a fixed order that does not depend on how many rows
the forward carries. Therefore the last row of an `n`-token forward equals the last row of a
`1`-token forward taken after the other `n-1` tokens were appended, and a pass split as `a + b` gives
the same rows as `a+b` in one forward. The row is proved, not assumed: the test below compares raw
logit bytes.

## Acceptance

`Tests/OrvletEngineTests/NativeShortPrefillExactnessRow2155Tests.swift`

1. Admission table without weights: 128 and smaller passes admit every canonical split; 129 tokens,
   an empty piece, a piece that does not sum to the pass, and more than 128 pieces are refused.
2. With `ORVLET_ENGINE_TEST_MODEL_HOME` and Qwen3-0.6B-4bit (local, never downloaded): a 164-token
   prompt (64-token cached prefix + a 100-token pass) gives
   - a single cold 164-token forward,
   - a 64-token prefix forward followed by the 100-token pass as `[100]`, `[50, 50]`,
     `[25, 25, 25, 25]`, `[64, 36]`, `[33, 33, 34]`, `[99, 1]`, `[1, 99]` and ten 10-token pieces,

   and every pair of final rows is byte-identical (`asData`), with the top-1 token equal and the
   maximum absolute difference exactly 0.

## Executed (2026-10-30, Apple M5 Max, Qwen3-0.6B-4bit)

Before the pad, the pinned runtime moved the row for every piece of 32 rows or fewer (measured
maximum absolute difference against the 164-token cold row):

| Pass split | Max abs diff | Exact |
| --- | --- | --- |
| `[100]`, `[64, 36]`, `[50, 50]` | 0 | yes |
| `[33, 67]`, `[67, 33]`, `[34, 33, 33]`, `[33, 33, 34]` | 0 | yes |
| `[32, 68]`, `[68, 32]`, `[99, 1]`, `[70, 30]` | 0.125 … 0.156 | no |
| `[40, 30, 30]`, `[48, 26, 26]`, `[20] × 5` | 0.125 … 0.22 | no |

`NativeShortPrefillPad` pads a piece below 33 rows to 33 with its own last token and trims the padded
key/value positions again. With it, all eight acceptance splits returned the **same SHA-256 over the
final float16 row** (`c5cba238…8a56`) as the cold forward, same greedy token (198): the row is
bit-identical however the 100-token pass is split.

Commands: `node packages/desktop/scripts/run-orvlet-engine-swift.mjs build --build-tests`;
`... test --skip-build --filter NativeShortPrefillExactnessRow2155Tests` (3 tests, all passed) with
`ORVLET_ENGINE_TEST_MODEL_HOME=~`.

## Limits

- The property is asserted for the loaded model's prefill forwards at 128 tokens or fewer. It is not
  claimed for passes above 128 (the fixed schedule is used there), nor across a **change of the
  reuse key, cache mode, adapter or runtime identity** — those already owe a cold prefill.
- Quantized-KV, paged and hybrid caches are outside the claim: their prefill carries recurrent state
  that is not row-independent.
- The proof is on Qwen3-0.6B-4bit, the smallest local Qwen3 checkpoint; the row names no model.
