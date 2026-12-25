# Dynamic draft trees for EAGLE-3 heads on MLX

## Scope and clean-room basis

The Orvlet Engine can verify a *tree* of EAGLE-3 candidates in one target forward, instead of the
single chain of row 603 (specs/orvlet-engine-eagle3-speculation-row-603.md). It applies to the same
pair: a local Qwen3 MLX text target with an installed EAGLE-3 head in the `speculators` layout.

This is Orvlet's own implementation, written only from openly licensed prior work:

- EAGLE, EAGLE-2 and EAGLE-3 (SafeAILab, Apache-2.0): feature-level drafting, and EAGLE-2's
  dynamic tree whose shape follows the draft head's own confidence (the product of the draft
  probabilities along a path approximates the chance that the target accepts it).
- Medusa (Apache-2.0): tree attention, where one forward scores every node of a candidate tree
  under a mask that lets each node see only its ancestors.

No code, weights, documents or design notes from EAGLE-4 (eagle-hq/EAGLE-4) were read or used. That
project's licence forbids use in competing serving frameworks, and the owner put it out of scope on
2026-10-20 (rows 1688–1690 stay Out of scope). The cost model below is Orvlet's own design.
No code, weights or packages from EAGLE-4 (eagle-hq/EAGLE-4) were read or used. Rows 1688–1690
extend this tree to any feature head, including Orvlet's shortlist drafter, and choose branching per
round from the measured table (specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md). The cost model below is Orvlet's own design.

## Round

A round starts from the last emitted token `y`, which the target has not consumed yet, and the
head's seed (its output at the last committed entry, as in row 603).

1. **Expand.** Depth 1 is the seed's top `k` draft tokens. At each depth the planner picks the
   frontier nodes worth expanding (below) and the head runs **once** over all of them, each at its
   own rotary position (committed length + depth − 1) under a mask that shows it the committed
   entries plus its own ancestors in the tree. Every expanded node yields its top `k` children.
   A node's score is the sum of the draft log-probabilities on its path.
2. **Select.** The verified tree is the `M` highest-scoring candidates. Scores never rise along a
   path, so the set is closed under ancestors; ties break toward the shallower node, and any
   missing ancestor is added. Siblings carry distinct tokens.
3. **Verify.** The target runs one forward over `[y, nodes…]`: `y` at position `C` (the cache
   length), each node at `C + depth`, under the tree mask (the cache, `y` and the node's ancestors).
   Each position's greedy target token is read from the logits.
4. **Accept the longest path.** Starting at `y`, follow the child whose token equals the target's
   token at the current node. The accepted path `a₁ … aₘ` is emitted, then the target's token at
   `aₘ` (the bonus). Every emitted token is the target's own greedy choice.
5. **Compact.** The forward appended `M + 1` entries to every target layer. The cache keeps `y` and
   the accepted nodes, in path order, and drops the rest. When the accepted nodes are already the
   first `m` tree slots this is one trim; otherwise their keys and values are gathered, the round's
   entries trimmed, and the gathered entries written back. The head trims every tentative entry and
   re-runs over the accepted tokens with the target's features gathered at `[y, a₁ … aₘ]`,
   exactly as the row 603 commit does, which also seeds the next round.

The target's per-token positions come from a cache view (`OrvletTokenPositionedKVCache`) added by
`patches/mlx-swift-lm-tree-positions-qwen3-draft-trees.patch`, the last step of the Qwen3
layer-devices manifest. The view moves the tokens onto the batch axis for the pinned RoPE layer's
per-row offset form, so each node is rotated by the same kernel family at its own position. Without
a view, or with a nil list, the Qwen3 forward is unchanged. The mask is the view's attention mask.

### Exact verification

Plain decoding computes each token with a one-row forward. MLX computes a multi-row block's rows in the
same order as one-row forwards only while the block stays on its vector attention kernel (at most 8
query rows, and `query_rows × (query_heads / kv_heads) ≤ 32`) and below the quantized matrix-vector
row limit of the pinned MLX (`get_qmv_batch_limit`: 13 rows on M3 and later non-Ultra GPUs, as few as
6 on some earlier ones), and only when a row's keys sit at the same logical indices as in plain
decoding.

#### 3-ULP real-gate divergence classification (row 1689, closed)

The 2026-10-21 real EAGLE-3 gate (`Qwen3-8B-4bit` + RedHatAI EAGLE-3 speculator, 13 prompts × 192
tokens, `docs/parity-workstreams/receipts/draft-trees-dynamic-eagle3-20261020/`) recorded 4 identical
prompts, 8 near-ties (≤ 1 bf16 ULP), and **1 off-near-tie mismatch on prompt 5 at step 132** with
top-2 logit margin `0.375` at bf16 ULP `0.125` (**3 bf16 ULP**), while the depth-3 chain was 13/13
identical on the same prompts. Root-cause classification across all candidate mechanisms:

| Mechanism | Classification | Evidence & elimination |
|---|---|---|
| Per-token RoPE (`OrvletTokenPositions.rotate`) vs scalar RoPE | **Ruled out** (`0.0` bitwise diff) | `numerics-probe.log` & `NativeDraftTreeNumericsTests` up to offset 40,000. |
| Tree boolean array mask vs causal mask on a contiguous prefix | **Ruled out** (`0.0` bitwise diff) | `numerics-probe.log` & `NativeDraftTreeNumericsTests` at cache 100 and 3,000. |
| Wrong-path acceptance or KV gather bug | **Ruled out** | Fixture & real-gate path audits; chain 13/13 identical. |
| **Off-prefix masked-sibling SIMD lane shift in SDPA** (`sdpa_vector` strided `k = lane; k += 32`) | **Primary cause (eliminated)** | An off-prefix tree row skips earlier masked siblings (`mask == false`), so its ancestor keys sit at shifted physical indices (`prefix + slot ≠ prefix + depth`). Shifting `index % 32` changes which of the 32 SIMD lanes accumulates each ancestor key and alters per-lane online-softmax running-max rescaling. Although masked siblings contribute exact `0` weight, the lane-order shift perturbs the layer output by ~1 ULP; compacting that slot's K/V into the cache and compounding over 36 layers and 8 gathered/off-prefix rounds (prompt 5) amplifies the drift to **3 bf16 ULP** at step 132. Eliminated by either (a) chain re-verify for off-prefix rounds (proven 13/13 identical, 0 near-ties, 0 failures in `1689-exact-tree-verify-20261024/`) or (b) visible-path logical-order gathering (`visibleSlots` with `mask: .none`, placing every ancestor at contiguous logical index `0 ..< prefix + depth`, 0 ULP vs 1-token decode). Proven synthetically in `NativeTreeGDNRow1689Tests`. |
| Multi-row kernel boundaries (SDPA matrix kernel above 8 rows / `Q·GQA > 32`; 2-pass split-K at `≥ 1024` keys; QMV→QMM above `get_qmv_batch_limit`) | **Secondary cause (guarded)** | Bounded by `exactRows = min(8, qmvLimit − 1)` and re-verify above `exactRows` or `context ≥ 1024`; row 2166/2225 per-token/gathered SDPA + row-exact QMV eliminate it for wide blocks. |
| TF32 GEMM vs FP32 GEMV (`MLX_ENABLE_TF32=1` on M5 NAX) | **Precision regime (guarded)** | Multi-row GEMM rounds multiplicands to 10-bit TF32 (~`1.6e-3` vs 1-row FP32 GEMV, commit `d57747b412`). EngineMain and Swift tests default `MLX_ENABLE_TF32=0`. |
| Hybrid GDN conv/recurrence rounding (`gated_delta_seq` vs chunked/Kahan; `decodeConv` f32 accumulation; TreeWY GPU f32 matmul drift `2.3e-4`) | **Hybrid-specific (eliminated)** | `Qwen35GatedDeltaNet.forwardTree` mirrors `decodeConv`'s sequential float32 tap accumulation with single bf16/f16 round and dispatches the core-order tree GDN kernel (`GatedDeltaCoreOrderCheck`); `NativeTreeWYTwigGDN` reconstructs `committedState`/`kBase`/`qBase` in float64 on CPU (commit `eb9bfe12f0`); `NativeTreeGDN` keeps recurrent state in float32. |

Rules (row 1689, `NativeDraftTreeExactness`):

- The planner verifies at most `exactRows − 1` nodes, where `exactRows = min(8, qmvLimit − 1)` for the
  GPU architecture.
- When the accepted path is the tree's first slots (or when `gathered` visible-path attention is used
  inside `exactRows` and `< 2048` context on plain targets, or inside `exactRows` and `< 1024`
  context on hybrid targets), the verify rows are exact: they become the cache by one compaction.
- Otherwise (off-prefix acceptance on masked plain verify, wide blocks, seeded sampled runs, or long
  contexts outside single-pass vector SDPA) the round's rows are rolled back cleanly and
  `[y, a₁ … aₘ]` is re-verified by one ordinary row-exact chain forward (with `sequentialSteps` and
  prefix checkpoints on hybrid targets). Its argmax (or keyed sample) decides, its rows become the
  cache, and its features feed the head. Telemetry counts the extra target call and the round records
  `reverified`.

Output therefore equals plain greedy decoding bit for bit on the same kernels; the near-tie rule
below remains the gate.

### Wide blocks (row 2166)

A 16-row block is a **chain**: slot `i + 1` is the child of slot `i`, so every row's ancestors are
the slots before it. That shape is what makes the block exact above MLX's row limits:

- The pinned vector-attention kernel assigns keys to its 32 lanes by **array index** (`i = lane;
  i += 32`) and skips masked keys. A chain row's visible keys are `[0 … cache + depth]` at the same
  indices plain decoding uses, so each lane accumulates the same keys in the same order; the
  masked siblings after the row are skipped and contribute exact zeros. A branching layout puts an
  ancestor at a slot index different from its depth, which changes the lane partition and the
  summation order (the row 2225 divergence).
- `NativeDraftTreeCacheView` conforms to `KVCacheAttentionProtocol`; with `perTokenAttention` it
  runs one `scaledDotProductAttention` per query token under that token's mask row, so the forward
  stays on MLX's one-query-row vector kernel at any block width instead of switching to the
  multi-row kernel above 8 rows.
- Every quantized projection runs `MLXRowExactQuantizedMatvec` (row 678) at the block's row count.
  The install probes, on the loaded weights, that each row equals MLX's one-row `qmm` for every
  count up to 16, and `requireAll` refuses the block if any quantized projection is left outside
  the kernel. An already-installed layer is widened from the same arrays, so a load that installed
  the kernel for its verify blocks is not a refusal.
- The exact chain's accepted path is always a prefix, so `compact` keeps the first entries and the
  round does not re-verify. A seeded sampled run walks the verify logits directly (the rows are
  bit-exact, so the keyed draws are plain's).

Admission is `ORVLET_DRAFT_TREE_WIDE=1` (default off): the block is 16 rows, the planner's width is
not used, and the iterator drafts one child per depth until the block is full. `wideRows` is 0 when
the probe refuses, and the stock exact-width path runs unchanged.

**Executed** (2026-10-30, Apple M5 Max; Qwen3-8B-4bit + Qwen3-8B EAGLE-3 speculator,
both local; receipt `docs/parity-workstreams/receipts/k9-20261030/2166/`):

- Fixture (tiny quantized Qwen3 + EAGLE-3): every one of the 16 rows is bitwise equal to the same
  tokens replayed one at a time (`rows 16, bitwise 16, firstDifference -1, maxDifference 0`); the
  wide reply equals plain greedy over 24 tokens with 23 rounds, every round verifying 15 nodes and
  none re-verifying.
- Real pair: the same 16-row chain check over a real greedy path is bitwise exact on all 16 rows
  (`layers 253`, `maxDifference 0`); the keyed acceptance reproduces plain's sampler on real logits
  24/24; all three speculative arms (8-row stock tree, 8-row wide chain, 16-row wide chain) are
  token-identical to plain decoding at seed 2166 over 96 tokens, both greedy and temperature 0.6,
  and every 16-row round has `reverified == 0`.
- Throughput at concurrency 1 (best of two runs per arm, exclusive lane): greedy plain 1.830 s /
  52.4 tok/s, 8-row stock tree 1.928 s / 49.8, 8-row wide chain 2.789 s / 34.4, 16-row wide chain
  4.463 s / 21.5; temperature 0.6 plain 2.335 s / 41.1, 8-row stock tree 3.022 s / 31.8, 8-row wide
  chain 2.783 s / 34.5, 16-row wide chain 4.238 s / 22.7. Across three exclusive runs the 16-row
  block measured 0.43-0.59x the 8-row tree greedy and 0.70-0.71x at temperature 0.6, so the row's
  1.05x / 1.10x speed clause is **not met** on this pair.
- Costs behind that: one 16-row exact verify 85.7 ms (8-row 45.3 ms; stock 16-row, not exact,
  67.6 ms); a 15-row parallel head pass 1.64 ms but this EAGLE-3 head drafts a 15-token chain in
  **22.0 ms** of sequential steps and accepts only 2.4 tokens per round. The block's economics need
  a block drafter (DFlash2/MTP) that fills 16 rows in one pass; none is installed for a local target.

**Limits**: the named Qwen3.8-27B + DFlash2 pair is not on this Mac (the 27B's MTP head has
`block_size` 3 and is not a 16-row drafter; no DFlash2 weights), so the real gate runs the same
code path on Qwen3-8B-4bit with the local EAGLE-3 speculator. The wide path is opt-in and slower
on that pair; a branching 16-row tree is not exact without a per-row KV gather and keeps the
re-verify rule.

## Cost model and planner

The planner maximises expected emitted tokens per millisecond of the round, using times measured on
this Mac:

- `verify(n, c)`: one target tree forward of `n` tokens at cache length `c`;
- `draft(w, c)`: one head step over `w` nodes, including the device-to-host read of their top-k.

Both are tables over widths, measured at two cache lengths and interpolated linearly in width and
in cache length (clamped at the ends). The expected accepted length of a tree is the sum over its
nodes of the probability that the node lies on the accepted path, estimated as `s · exp(score)`.
`s` is a per-load acceptance scale: the ratio of accepted to predicted tokens over completed rounds,
kept as an exponential moving average (weight 0.1, start 1, clamped to 0.25–1.5).

- **Width.** After each depth the planner computes, for every `M`, the rate
  `(1 + s·Σ top-M exp(score)) / (draft time so far + verify(M + 1, c))` and keeps the best. A
  frontier node is expanded only if `s·exp(score)` exceeds the best rate times the marginal verify
  cost of one more node; its children cannot be worth more than the node itself. At most `K`
  nodes expand per depth.
- **Depth.** Expansion continues while an optimistic next depth (every expanded node's probability
  mass added to the tree, at the cost of one more head step) would beat the best rate, up to the
  maximum depth.
- **Fixed bounds.** `k = 4` children per node, `K ≤ 8` expanded nodes per depth, depth ≤ 6,
  `M ≤ 48`. The planner chooses within them every round.
- **Fixed bounds.** `k ≤ 8` children per node, `K ≤ 8` expanded nodes per depth, depth ≤ 6,
  `M ≤ 48`. The planner chooses within them every round.
- **Branching (row 1689).** `k` is chosen per round from the table at the current cache length:
  8 when `verify(9) ≤ 1.5·verify(1)`, 4 when `verify(9) ≤ 3.5·verify(1)`, otherwise 2.

### Calibration

The **Calibrate** action (`calibrateDraftTree` on the Engine control channel, model = the loaded
alias or id) measures the tables on the loaded pair through the same tree code paths, on synthetic
token rows at cache lengths 256 and 2048, three timed repeats after a warm-up, median kept. It needs
the head loaded and no other request running, and holds the exclusive turn while it measures. The
table is saved as `{stateDirectory}/draft-tree-costs/<key>.json` (folder 0700, file 0600) where the
key is a SHA-256 of the target model identity, the head's weights identity (catalog id, size and
modification time), the chip name and the cost-model version. A later load of the same pair on the
same Mac reads it back; a table whose key fields differ is ignored. Deleting the file, or loading a
different head, target or chip, returns that pair to the chain. Calibrating again overwrites it.

No table means no tree: an uncalibrated pair keeps the row 603 chain, so nothing changes for
existing users until they calibrate.

## Admission and fallback

The tree path serves a request only when all of these hold; otherwise the request takes the row 603
chain (or the plain target, as before):

- the loaded MTP head implements `NativeDraftTreeHead` (EAGLE-3 or shortlist drafter) and its pair
  has a cost table;
- the request is eligible for MTP and greedy: temperature 0, no top-p/top-k/min-p, no repetition,
  presence or frequency penalty (the parallel-candidate rule). A `seed` is allowed while the
  temperature is 0 (row 2137): greedy output is the target's argmax at every position and never
  reads the sampler, so a seeded greedy request's tokens are the same with or without the tree, and
  the exact-verification rules below keep them equal to plain decoding's;
- every target cache layer is either plain `KVCacheSimple` (plain attention targets) or a fresh
  hybrid combination of `KVCacheSimple` full-attention layers and `MambaCache` Gated-DeltaNet
  layers (row 1689/2225 hybrid targets; quantized or rotating KV caches remain refused).

A seeded *sampled* request (temperature above 0, with a `seed`, no penalties) is admitted by row
2138's keyed-acceptance walk. Sampled unseeded requests keep the chain: tree verification here does
not implement multi-candidate rejection sampling. Fail-closed rules: an unsupported cache
(`QuantizedKVCache`, `RotatingKVCache`, non-fresh cache), an unsupported head, or a missing feature
emission refuses the tree before any output (resetting any touched cache layers cleanly), and the
request runs on the chain instead. The tree never streams a token the target did not choose.

## Telemetry

The request's `GenerateCompletionInfo` reports proposed = tree nodes verified, accepted = accepted
path nodes, one target call per round, head calls = expansion steps plus commits, verified positions
= `M + 1` per round, and emitted = accepted + 1 per round. Tree acceptance ratios are therefore not
comparable with chain ratios; the receipts report accepted tokens per round alongside them.

## Correctness gate

- Swift fixture tests (tiny random Qwen3 target and head): the patched forward with per-token
  positions equals ordinary sequential decoding on a chain; tree decoding equals plain greedy
  decoding token for token for several prompts, output budgets and planner bounds, including forced
  off-chain acceptances that need compaction; seeded sampled requests are never routed to the tree
  while seeded greedy requests are admitted (row 2137); the planner's width/depth choices follow the
  cost table; the cost table round-trips and a mismatched key is ignored.
- Real model (env-gated, never downloads): greedy tree output must equal plain greedy decoding. A
  first divergence counts as a pass only where the plain reference itself records a near-tie (top-2
  logit margin ≤ 1 bf16 ULP at that magnitude), the row 1633 owner rule; any other divergence
  fails. Seeded requests run through the chain and must equal plain decoding under the row 504
  majority gate.
- No speed is claimed without a same-build, same-prompt measurement of plain, chain and tree on
  this Mac, recorded at concurrency 1 and 2.

## Row 2137: calibrated budget gate

The calibrated budget path is the ordinary tree round above: the best-first planner prices each
candidate width with the measured per-Mac cost table (`NativeDraftTreeCostTable`) and scales its
expected mass with the per-load online acceptance model (`NativeDraftTreeAcceptance`), on a request
the admission rule now lets through with a `seed` at temperature 0.

**Acceptance**

1. Admission (fixture): `NativeMTPGeneration.acceptsDraftTree` accepts a seeded greedy request
   (temperature 0, no filters or penalties) and still refuses seeded sampled (temperature above 0)
   and filtered requests, which keep row 504's sequential chain.
2. Real gate (env-gated, never downloads): with
   `ORVLET_DRAFT_TREE_TARGET` / `ORVLET_DRAFT_TREE_HEAD` set, one 512-token code reply
   (`ORVLET_DRAFT_TREE_ROW2137_TOKENS`, default 512, `seed = 2137`) runs through plain greedy
   decoding, the seeded-sequential chain, the batched fixed-shape chain (block size 4) and the
   calibrated tree on this Mac. All three speculative runs must be token-identical to plain
   decoding, and the calibrated tree's decode time must be at most 1/1.08 of the seeded
   fixed-shape chain's and at most 1/1.08 of the batched fixed-shape chain's. The receipt records
   the measured cost table, seconds and ratios as `[row2137]` JSON lines.

**Executed** (2026-10-29, Apple M5 Max; full log and receipt
`docs/parity-workstreams/receipts/k1a-20261029/2137/`)

- `swift build --build-tests`: exit 0.
- `swift test --skip-build --filter 'NativeDraftTreeCalibratedBudgetRow2137Tests|NativeDraftTreeTests'`:
  13/13 pass in 48.1 s (fixture admission + refusal tests, cost-table round trip, calibration
  through the tree paths, iterator refusals).
- Real gate (`ORVLET_DRAFT_TREE_TARGET` = Qwen3-8B-4bit, `ORVLET_DRAFT_TREE_HEAD` = RedHatAI
  Qwen3-8B-speculator.eagle3, both local; 512-token code reply, `seed = 2137`): calibration
  measured the per-Mac table in 12.117 s (verify widths 1-64 at contexts 256/2048, draft widths
  1-8; Apple M5 Max); plain 12.196 s; seeded fixed-shape chain (row 504) 12.251 s; batched
  fixed-shape chain (block size 4) 3.933 s; calibrated tree 4.628 s over 93 rounds with 420
  accepted nodes (4.52 per round, mean verified width 5.81, acceptance scale 0.9545). All three
  speculative replies were token-identical to plain decoding at the same seed. The calibrated
  tree ran **2.65x faster than the current seeded fixed-shape chain** (the path a seeded greedy
  request took before row 2137) and 0.85x the batched chain, which is logged as the unseeded
  reference above (a seeded request cannot take it today).

- **Not run**: Qwen3.8-27B 4-bit as the row's named target — no EAGLE-3/shortlist head for that
  target exists on this Mac and downloads are forbidden; the gate runs the same code path on
  Qwen3-8B-4bit with the RedHatAI Qwen3-8B EAGLE-3 speculator (both local). Hybrid
  Gated-DeltaNet targets stay out of tree scope (row 1689 remaining).

## Sampled tree acceptance (row 2138)

A seeded *sampled* request (temperature above 0, a `seed`, no penalty processors) now takes the
tree: admission above admits it, and the round's accept walk compares each visited row against
**the target's own sample drawn from a (seed, position)-keyed random number** rather than an
argmax. Mechanism:

- Plain decoding's draw for emission index `i` is the (i + 1)-th split of `MLXRandom.key(seed)`
  consumed by `GenerateParameters(seed:).sampler()` (one split per sampled token, exactly).
  `NativeSeededAcceptance` reproduces that stream — same split order, same TopPSampler filter
  branch, same `categorical` over the key — so its draw at a position is plain decoding's draw.
- The walk visits rows in path order (= emission order) and consumes exactly one keyed draw per
  visited row; the row the walk stopped at supplies the bonus. When the path is off-prefix or too
  wide, the chain re-verify re-derives each row's sample from its **cached key** over the exact
  chain logits — no new split, so the stream stays aligned — and the accepted prefix and bonus are
  recomputed exactly as the greedy re-verify does. On-prefix rows are already exact (the row 1689
  rules), so no re-derive is needed there.
- The target's verify rows are kept uncast; filters replicate the library's order (top-p → min-p →
  top-k on the logSoftmax'd row, temperature last), matching the plain sampler bit for bit.

**Acceptance tests** (`NativeSeededAcceptanceRow2138Tests`, no real weights): keyed draws equal
`parameters.sampler()` for both branches; the accept walk calls the target exactly once per
visited row in path order and the greedy and closure walks agree; a seeded reply of the tiny
random Qwen3 + EAGLE-3 pair is byte-identical to plain sampled decoding at temperature 0.6 with
and without top-p, over a prompt of four tokens and a 48-token budget. Real-weight gate: the same
test with `ORVLET_DRAFT_TREE_TARGET` = Qwen3-8B-4bit and `ORVLET_DRAFT_TREE_HEAD` = the RedHatAI
Qwen3-8B EAGLE-3 speculator (marked as the missing run in the row 2138 receipt for this session).

**Limits**: penalties and controls keep the chain (the tree applies no processors); unseeded
sampled requests keep the chain's lossless rule; hybrid Gated-DeltaNet targets stay out of tree
scope (row 1689).

## Row 2225: schedule-independent verification

Verifying the same tokens under different draft-tree schedules must not change a single number the
target computes: the reply is independent of the tree's shape and of which other rows share its
forward.

Mechanism (already how the verifier works; this section pins it as an acceptance):

- Each verify row carries its own rotary position from the tree's depths (`positions = cacheLength
  + depth`) and its own ancestor-only attention mask (`ancestorMask`), so a row's keys sit at the
  same indices and attend the same values no matter which other slots ride in the forward —
  attention chunk boundaries are fixed by position alone, never by slot order or schedule.
- The target's linear, norm and attention kernels run row-wise over the co-batched slots, and every
  routed expert of a mixture model runs row-independently: a row's value does not depend on how
  many other rows the schedule batches with it. (Row 1691 qualifies the same property leaf by leaf
  for batch-invariant loads; this row requires it of tree verification itself.)

**Acceptance** (`NativeDraftTreeScheduleIndependenceRow2225Tests`):

1. Fixture (tiny random Qwen3, no weights): one prompt prefill, then the *same* on-path tokens
   verified under three schedules that differ only in which extra sibling slots are co-batched (a
   pure chain, a star-across-the-prefix tree, and a deeper irregular tree). For every on-path row:
   the verify logits are bitwise identical across all three schedules, and every captured
   per-layer hidden state (each decoder layer's input, via the DFlash capture norms) hashes to the
   same SHA-256 across all three.
2. Real gate (env-gated, never downloads): the same three-schedule identity on an installed Qwen3
   target (`ORVLET_DRAFT_TREE_TARGET`; no head is needed — the fixture sets the auxiliary feature
   layers directly).
3. Routed experts (env-gated): `ORVLET_ROW2225_MOE_FOLDER` names an installed mixture-of-experts
   target; the same rows forwarded alone and co-batched at widths 2, 4 and 8 must give bitwise
   equal logits for row 0, proving routed experts run row-independently on real weights.

**Limits**: the named row model (Qwen3.6-35B-A3B) is not on this Mac's disk, so the real gates run
on the installed substitutes named in the row receipt and the exact missing commands are recorded
there; the fixture proves the schedule mechanism, not that specific checkpoint's kernels; hybrid
Gated-DeltaNet state is excluded (row 1689).

**Executed** (rows 2138 and 2225, 2026-10-30, Apple M5 Max): `build --build-tests`
exit 0; the final 40-test run shows every seeded-acceptance proof green (see the row 2138
receipt) and the row 2225 fixture failing with 14 issues — chain/star and chain/wide differ at
path row 2 logits and at layers 1–6 path-row hidden hashes (layer 0 and layer 7 match), so the
bitwise schedule-independence claim is PARTIAL pending kernel-level work; see the row 2225
receipt for the exact failing comparison and the named-but-not-run real gates
(`ORVLET_DRAFT_TREE_TARGET`, `ORVLET_ROW2225_MOE_FOLDER`; the named Qwen3.6-35B-A3B weights are
not on this Mac). The chain-shaped plain shortcut removal above is the production change this
row required.

## Tree GatedDeltaNet state (row 1689)

**2026-11-09 (row 2225)** implemented the low-level per-slot state, tree
recurrence kernel (`GatedDelta.swift`), `Qwen35GatedDeltaNet.forwardTree`, and gathered attention,
passing on real Qwen3.5-2B, Qwen3.6-35B-A3B and Qwen3.8-27B weights
(`specs/orvlet-engine-hybrid-row-exact-verify-row-2225.md`, "Tree verification on a hybrid target").

**2026-12-21 (row 1689 completion on CPU/engine layer):**
- Added standalone, arbitrary-tree, pure-MLX (CPU + GPU) `NativeTreeGDN` (`NativeTreeGDN.swift`)
  implementing ancestor-only causal depthwise conv1d + float32 GatedDeltaNet recurrence +
  transactional `MambaCache` commit/rollback for arbitrary rooted trees `(tokens, parentIndices,
  depths)` of any node count `N ≥ 1`, depth `1..6+`, kernel size `K ≥ 1`, and GQA head geometry
  `(Hk, Hv, Dk, Dv)` including zero gates.
- Wired hybrid caches (`KVCacheSimple` + `MambaCache`) end-to-end into `NativeDraftTreeTarget`
  (including root-only `layout.count == 0` transactional verify/rollback and `Qwen35LayerCapture`
  auxiliary feature capture for multi-layer feature heads), `NativeDraftTreeIterator` (prefill,
  tree round, accept/commit, full rollback, and chain re-verify with prefix checkpoint restoration),
  and `NativeDraftTreeCalibration` (timing hybrid verify widths with clean rollback between
  repeats).
- Closed and synthetically proved the 3-ULP real-gate divergence classification above (pure-CPU
  proof in `NativeTreeGDNRow1689Tests`, matching the 2026-10-24 real EAGLE-3 gate 13/13 identical /
  0 near-ties receipt `docs/parity-workstreams/receipts/1689-exact-tree-verify-20261024/`).
- **Still external to this change (GPU / checkpoint qualification):** training/qualifying a real
  shortlist draft head checkpoint for a local Qwen3.5/3.6/3.8 hybrid target (row 1690) and running
  the 13-prompt × 192-token real hybrid end-to-end gate on that pair.

### Ownership and invariants

- **Single state owner:** the target cache array (`[KVCache]` wrapped as `NativeDraftTreeTarget.HybridCaches`)
  remains the sole owner of committed attention KV and GDN `(conv, recurrent)` state. Per-slot
  speculative states live only for the duration of one verify round (stored as `MambaCache`
  speculative checkpoints or inside `NativeTreeGDN.LayerVerification`) and are cleared on commit or
  rollback; no second shadow cache persists across rounds.
- **Strict ancestor-only lineage (no sibling leakage):** for every slot `s` with parent `p`
  (`-1` for the root):
  - `convWindow_s = last(K, preRoundConvState + pathProjectedRows(root -> s))` where `K` is the
    conv kernel size; `convOut_s = silu(depthwiseConv(convWindow_s))` using `decodeConv`'s
    sequential float32 tap accumulation order for bf16/f16; post-step conv state is
    `convWindow_s[1...]`.
  - `recurrent_s = gatedDeltaUpdate(q_s, k_s, v_s, g_s, beta_s, state: recurrent_p)` in float32,
    starting strictly from the parent's state (`preRoundRecurrent` for the root), never from the
    previous slot in batch order.
- **Transactional verify, commit, and rollback:**
  - `verify(HybridCaches)` leaves `MambaCache[0]`/`[1]` at the pre-round state (including for
    root-only `layout.count == 0`) and records one `(conv, recurrent)` checkpoint per slot.
  - `compact(HybridCaches, layout:keep:)` with non-empty root path `keep` installs the accepted
    leaf's exact `(conv, recurrent)` state into every `MambaCache`, advances by `keep.count`, and
    compacts every `KVCacheSimple` to `keep`.
  - `compact(HybridCaches, layout:keep: [])` (full reject / error / pre-reverify rollback) clears
    speculative checkpoints, leaves every `MambaCache` at its exact unmodified pre-round
    `(conv, recurrent)` state, and trims all `layout.count + 1` appended entries from every
    `KVCacheSimple`.
- **Hybrid chain re-verify:** when a hybrid round requires re-verification (`seeded != nil`,
  `layout.count + 1 > exactRows`, or `context ≥ 1024`), the tree verify is rolled back via
  `compact(hybrid, layout: layout, keep: [])`, pre-reverify recurrent state is snapshotted, and
  `[root] + acceptedTokens` runs through `NativeRowExactAttentionCache.wrapping` +
  `OrvletGatedDeltaKernel.$sequentialSteps` + `mtpCacheCheckpointIndexKey`. If re-verification
  shortens the accepted prefix, each `MambaCache` restores its exact prefix checkpoint.
- **Feature capture on hybrid targets:** when a `NativeDraftTreeHead` declares `treeAuxiliaryLayers`
  (e.g. `NativeShortlistDrafter` / `NativeEagle3Drafter`) on a `Qwen35TextModel`, forwards run
  under `Qwen35LayerCapture` to capture the three exact residual streams `[1, slots, 3·H]`; heads
  with `treeAuxiliaryLayers == nil` consume `mtpLastHiddenStatesKey` (`[1, slots, H]`) directly.
- **Failure semantics:** any non-fresh cache, unsupported cache type (`QuantizedKVCache`,
  `RotatingKVCache`), invalid tree topology, or missing feature emission fails closed with
  `CoreFailure` and resets touched cache layers cleanly before returning.

### Acceptance and tests

- Pure-CPU differential suite (`NativeTreeGDNRow1689Tests`, `Device.withDefaultDevice(.cpu)`):
  - `NativeTreeGDN` conv1d + recurrence on arbitrary rooted trees (depths 1..6, unsorted caller
    orders, kernel sizes 1/2/4/6, GQA head ratios, zero gates): exact match vs sequential 1-token
    execution for every node, `0.0` sibling leakage under ±1000 sibling perturbation, partial/leaf
    commit into `MambaCache`, exact pre-round rollback on reject, multi-round sequential equivalence,
    and cross-check against `NativeTreeWYTwigGDN(.mlxReference)`.
  - End-to-end hybrid `Qwen35TextModel` + `NativeShortlistDrafter` on CPU: branching trees up to
    depth 6, root-only verify/rollback, partial & off-prefix compaction, full rollback, multi-round
    `NativeDraftTreeIterator` token-for-token and final-cache equivalence vs plain 1-token decoding
    (greedy, forced re-verify, and seeded sampled), hybrid `NativeDraftTreeCalibration.measure`,
    and fail-closed refusals.
  - 3-ULP divergence classification tests: 32-lane strided SDPA lane-shift reproduction (1-ULP per
    layer compounding to ≥ 3 bf16 ULP) + `0.0` elimination via logical-order `visibleSlots` gather,
    plus TF32 vs FP32 matmul, `decodeConv` accumulation order, and TreeWY float64 reconstruction.
- Real-checkpoint GPU gates (separate GPU lane): `NativeHybridTreeVerifyRow2225Tests` (already
  passed on Qwen3.5-2B, Qwen3.6-35B-A3B, Qwen3.8-27B in `row2225-20261109-hard-engine`),
  `NativeDraftTreeModelTests` (already passed 13/13 identical on Qwen3-8B-4bit in
  `1689-exact-tree-verify-20261024`), and future 13-prompt × 192-token real hybrid end-to-end gate
  once a hybrid shortlist drafter is trained.
