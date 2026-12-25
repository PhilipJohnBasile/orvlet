# Even prefill chunking (row 2157)

Ledger row 2157 (Kapitsa): *prompts just over a chunk multiple are split into equal chunks (for
example 4,130 tokens as 2,065 + 2,065), and 4K-plus prefill of such prompts is no slower than the
current split.*

## What the row needs

The fixed-position schedule (`fixed-boundary-v4`) cuts a prompt into full chunks and a stub: 4,130
tokens at a 2,048-token step is `2,048 + 2,048 + 33 + 1` (the last token is reserved for the logits
forward). The 33-row forward still pays full attention over a 4,096-token key/value cache for three
percent of the prompt. Kapitsa's balanced split re-cuts the prompt into equal chunks instead.

## Rule

`NativeEvenPrefillChunks` (engine, pure):

- With `tokens` = the prompt minus the reserved final token, `step` the configured chunk, and
  `tokens = q·step + r`:
  - the split applies only when `q ≥ 2`, `0 < r < step/2`, and both replacement chunks are at most
    `step + step/4` (the most prefill memory the engine prices beyond the configured chunk);
  - it keeps `q − 2` full chunks on the fixed grid and cuts the last full chunk together with the
    stub (`2·step + r` rows) into two equal pieces.
- `NativePromptSchedule.standard(..., evenTail: true)` appends the reserved 1-token logits forward
  after the even pieces. The schedule records the actual chunks, so the kept boundary knows the
  forward shapes it was built on.

Examples at `step = 2,048`:

| Prompt | Fixed | Even tail |
| --- | --- | --- |
| 4,130 | 2,048 + 2,048 + 33 + 1 | **2,065 + 2,064 + 1** |
| 8,200 | 2,048 × 4 + 7 + 1 | 2,048 + 2,048 + 2,052 + 2,051 + 1 |
| 6,500 | 2,048 + 2,048 + 2,048 + 355 + 1 | 2,048 + 2,226 + 2,225 + 1 |

The split is used for a **cold** prefill only (`NativePromptSchedule.prefill(_:model:tokens:reused:)`):
a request that resumes a kept prefix keeps the fixed schedule it was looked up with, so the chunks a
kept entry holds stay reusable. The idle prefill (rows 2018/2169) renders the *next* turn's prompt
and is a cold prefill of it, so it produces the same even schedule the real follow-up then reuses.

## Acceptance

`Tests/OrvletEngineTests/NativeEvenPrefillChunkingRow2157Tests.swift`

1. The chunk plan table above; whole multiples, one-chunk prompts, a stub of half a chunk or more and
   a grown chunk above `step + step/4` keep the fixed split.
2. Leading fixed chunks survive the re-cut, so a kept prefix built on the fixed grid still shares its
   first chunks.
3. `NativePromptSchedule.prefill` returns the fixed schedule when a prefix was reused and the even one
   on a cold miss.
4. With `ORVLET_ENGINE_TEST_MODEL_HOME` and Qwen3-0.6B-4bit (local): a 4,130-token prompt prefilled
   both ways, median of five measured runs each after a warm-up, is **no slower** with the even tail
   (measured ratio reported; the test allows at most 5% — run-to-run noise on this Mac — and the
   row's own claim is "no slower").

## Limits

- The tail re-cut moves the second-to-last chunk edge off the fixed grid. A later turn that resumes
  the even entry and then continues on the fixed schedule shares only the leading full chunks, so a
  prompt landing in the `q = 2` band (`step < tokens < 2·step`) can lose its tail reuse for one turn.
  Idle prefill (on by default) renders the follow-up itself and avoids that. The leading chunks — all
  of them when `q ≥ 3` — are never moved.
- The even pieces are at most 25% above the configured chunk; the memory governor keeps pricing the
  configured chunk, so the extra rows come from the turn's own headroom, exactly as a vision or
  tool-augmented prompt does. A load whose governor refuses the turn falls back to the cold path it
  already had.
- Hybrid (recurrent) caches prefill through the same schedule; only the short-prefill padding of row
  2155 is disabled for them. Not claimed for `MLXDecodeBatchModel` (batched) loads, which keep their
  own schedule.
