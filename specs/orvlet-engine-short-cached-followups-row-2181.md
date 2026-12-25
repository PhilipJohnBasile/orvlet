# Short cached follow-ups read through the small-batch verify path (row 2181)

Ledger row 2181 (Kapitsa, from the gap audit): *on an M5 Max with a 16K cached Qwen3.6-35B-A3B prompt,
a 100-token follow-up reaches first token at least 15% sooner than the standard prefill path with
logits within the engine's noise floor.*

## What the row needs

After a long cached prompt, the next turn's unprefilled part is often a single short chunk (a user
message, a tool result). The standard path forwards that pass in one piece and evaluates the
language-model head over **every** row of it: 100 rows × vocabulary. Only the last row's logits are
ever sampled. The MTP round already forwards a batch of candidate tokens and reads the last row; the
same shape is what a short follow-up needs.

## Rule

`NativeShortFollowUpVerify` (engine):

- The follow-up's unprefilled pass is `remaining` from the kept boundary's own schedule. When it is a
  single piece of 34…128 tokens, the cache is trimmable, and `NativeShortPrefillExactness` admits
  `[count − 1, 1]`, the boundary forwards that tail as **one batched piece plus a one-row piece**:
  - the `count − 1` rows are appended to the cache and evaluated with `asyncEval`; their logits are
    never evaluated, so the head does not run over them;
  - the last token is a 1-row forward, padded to the shape-stable floor (33 rows) and trimmed back
    (row 2155), so its row is bit-identical to the single-piece forward's last row.
- The kept boundary records the schedule actually forwarded (`NativePromptSchedule.extended(at:by:)`:
  the prefix's own chunks plus `[count − 1, 1]`), so the next turn reuses exactly the shapes this
  turn built.
- `ORVLET_ENGINE_SHORT_VERIFY=1` turns it on; `NativeShortFollowUpVerify.enabled` is the same switch
  for tests. **It is off by default** because the measurement below shows the shape is slower on this
  engine. Everything outside the admission (long passes, multi-chunk passes, hybrid caches, the
  switch off) keeps the schedule it already had.

## Why the numbers do not move

Row 2155 measured that a prefill piece of 33 rows or more reproduces the reference row bit for bit,
and that padding a smaller piece to 33 rows and trimming it does too. `[count − 1, 1]` therefore
yields the same final row as `[count]`; the test compares raw bytes, not a tolerance.

## Acceptance

`Tests/OrvletEngineTests/NativeShortFollowUpVerifyRow2181Tests.swift`

1. Admission without weights: 100 → `[99, 1]`, 128 → `[127, 1]`; 33, 129, a multi-piece pass, the
   switch off and a non-trimmable cache keep the ordinary schedule.
2. With `ORVLET_ENGINE_TEST_MODEL_HOME` and Qwen3-0.6B-4bit (local): a 16,384-token cached prompt and
   a 100-token follow-up. Both shapes are measured after the 16K prefill is evaluated, three times
   each, alternating; the verify shape must return the **same row bytes** (and the same greedy
   token), and its latency is recorded. The 15% claim is measured, not asserted, because it fails
   here (see below).

## Executed (2026-10-30, Apple M5 Max, Qwen3-0.6B-4bit, 16,384-token cached prompt, 100-token pass)

| Shape | First token |
| --- | --- |
| one 100-row pass (standard) | 59.9 ms |
| 99 rows + 1 row padded to 33 (verify) | 113.0 ms |
| ratio | **1.885** (88% slower) |

Same raw float16 row bytes and same greedy token in both shapes (the exactness of row 2155 holds).

The per-shape cost model, measured separately: a forward that touches the 16K cache pays a fixed
~19 ms before its first row (a lone 1-row forward costs 19.3 ms), and the split pays it twice; a piece
of 33 rows costs 66 ms by itself on this runtime (small-M quantized matmuls). The 67 language-model
head rows the split saves are worth less than the second key/value pass it adds. At 512-, 2,048- and
8,192-token caches the split was slower as well (24.5 vs 14.4 ms, 27.9 vs 17.2 ms, 44.5 vs 33.4 ms).

So the row's mechanism exists, is exact, and is **not** the 15% win Kapitsa measures: their small-batch
verify path is a kernel (qmms.metal) that computes only the bonus row's head **inside** the same
forward, without a second key/value pass. This engine cannot express that without a forward that
exposes the final hidden state per row (the pinned `LanguageModel` API returns logits only) or a
model-owned fused head kernel.

## Limits

- **The row's speed claim is unmet** (see Executed): the shape is slower on this runtime, so it ships
  off by default. The missing piece is named above (a fused last-row head inside one forward).
- The row's model, **Qwen3.6-35B-A3B**, is not on this Mac (`~/.cache/huggingface/hub/models--Youssofal--Qwen3.6-35B-A3B-MTPLX-Optimized-Speed`
  holds only `config.json`). The proof runs the same mechanism on Qwen3-0.6B-4bit at the row's 16K
  cache and 100-token pass, and the receipt names the missing run.
- A pass of 33 tokens or fewer keeps one piece: two padded forwards would be slower than one.
- Hybrid caches are excluded (their recurrent state cannot be trimmed).
- The head's share of first-token latency grows with the ratio of vocabulary work to attention work;
  on a larger mixture-of-experts target the measured gain will differ from the Qwen3-0.6B number and
  must be measured again on Qwen3.6-35B-A3B.

## Measurement 2026-10-31
Executed: head-bound test on Qwen3.6-35B-A3B (16K cache, 100-token pass): best-case last-row-head saving 8.6%, below the 15% target. Row stays Partial; not run: models with a larger head share.
