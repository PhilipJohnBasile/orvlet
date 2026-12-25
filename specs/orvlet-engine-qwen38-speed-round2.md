# Qwen3.8-27B speed, round 2 (rows 2311/1723/2267)

Status: accepted 2026-10-30. Part of the Orvlet Engine (`specs/orvlet-engine.md`); the additions to
MTP rounds extend `specs/orvlet-engine-mtp-speculation.md`, and the prompt-lookup provider follows
`specs/orvlet-engine-hybrid-moe-lookaside.md` §3. Round 1 is
`docs/parity-workstreams/receipts/qwen38-perf-20261029/`.

## Why

Round 1 closed the MTP NAX-JIT abort, added Gated DeltaNet verify snapshots and a cost-aware round
depth. Same-Mac referee (thinking off, 256 greedy tokens): orvlet-mtp 42.3 / 40.3 / 30.2 tok/s at
1K / 4K / 16K against mtplx-mtp 47.0 / 45.5 / 41.1. The remaining gap has two named parts: the
verify round's own cost (round build and per-row synchronization), and long-context traffic. The
research note's levers were lazy verify logits, deferred hidden evaluation, batched target arrays,
skipping the verify snapshot, prompt-copy drafting and quantized/paged KV
(`docs/research/qwen38-27b-speed-research-20261029.md` §3, §6).

## 1. Round profiling (diagnostic, no behavior change)

`ORVLET_MTP_PROFILE=1` enables `MTPRoundProfile` in the pinned iterator. It records wall-clock time
between a round's own synchronization points — draft graph plus async start, verify graph build,
first verify row (which materializes the forward), each further row, bonus row, drafter commit
build, rewind/reconcile, seed eval — plus the accepted-length histogram, and prints cumulative
per-round averages to standard error every 32 rounds. Counts and times only; no prompt, token or
text. Disabled, it is one static `Bool` read per round.

## 2. Cheap verify plumbing

The verify round keeps its exact acceptance rule: the target's own sample at every verified
position, first mismatch becomes the emitted correction, and the seeded-sequential path is
unchanged. The changes below remove host/GPU serialization around it, not arithmetic:

- **Batched verify sampling.** When the sampler is a greedy argmax and the request carries no
  penalty processor, all `numDraft + 1` verify positions are sampled in graph order by the same
  chain, then read with **one** evaluation and one host read instead of one per row. Values are
  identical because argmax is position-independent.
- **Deferred hidden/logits materialization.** `mtpLastHiddenStatesKey` stays lazy until the drafter
  commit consumes it; the iterator never forces an evaluation of the full verify logits tensor
  before the committed slice is needed.
- **Skip the verify snapshot.** Already true for the Qwen hybrid target (native in-place rewind with
  per-position Gated DeltaNet checkpoints); this round documents it and keeps a test that no staged
  round cache is created for that target.

Acceptance: token-for-token identity with ordinary decoding on the row-504 fixtures at depths 1–3,
scripted accept-all/none/mixed heads, and the referee must move; a change that does not move the
referee is reverted.

## 3. Prompt-copy (PLD) as a candidate source

`NativeSpeculativeCandidateSource` is the engine-side contract. Providers are consulted in order:

1. `promptLookup` — the longest suffix of the request's token history that matches earlier prompt
   text; the following tokens are proposed, capped at the prompt boundary, never taken from
   generated output.
2. `mtp` — the existing head, chain form.

The provider is passed into the pinned iterator as a `MTPDraftCandidateSource` existential; the
iterator asks it for at most `numDraft` candidates per round, verifies them through the same target
pass, and reports per-source proposed/accepted counts through `MTPDraftSourceTelemetry`.

- **Cost-neutral round width.** The source fills at most the round width the depth policy just
  chose, so a copy round never verifies more rows than a head round would have. The source changes
  which token is proposed, not what the round costs; a wrong copy costs exactly one verify row.
- **Acceptance floor.** A request disables prompt lookup once `proposed >= 8` and
  `accepted / proposed < 0.5` (default; per request, never persisted). It falls back to MTP for the
  rest of the request, so ordinary chat cannot regress.
- **Correctness.** A lookup candidate is a point-mass proposal; the target samples at that position
  exactly as it does for an MTP candidate, so output stays the target's own and equals plain greedy
  decoding. Rejected candidates cost one verify row, never an emitted token, and never a rewind
  beyond what the hybrid target already supports.
- **Structure for the lookaside store.** The provider protocol is store-agnostic and pure; a later
  persistent lookaside store (`specs/orvlet-engine-hybrid-moe-lookaside.md` §2) plugs in as another
  provider. No SQLite store is implemented here.

Acceptance: copy-heavy/code prompt shows at least one accepted lookup token per lookup round;
ordinary chat shows no regression; token identity with plain decoding on the fixtures.

Measured 2026-10-30 (Qwen3.8-27B 4-bit with its MTP head, greedy, 256 tokens): on a prompt whose
answer is a verbatim Python listing, the MTP head already accepted **191 of 191** candidates at the
policy's depth 1 (51.2 tok/s), so prompt copy adds nothing there; forcing it to fill the whole
configured depth (three candidates, four verify rows) measured **46.9 tok/s** and was reverted in
favour of the cost-neutral width above. On ordinary chat the source proposes 2–3 candidates before
the floor retires it and the request stays on the head. The provider is therefore kept for the case
it exists for — a copy-heavy prompt where the head mispredicts — and never widens a round.

Limits: lookup only copies text already in the request's prompt, so it wins on quoted, repetitive or
code-shaped traffic and does nothing for open prose. The floor is per request; a request that warms
up badly stays on MTP for its whole life.

## 4. Opt-in int8 KV and long-context decode

The engine already loads MLX text models with `kvBits` 8 through `LabQuantizedKVModelAdapter`
(group size from the model's cache geometry, row 2267), and the Qwen MTP head keeps its own private
cache and reads no shared target K/V (`requiresSharedTargetKV == false`). Relaxing the load-time
full-precision guard alone is not enough, and this round did not ship it. Measured 2026-10-30 with
`kvBits: 8` and the MTP head:

- The adapter's `newCache` replaces every `KVCacheSimple` with `QuantizedKVCache`, which hides the
  model's `SpeculativeCacheRewindModel` conformance from the iterator, so the round falls back to
  "requires a stageable main KV cache" (HTTP 502) until the adapter forwards that capability.
- Forwarding it is necessary but not sufficient: the adapter also clamps the prefill step, and the
  Qwen head needs one **unchunked** target forward over the whole prompt so it can prime its private
  cache with one hidden row per prompt token (`prepareDrafterState`). Chunked prefill returns only
  the last chunk's hidden rows, so the head stands down to passthrough and the request silently
  decodes plainly. Chunked *MTP* prefill needs per-chunk hidden aggregation, which does not exist
  yet and is not this lane's file.

So MTP keeps the full-precision requirement, and int8 KV stays available on the plain path only.
Even with the aggregation, the expected long-context gain is bounded: at 16K the full-precision KV
read for a two-row verify pass is about 2 GB, roughly 4–5 ms of a 60 ms round, so int8 KV is a
5–8 % lever there, not the 20 % the referee gap needs. The 16K gap is dominated by the multi-row
attention re-reading K/V once per query row; closing it needs a partitioned/paged attention kernel
(the research note's `mlx_vector_paged` lever), which this round does not implement.

Limits: quantization changes logits slightly, so it would be a documented opt-in, not the default,
and the identity tests would have to run both arms at the same precision.

## 5. Adaptive depth refinement (only if measured)

Round 1's policy priced a verify row at 5.5 ms. Round 2's profile measured 4.7 ms at 1K (two rows),
7.1 ms at 1K (four rows) and 7.3 ms at 16K, and a same-session referee A/B measured fixed depth 1
against fixed depth 2 at **4K 41.3 vs 39.2 tok/s** and 16K 30.9 vs 30.2. The under-priced row let
the policy take depth-2 rounds that lost on this Mac, so the engine now instantiates the policy with
`rowCostMilliseconds: 7.5`; with the measured acceptance the scores keep it on depth 1 at every
referee context while the configured depth stays the ceiling. No new state or heuristic is added:
the constant is the calibration, and `MTPRoundDepthPolicy` stays the owner of the decision.

## Verification plan

- Swift unit tests: the row-504 hybrid/seeded fixtures stay green; a synthetic greedy iterator test
  proves batched verify sampling equals per-row sampling token for token; a prompt-lookup source
  test proves the acceptance floor disables the source and that telemetry counts per source.
- Real weights: same-Mac referee `scripts/qwen38-engine-compare.mjs` with
  `--engines orvlet,orvlet-mtp,mtplx-ar,mtplx-mtp --contexts 1024,4096,16384 --runs 2
  --max-tokens 256 --orvlet-mtp-depth 3`, thinking off, plus an int8-KV arm and a code/copy-heavy
  prompt arm.
- Receipts: `docs/parity-workstreams/receipts/qwen38-perf2-20261030/`, baseline and final tables,
  per-change verdicts.
