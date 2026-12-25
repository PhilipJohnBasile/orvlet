# Distributed split reverts to one Mac when slower (row 2178)

**Status: implemented in the engine's multi-Mac pipeline session; unit and simulated-peer proof
written, build and real-weight run pending disk recovery. Two physical Macs not run.**

`orvlet-engine pipeline-run` already splits a Qwen3 dense checkpoint by contiguous layer ranges
across engine processes (row 1113, `specs/orvlet-engine-distributed-pipeline-v153-row-1113.md`) and
re-places a lost rank over the survivors (row 1278). A split that works is not automatically faster:
every decoded token then crosses the cluster link, and on a fast head the link cost can dominate.
This row makes the head check that cost against the rate it reaches on its own and drop the stages
when the split is slower.

## Behaviour

1. **Baseline.** Before the first split request the head obtains its own solo decode rate: it loads
   the whole checkpoint through the same pinned single-node loader the `--reference` replay uses
   (`LLMModelFactory` + `NativeMLXTokenizerLoader`), decodes `soloBaselineTokens` (default 24) greedy
   tokens on the session's first prompt, records decode tokens per second, and releases the
   container. `--solo-tokens-per-second <n>` supplies a previously measured rate instead; the
   receipt records the source as `declared` or `measured`.
2. **Measurement.** After the first completed split request the head compares its
   `decodeTokensPerSecond` (decode only, excluding prefill; the same definition the split receipt
   already reports) with the baseline.
3. **Decision.** `ratio = split / solo`. `ratio < 0.8` drops the stages; `ratio >= 0.8` keeps them.
   The threshold is inclusive at 80% ("below 80%" reverts). The policy is a pure function
   (`DistributedSplitRevertPolicy`), so the decision is identical for a real peer and a simulated one.
4. **Revert.** The head closes every worker link, drops its stage, loads the whole checkpoint, and
   answers the measured prompt itself. Later prompts of the session are also served by the head
   alone. The split's answer is compared token for token with the head's and reported
   (`comparedSplitTokens`, `matchedSplitTokens`).
5. **Notice.** The receipt carries `splitRevert` (both rates, the ratio, the threshold, the baseline
   source, the comparison) and a human-readable `notice`; the session prints a `split_reverted`
   progress event. A session receipt carries `soloBaseline` even when the split is kept.
6. **One decision per session.** The first completed split request decides; later requests never
   re-open the split. A peer lost before that request goes through the row 1278 recovery path and a
   later completed request can still decide.

## Failure semantics

- An unusable baseline (load failure, fewer than two decoded tokens, non-finite or non-positive
  rate) is recorded as `soloBaseline.unavailable`; the split is kept and no revert happens. Bad
  data never drops a working split.
- A split that emits no decodable token (`decodeTokensPerSecond <= 0`) is not treated as slow
  (there is nothing to compare); the split is kept.
- A head-only load that fails after the decision is an error for that request; it is reported with
  the loader's message, never hidden. The split has already been closed at that point, so the
  session fails visibly rather than silently returning to the split.
- After a revert there are no peers, so no `PeerLost`, recovery, or new placement exists for the rest
  of the session.

## CLI

```
--keep-split                    keep the split regardless of the measurement (default: revert below 80%)
--solo-tokens-per-second <n>    use a previously measured head-only rate instead of measuring one
```

Both flags work on the single-prompt `pipeline-run` and the `--recover` session. With
`--keep-split` the baseline is not measured and `soloBaseline` stays absent. `--reference` also keeps
the split: a parity run asks whether the split reproduces the single-node graph, which a revert would
make vacuous.

## Receipt additions

- `Receipt.splitRevert` / `Receipt.notice`: present on the head-only receipt that replaced a slow split;
  its `nodes` has one entry (`host`, layers `0..<layers`), `planDigest` is `"solo"`, and the
  activation counters are zero.
- `SessionReceipt.soloBaseline` (`source`, `tokensPerSecond`, `tokens`, `loadSeconds`, `unavailable`).
- `SessionReceipt.splitRevert` (`requestIndex`, both rates, `ratio`, `threshold`, `soloSource`,
  `comparedSplitTokens`, `matchedSplitTokens`, `notice`) and `SessionReceipt.notice`.

## Verification

Written, not yet executed (disk floor; the engine `.build` was removed before this run):

```
E=<worktree>/packages/desktop/native/orvlet-engine/.build
export ORVLET_ENGINE_LLAMA_PREFIX=$E/llama/install
export ORVLET_ENGINE_LLAMA_SOURCE=$E/llama/llama.cpp-df9beac7153166550571c70cc667f270b745da49
export ORVLET_ENGINE_JPEG_PREFIX=$E/jpeg/3.1.4.1/install
timeout 5400 \
  node packages/desktop/scripts/run-orvlet-engine-swift.mjs build --build-tests
ORVLET_PIPELINE_TEST_MODEL_DIR="$ORVLET_LOCAL_MODELS_DIR/mlx-community--Qwen3-0.6B-bf16" \
timeout 2400 \
  node packages/desktop/scripts/run-orvlet-engine-swift.mjs test --skip-build \
  --filter DistributedSplitRevertRow2178Tests
```

- `DistributedSplitRevertRow2178Tests.policyRevertsOnlyBelowEightyPercentOfSolo` (no model): a pure
  policy table — 0.79 reverts, exactly 0.80 keeps, 0.81 keeps, non-finite/zero/negative rates keep
  with a reason.
- `...revertsASlowSplitToTheHeadAndServesLaterPromptsAlone` (real Qwen3 dense checkpoint on a real
  loopback TLS-PSK worker, `--solo-tokens-per-second` high enough to force the decision): the first
  request's receipt came from the head alone (`nodes == ["host"]`, `planDigest == "solo"`, zero
  activation frames), `splitRevert.ratio < 0.8`, the notice is present, the second prompt is also
  head-only, and the worker saw no further generation.
- `...keepsASplitAtOrAboveTheThreshold` (same harness, a low declared solo rate): both requests run
  the split (`nodes == ["host", "peer"]`), `splitRevert == nil`, `soloBaseline.source == "declared"`.
- `...anUnusableBaselineKeepsTheSplit` (declared rate omitted, head-only load pointed at a directory
  without weights): `soloBaseline.unavailable` is set and the split still serves.

Not run:

- Two physical Macs over Wi-Fi/Thunderbolt. The loopback worker is a simulated peer on one Mac: it
  exercises the same TLS-PSK transport, plan, stages and timing, but not a real second GPU. The
  receipt records the exact commands.
- A real 27B-class split on the owner's 128 GB Mac; the head-only baseline load and the revert load
  were not measured for time or memory.

## Limits

- Greedy only, like the pipeline's own generation. The row does not ask for a sampled comparison.
- The baseline is one short decode on one prompt, not a distribution over prompts; a prompt whose
  draft-free decode is unrepresentative can mislead the decision. The threshold is the row's, not a
  tuned constant.
- The head must be able to hold the whole checkpoint for the revert to succeed. A head that cannot
  reports the loader failure; the row's premise is a head that can serve alone.
- The first split request still pays the split's cost before the decision is made. That is what "after
  a multi-Mac layer split starts" describes; the row does not ask to predict the cost beforehand.
- The extra head-only load (baseline) doubles load I/O once per session when no rate is declared.
