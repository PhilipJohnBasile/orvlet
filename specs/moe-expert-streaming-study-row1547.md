# Row 1547 — Budgeted expert streaming: pre-registered measurement (study)

Status: pre-registration only. No streamed run is claimed by this document.

## What exists today (verified in source)

- Bounded expert streaming exists for **Naive-N0.5 JANGH packs only**:
  `NativeExpertStreaming` (admission: dense weights in full plus a working-set
  floor of routed-expert bytes, `workingSetFraction = 4`) and
  `NativeJANGHExpertStore` (bounded SSD expert store), wired through
  `MLXEngine` load admission with `NativeWeightResidency.mode =
  "streaming-routed-experts"`, and `EngineProcessIO` disk-read/page-in counters.
- A MoE model that is not a JANGH pack is refused beyond budget with
  `NativeExpertStreaming.unsupportedExpertsAdvice`; it must fit resident.
- Unit coverage: `NativeExpertStreamingRow1269Tests`,
  `NativeJANGHExpertStoreRow1269Tests`, `NativeJANGHDecodeTests`.

## Named checkpoint and the exact missing input

The streaming path's only supported input is a Naive-N0.5 JANGH MoE pack.
**No JANGH pack is present under `~/.orvlet/models` on this Mac** (inventory
2026-10-19). Present MoE checkpoints are the wrong format for the streaming
store and both fit fully resident anyway:

- `mlx-community/OLMoE-1B-7B-0125-Instruct-4bit` (3.6 GB, 64 experts, top-8) — MLX safetensors, not a JANGH pack.
- `unsloth/Qwen3-30B-A3B-Instruct-2507-GGUF` Q4_K_M (17 GB) — GGUF, not served by the MLX expert store.

Exact missing input: **one Naive-N0.5 JANGH MoE pack placed under
`~/.orvlet/models`** whose routed-expert bytes exceed the load memory budget
so admission selects `streaming-routed-experts`. Without it, no streamed cell
can execute; substituting a resident run would not measure streaming.

## Pre-registered measurement (execute verbatim when the pack exists)

Harness: Orvlet engine control channel (`load` with a memory budget below the
pack's resident requirement, then `benchmark`), one GPU lane, temperature 0.

1. **Equivalence**: teacher-forced prompts (fixed token IDs, 512 in / 128 out,
   greedy) run (a) fully resident (budget raised so the whole pack fits) and
   (b) streamed. Pass: emitted non-terminal token IDs identical, or per-token
   logit max-abs-diff ≤ 1e-3 (bf16 accumulation tolerance) with identical
   argmax on ≥ 99% of positions and every divergence reported. No expert
   removal or router change is permitted between (a) and (b).
2. **Budget**: resident bytes (status memory fields) stay ≤ recorded budget
   during changing routes (three disjoint prompt families) and KV growth to
   8K context. Disk traffic per run from `EngineProcessIO` deltas.
3. **Integrity**: corrupt one expert shard copy and delete another in a
   scratch copy of the pack; both loads must fail visibly (no silent fallback).
4. **Lifecycle**: cancel mid-decode, unload, restart the engine; status must
   report no resident model/experts after each. Report TTFT, decode tok/s and
   disk bytes per run, ≥ 5 repeats per cell, alternating (a)/(b) order.

Adoption threshold (pre-stated): streaming is accepted for the named pack only
if equivalence passes, budget holds in every cell, and median decode rate is
≥ 50% of the fully resident median on the same prompts. Otherwise the study
concludes **reject** for that pack/budget pair and the receipt says so.

## Acceptance mapping (ledger v475 gates)

- "Streamed vs resident teacher-forced match" → step 1. Not run: pack absent.
- "Resident memory within budget; corrupt/missing shards fail visibly" → steps 2–3. Not run: pack absent.
- "Cancel/unload/restart leave no resident experts; TTFT/decode/disk reported" → step 4. Not run: pack absent.

## Executed addendum (2026-10-19): admission + working set measured; streamed cell still blocked

Measured on the row-1550 checkpoint (`OLMoE-1B-7B-0125-Instruct-4bit` @
`e2384419…`, SHA-256 in the row-1550 spec) by
`scripts/moe-placement-study-row1550.py`, applying
`NativeExpertStreaming`'s own rules (tensor-name test, `workingSetFraction
= 4`) to safetensors headers; receipt
`docs/parity-workstreams/receipts/moe-study-row1547-1550.json`:

- Total weight bytes 3,892,219,904; routed-expert bytes 3,623,878,656
  (1,024 experts, median 3,538,944 B each); dense bytes 268,341,248;
  streaming reservation (dense + experts/4) 1,174,310,912 B.
- Measured expert working set (512-token prompt, 128 greedy decode
  tokens): prefill+decode touches a mean of 61.5 of 64 experts per layer;
  decode-only a mean of 56.8 — an estimated 3.22 GB of expert bytes, far
  above the 0.91 GB expert floor inside the reservation. For this
  checkpoint and prompt shape, budgeted streaming at fraction 4 would
  page constantly during both phases; the pre-registered ≥ 50%-of-resident
  decode threshold is therefore unlikely to pass, but that remains a
  prediction, not a streamed measurement.
- Still not run, exact blockers unchanged: (1) no Naive-N0.5 JANGH MoE
  pack exists under `~/.orvlet/models`, and `NativeJANGHExpertStore`
  serves only that format — OLMoE safetensors cannot execute the streamed
  cell; (2) the Swift streaming unit tests
  (`NativeExpertStreamingRow1269Tests`, `NativeJANGHExpertStoreRow1269Tests`)
  could not be rebuilt in a clean worktree on 2026-10-19: `swift test`
  fails compiling `CLabGGUF/lab_gguf_quantize.cpp` with `'llama.h' file
  not found` (vendored llama.cpp headers not populated). Neither blocker
  is an estimate; both name the missing input exactly.

## 2026-10-20 execution (pack on disk)

The owner approved the download and the pack is now at
`~/.orvlet/models/OsaurusAI--Naive-N0.5-Flash-JANGH2` (72 files,
102,973,378,936 bytes; every file was checked against the Hub's published
LFS SHA-256 or git blob id at the pinned revision). The receipt is
`docs/parity-workstreams/receipts/1547-expert-streaming-20261020/`.

Engine change required by step 3: before this row a corrupted byte inside an
expert bank loaded and streamed silently (only headers and sizes were
checked). Streamed shard clones are now verified against the pack's recorded
download digests at load (specs/orvlet-engine-memory-mapped-weights-v153-row-1116.md,
"Shard integrity"). The scratch packs for step 3 are per-file APFS clones
(`cp -c`) in a scratch folder: one with 4 KiB overwritten inside an expert
bank of one shard, one with a different shard removed. They share blocks
with the real pack, so they cost no disk beyond the overwritten block.

Execution harness: `tests/fixtures/engine-expert-streaming-study.row1547.mjs`
(stdio `benchmark` with `qualificationInputTokenIDs`, so prompts are literal
token IDs with no chat template, and `qualificationTokenIDs`, so the emitted
non-terminal token IDs are compared exactly). Interpretation fixed before the
run: the resident arm uses the default budget; the streamed arm uses a
40 GiB wired limit (as row 1269). Logit tolerance is not needed when token
IDs are identical, because identical greedy IDs mean the streamed arm was fed
exactly the reference tokens at every position; if any ID differs, the cell
fails (the stdio route exposes token IDs, not logits). "No resident
model/experts after each" applies to unload and restart; after a cancelled
decode the model stays loaded by design and the check is that the engine is
idle with only the model lease reserved.

Two execution facts fixed after the first attempt (no gate or threshold
changed): the machine lane stops an exclusive run after 21 minutes, so the
protocol runs as three sessions (repeats 1–3; repeats 4–5 with the 8K and
cancel cells; integrity) merged by the harness's `--summarize` mode; and a
resident-arm load started right after another engine released the wired
103 GB pack was twice admitted as `streaming-routed-experts` under the
default 120 GB budget. A resident-arm cell is now valid only when status
reports `weightResidency: resident`; otherwise the harness unloads, waits
30 s and retries (at most four times), and the summary excludes any arm-A
cell that was not resident.

Result (receipt README): **reject** for this pack at a 40 GiB wired limit.
Equivalence, integrity and lifecycle pass (33 of 33 generations
token-identical; corrupt and missing shards refused; no model or reservation
after unload or restart). Median decode 5.84 tok/s streamed vs 40.28 tok/s
resident (ratio 0.145, threshold 0.50). Budget: reservations ≤ 35.2 GB,
footprint ≤ 23.1 GB and RSS ≤ 20.4 GB in every streamed cell, but one
status sample reported MLX active memory of 103.0 GB (the whole mapped pack,
most likely during load before the store drops the mapped banks; not
proven), so the budget gate is recorded as failed under the strict reading.

Second pass (same day, receipt `v2-slot-pools/`; gates unchanged): profiling showed
the old store spent more per-layer time stacking compact banks and building host
index arrays than on I/O. The store now serves routed calls from per-bank-shape
slot pools with a GPU slot table, sizes its cache from the budget left after the
context's turn estimate, and reads ahead the next layer's predicted experts
(spec row 1116, "Beyond the resident budget"). Re-run: equivalence 32/32,
integrity and lifecycle pass; median decode 9.19 vs 40.47 tok/s (ratio 0.227),
median TTFT 4.3 s (was 12.6 s); the budget gate fails on one load-window sample in
3 of 5 streamed cells (MLX counts the mapped banks before the store drops them;
now proven by per-phase timelines). Still **reject**. Replaying the routing trace
shows ~0.6 GB/token must come from storage at the largest cache the budget allows
under any online policy tested, so 50% here needs fewer host synchronizations per
token and hidden I/O, not cache tuning.

Third pass (receipt `v3-skip-banks-depth2/`; gates unchanged): a streaming load now skips the routed banks in the loader (copy-free placeholders), and read-ahead looks two layers ahead. Budget now passes in every streamed cell (MLX active <= 34.4 GB); equivalence 32/32, integrity and lifecycle pass; median decode 8.65 vs 36.13 tok/s (ratio 0.240). Still **reject**: storage traffic, not host synchronization, bounds decode at this budget.

## Addendum: budget revised by the owner 2026-10-20

The owner decided on 2026-10-20 to raise the streamed arm's memory budget. Only the streamed
arm's wired limit changes. Every gate, threshold, prompt, repeat count and cell stays as above, and
so does the resident arm.

Choosing the budget (fixed before the run, receipt `v4-budget-80gib/`). The v2 routing trace (three
512 + 128 prompts, one cold engine) is replayed under LRU, which is the store's policy, at the cache
each budget leaves. The cache is the wired limit minus 16.39 GB: the 40 GiB run gave a 26.56 GB pool,
and the rest is dense weights, the turn reserve, the margin and the streaming reservation's
remainder. The model of the streamed decode rate is `1000 / (50.4 + 0.655 × misses per token)` ms:
- 50.4 ms is the measured per-token cost with no exposed reads, from the final v2 engine's profile:
  the per-layer synchronization plus host work.
- 0.655 ms is the exposed cost per miss, calibrated on the v3 protocol median (8.65 tok/s at 99.6
  replayed misses per token).

Against the v3 resident median (36.13 tok/s, threshold 18.07 tok/s), the smallest budget on an 8 GiB
grid whose prediction reaches the threshold is **80 GiB**: 4.3 misses per token, 0.035 GB per token,
predicted 18.8 tok/s, ratio 0.52. On a 2 GiB grid, 78 GiB predicts 0.502 and leaves no margin, so it
was not chosen. 64 GiB predicts 31 misses per token and 14.2 tok/s, ratio 0.39.

The model has a ceiling. With every expert cached, a streamed call still synchronizes once per layer,
which caps decode near 19.8 tok/s. Against v2's resident median (40.47 tok/s), no streaming budget is
predicted to reach 50%. So the revised run tests a prediction that sits within the resident arm's
spread between sessions. A pass is not expected with confidence.

Read-ahead depth: the default is now 1 layer. Depth 2 (v3) read 317 GB per median streamed cell,
against 256 GB at depth 1 (v2), at no better decode rate (8.65 against 9.19 tok/s).
`ORVLET_ENGINE_EXPERT_PREFETCH_DEPTH` still overrides it.

Result of the fourth pass (2026-10-21, receipt `v4-budget-80gib/`): **adopt** for this pack at an
80 GiB wired limit. Every gate passed:
- Equivalence: 32 of 32 token-identical.
- Budget: reserved at most 80.6 GB, MLX active at most 77.2 GB, footprint at most 71.1 GB and RSS at
  most 63.6 GB, against an 85.9 GB budget.
- Integrity and lifecycle: pass.
- Throughput: median decode 20.93 tok/s streamed against 41.02 resident, a ratio of 0.510.

The margin is thin. On its own, the python family gives 0.494. Resident medians have varied from 36.1
to 41.0 tok/s between sessions, so a repeat could fall on either side of the threshold. The
40 GiB conclusion (reject) is unchanged.

## 2026-10-20 attempt: pack download not performed

The named pack for this row is the one row 1269 qualified:
`OsaurusAI/Naive-N0.5-Flash-JANGH2` at revision
`6e56b97538fcfb2f4cb11c1072028e0ba05d5a7e` (102,973,378,936 bytes, 72 files,
MIT; the Hub now redirects the repository name to
`OsaurusAI/Naive-N0.5-Flash-JANGHT2.5` and serves the same revision). It is not
on disk. The 2026-10-20 lane's download into
`~/.orvlet/models/OsaurusAI--Naive-N0.5-Flash-JANGH2` was refused by the
session's permission policy before any byte was fetched, and free disk had
fallen to about 113 GB, so a 103 GB download would also have left less than
the 40 GB floor. No streamed cell ran. The pre-registered protocol above is
unchanged and the row 1269 harness
(`tests/fixtures/engine-expert-streaming-qualification.row1269.mjs`) remains
the execution path once the owner places the pack and frees disk.
