# Row-exact multi-row verification on hybrid (Gated-DeltaNet) targets (rows 2225, 2137, 2166)

A speculative verify block is token-identical to plain decoding only when each of its rows equals the one-token decode of the same token at the
same position. On a hybrid Qwen3.5/3.6/3.8 target the stock engine broke that, so a DFlash 2 reply differed from plain decoding.

## Finding (Apple M5 Max, MLX v0.32.4)
`NativeHybridRowExactnessRow2225Tests` (env-gated, `ORVLET_ROW2225_HYBRID_FOLDER`) compares one multi-row forward with the same tokens decoded one at a time
from identical cache state. On `Qwen3.8-27B-4bit` (24 query heads / 4 kv heads) rows are bitwise equal up to 5 rows and differ from 6 (row 0 included);
on `Qwen3.5-2B-4bit` (8 / 2) they are equal up to 8 rows and differ at 16. MLX runs scaled-dot-product attention on its one-query-row vector kernel only
while query rows x (query heads / kv heads) stays within 32; past that the matrix kernel rounds differently. The quantized projections are not the
cause for blocks up to 12 rows, and the Gated-DeltaNet conv and recurrence are not a cause at all: with the attention fix below the 27B equals one-row
decoding bitwise for 2, 4, 5, 6, 8 and 12 rows, and for 16 rows once every quantized projection also runs the row-exact kernel (row 678).

## Rule
`NativeRowExactAttentionCache` (a `KVCacheAttentionProtocol` view over a plain `KVCacheSimple`) attends row `i` of a multi-row forward over exactly the
first `offset + i + 1` cached positions with no mask: the call plain decoding makes at that position. Storage, trimming and state are the wrapped cache's;
recurrent (Gated-DeltaNet) caches are never wrapped. `NativeDFlashMLXTarget.forward` uses it for verify blocks (2 to `replayRecordLimit` rows) unless
`ORVLET_DFLASH_ROW_EXACT=0`; `ORVLET_DFLASH_ROW_EXACT=all` also runs prompt chunks through it. The prompt rows matter for end-to-end identity: plain decoding prefills
the prompt as chunks plus a final one-token forward, whereas DFlash keeps the last prompt token in a multi-row forward to capture its features, so the two caches differ in the last bits. `=all` makes
the DFlash prompt rows one-token-equivalent at the cost of one attention call per prompt row (opt-in). A DFlash 2 draft whose block is wider than 12 rows also installs the row-exact quantized projections first.

Measurement-only switch: `ORVLET_DFLASH_BLOCK_OVERRIDE=<2...16>` runs a DFlash 2 draft on a wider block than it was trained for (`draftTokens` may then reach 15).

## Verification
`NativeRowExactAttentionCacheRow2225Tests` (view equals one-token attention bitwise at 2/5/6/8/16 rows, shares and trims the wrapped cache, passes recurrent caches through),
the hybrid diagnostic above, and the real 27B runs in `docs/parity-workstreams/receipts/p4-spec-20261030/row2137`.

## Diagnostics on Qwen3.8-27B-4bit (2026-11-01)

- `NativeHybridRollbackExactnessRow2225Tests` (34-token prompt): recurrent rollback after a rejected block leaves
  the attention and GDN caches bit-identical to sequential decoding, and a prompt prefill with the capture hooks
  installed is bit-identical to a pristine prefill (last logits max difference 0). The hooks and fused-projection
  invalidation are therefore not the source of the default-mode text divergence on short prompts.
- `NativeHybridRowExactnessRow2225Tests` general-path one-token check: 8 of 8 one-row forwards through the
  general (non-compiled) path are bitwise equal to the compiled decode path (max difference 0).
- Still open: the byte difference at character 2193 of the default-mode 27B run. Remaining suspects are prompts
  longer than the 34-token test prompt (longer prefill kernels) and block widths the tests do not cover.

## Exact speculative recurrence (rows 2166 and 2225, 2026-11-09)

Row 2448 (2026-11-02) moved the one-token decode step of every shipped Qwen3.5/3.6/3.8 head layout onto mlx core's fused
gated-delta primitive. That primitive runs its sequential kernel for up to eight steps and a chunked kernel past eight, and it
emits no prefix states, so after row 2448:

- a verify pass that asks for prefix states (MTP, `mtpCacheCheckpointIndexKey`) ran the compensated-sum Orvlet kernel, whose
  bits differ from the fused step;
- a verify block of 9 to 16 rows (a 16-row DFlash 2 block) ran the chunked kernel, whose bits also differ.

Either way a verify row was no longer the one-token decode of the same token. That is the token difference recorded for the
16-row arm on 2026-11-05 (row 2166), and it is why the 2026-11-01 results above no longer held.

**Rule.** On a fused layout every speculative recurrence runs the decode step's arithmetic, one step at a time
(`patches/mlx-swift-lm-gdn-exact-speculation-row-2166.patch`, `gatedDeltaUpdate`):

- `snapshots > 0`, or `OrvletGatedDeltaKernel.sequentialSteps == true` with more than eight steps, or `treeParents` (below).
- The work is one launch of a **core-order** variant of the Orvlet kernel: the statements of core's `gated_delta_seq` with
  float32 inputs, plus the prefix-state writes. Two separately compiled kernels are only assumed equal after a check:
  `GatedDeltaCoreOrderCheck` runs both on random inputs once per head layout and process and compares every output bit. If
  they differ (another mlx core revision or compiler), the recurrence is cut into calls of the fused primitive itself
  (one step per prefix state, then at most eight steps a call), which is exact by construction.
  `ORVLET_GDN_EXACT_SPLIT=1` forces the split form.
- Other layouts and a plain forward are unchanged: they already ran one kernel for decode and verify.
- `NativeDFlashMLXTarget.forward` marks verify blocks (2 to `replayRecordLimit` rows) and `NativeGDNRecurrentReplay.replay`
  marks its kept rows. Prompt chunks stay prefill. `orvletExactSpeculativeGatedDeltaRevision` makes an unpatched checkout
  fail in `NativeQwenArchitectureRegistration.register()`.

## Tree verification on a hybrid target (row 2225, 2026-11-09)

`NativeDraftTreeTarget.verify(model:cache: HybridCaches, ...)` runs one forward over `[root] + layout.tokens` on a
Qwen3.5-class target whose cache holds plain attention layers beside Gated-DeltaNet layers:

- **Attention layers** use `NativeDraftTreeCacheView` with `visible` set: every row attends exactly the committed prefix in
  cache order and then its own path in path order, unmasked, one launch per row. That is the call plain decoding makes at that
  position, so attention boundaries depend on position alone. A masked sum also ran over masked-out sibling columns whose
  places differ per tree shape, which made the same path row round differently under different schedules.
  `Qwen35Attention` now honours `OrvletTokenPositionedKVCache`, so siblings share a rotary position
  (`patches/mlx-swift-lm-qwen35-tree-gdn-row-2225.patch`).
- **Gated-DeltaNet layers** read the task-local `OrvletGatedDeltaKernel.treeParents` (`-1` for the root, else the parent
  slot). `Qwen35GatedDeltaNet.forwardTree` gathers each slot's conv window (the last `K` projected rows on its root path, over
  `[convState, qkv]`) and applies `decodeConv`'s multiply-adds, then runs the tree form of the recurrence kernel: every step
  reloads the state its parent step wrote. The layer keeps its state from before the forward and records one
  (conv, recurrent) state per slot as speculative checkpoints.
- `compact(_:layout:keep:)` keeps one root path: attention layers keep those entries and every recurrent layer installs the
  state of the last kept slot.

**Limits.** No draft head for a hybrid target exists on this Mac (EAGLE-3 heads are Qwen3-only), so
`NativeDraftTreeIterator` still admits plain caches only and no served request takes the hybrid tree yet; the verify and
compaction are the tested capability. On a plain target the gathered rows are opt-in (`ORVLET_DRAFT_TREE_GATHERED=1` or
`gathered: true`): a row off the storage prefix copies the committed prefix once per attention layer. The MLXVLM copy of the
model (`MLXVLM/Models/Qwen35.swift`) has no tree forward; its recurrence takes the exact route above because that lives in
`gatedDeltaUpdate`. A float32 hybrid is not bit-equal to its own one-token step (another conv kernel and a compiled trace);
shipped checkpoints run bf16/f16.

### Executed (2026-11-09, Apple M5 Max, MLX 0.32.4, debug test bundle)

Receipt: `docs/parity-workstreams/receipts/row2225-20261109-hard-engine/`.

- `NativeHybridTreeVerifyRow2225Tests` 6/6 and `NativeDraftTreeScheduleIndependenceRow2225Tests` with the three real gates,
  one run, exit 0:
  - core-order kernel self-check exact on (16,16), (16,32) and (16,48) heads;
  - prefix states, final state and outputs of a 12-step verify equal twelve one-token steps on five head layouts; the same
    block unmarked is **not** equal on the three fused layouts (the defect);
  - an eight-slot tree equals one-token steps along every path on five layouts;
  - tiny bf16 hybrid: chain (4 rows), star (8) and wide (9) schedules, 12 of 12 path rows equal plain one-token decoding,
    per-layer hashes identical, kept-path cache equal to the sequentially decoded cache, next-token logits equal;
  - **Qwen3.6-35B-A3B-4bit** (40 layers, 30 recurrent, 256 experts): the same, 12 of 12 path rows equal plain decoding,
    40 per-layer hashes identical across schedules, kept-path cache and next-token logits equal;
  - Qwen3.6-35B-A3B-4bit verify blocks of 2, 4 and 8 rows: every row equals its one-token decode;
  - Qwen3-8B-4bit (plain, gathered): three schedules identical in logits and 36 per-layer hashes.
- Qwen3.5-2B-4bit and Qwen3.8-27B-4bit tree gates: 12 of 12 path rows equal plain decoding (24 and 64 layers).
- `NativeHybridRowExactnessRow2225Tests` with row-exact projections and attention: on the 27B a 12-row and a 16-row block are
  0 rows equal unmarked and 12 of 12 and 16 of 16 equal as a verify block; on the 2B a 12-row block is 12 of 12 and a 16-row
  block is 0 of 16 (open, see below).
- Gathered against masked verify on Qwen3-8B-4bit, nine-row tree, median of five: 138.7 / 131.2 ms at 512 tokens (1.06x),
  146.6 / 73.1 ms at 2,048 (2.01x), 212.4 / 158.4 ms at 8,192 (1.34x). Debug build with another lane compiling; a cost
  indication, not a benchmark.
- Regression: 102 tests in 17 neighbouring suites pass (`regression-suites.log`).

### Not run

- A served request through a hybrid tree (no hybrid draft head exists).
- A release-build timing of the hybrid tree verify, and the gathered cost on a quiet machine.
- The first 27B tree run shared its process with a second loaded 27B and died with a Metal GPU timeout in the third
  schedule; run alone it passed. No smaller reproduction was attempted.
- The 16-row block on Qwen3.5-2B-4bit still differs with every listed fix on; the 2B ties its output head to a quantized
  embedding that `MLXRowExactQuantizedMatvec.install` does not replace, which is the suspected cause and is not confirmed.
- MTP end-to-end text identity on a real 27B after this change.

## Prompt forwards on the DFlash 2 route (row 2166, 2026-11-09, open)

With the verify exact, the named Qwen3.8-27B + DFlash2 pair still returns a text that differs from plain decoding
(`docs/parity-workstreams/receipts/row2166-20261109-hard-engine/`): the four greedy drafted arms agree with one another and
differ from plain at character 338. `promptSplitAgainstOneForwardOnAHybridTarget` measures the cause on the 27B: a 65-token
prompt forwarded as 64 rows plus a one-token step (plain decoding's schedule) and as one 65-row forward (the DFlash 2 route's
`chunkSchedule`, which never leaves a one-token tail because a compiled one-token step cannot capture features) leaves 0 of 48
recurrent layers and 0 of 16 attention layers equal. Since row 2448 the fused recurrence depends on how a forward is cut, so
`ORVLET_DFLASH_ROW_EXACT=all` no longer makes the routes agree.

Not implemented: forward the prompt on `NativePromptSchedule`'s plain schedule in the DFlash 2 route, with the final token
through an uncompiled one-token forward (a task-local switch around `Qwen35TextModelInner.decodeStep` and the compiled layer
bodies) so its features can be captured, then prove the uncompiled step bit-equal to the compiled one on real weights.
