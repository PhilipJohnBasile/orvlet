# Per-request strategy bandit (row 2766)

A contextual bandit chooses the decoding strategy for each request across plain decode (`plain`), native MTP
(`mtp`, `mtp-d1`), DFlash drafting (`dflash`), prompt lookup (`promptLookup`), draft-tree widths (`tree-w7`,
`tree-w3`), and batching (`draft-batch`, `batched`, `batched-mtp`). It only chooses among strategies that verify
every drafted token with the target model, so it never changes greedy output; it changes speed only. Strategies
the loaded model or current request cannot run are excluded by admission.

## Ownership and boundaries
- **Single owner**: `NativeMLXEngine` owns the live `NativeStrategyBandit` instance for the currently loaded model
  identity (`strategyBandit` + `strategyBanditIdentity`). Pure contextual-bandit state transitions live in
  `NativeStrategyBandit`; admission, reward gating, local tracing, and durable storage live in
  `NativeStrategyRouting` (`NativeStrategyRouting.Store` actor).
- **One path**: `NativeMLXEngine.respondToAPI` routes every eligible MLX request through `routeStrategy` before the
  decoding branch and files finished measurements through `recordStrategyReward`. Fixed-arm benchmarks
  (`ORVLET_STRATEGY_FIXED=<name>`) traverse the exact same routing and execution path with learning off.
- **Migration and compatibility**: persisted JSON files at `<stateDirectory>/strategy-bandit/<identity>.json` keep
  the `[contextKey: [strategyName: {count, mean}]]` schema; new strategies or concurrent contexts (`.../batch`)
  simply populate additional keys without invalidating existing snapshots.

## Contract
- **Context**: prompt class (`code`, `prose`, `data`) x length bucket (`<=1K`, `<=4K`, `<=8K`, `>8K` estimated
  tokens) x arrival concurrency (`solo` = `<class>/<length>`, `concurrent` = `<class>/<length>/batch` when shared
  batch slots have another active or pending stream). Class comes from a deterministic text heuristic over the
  request's messages; no network and no auxiliary classifier model run.
- **Offered strategies and prior order**:
  - Short and medium prompts (`<=8K`): `tree-w7` (calibrated EAGLE-3/shortlist dynamic draft tree up to
    `min(7, exactRows - 1)` nodes / 8 verify rows), `tree-w3` (narrow calibrated tree up to 3 nodes / 4 verify
    rows), `mtp` (chain with adaptive round depth, `useTree = false`), `dflash` (DFlash 2 package or MTP-head
    DFlash), `draft-batch` (resident draft model with parallel candidate-row verify), `draft` (resident draft model
    with sequential verify), `plain` (direct single-stream decode), `promptLookup` (n-gram self-speculation up to
    `min(7, exactRows - 1)` proposals when `promptLookupTokens` is unset so verify blocks stay inside MLX's exact
    8-row window; admitted only when every model cache layer is trimmable, and kept active across single-turn chat
    suffixes whenever `promptTokens.count >= 4`), `mtp-d1` (MTP chain fixed at depth 1), `batched-mtp` (shared-slot
    MTP verify via `MLXDecodeBatchDriver`), and `batched` (shared-slot plain decode via `MLXDecodeBatchDriver`).
  - Long prompts (`>8K` estimated tokens, row 1723 prior): `plain` and `promptLookup` precede neural drafters
    (`tree-w7`, `tree-w3`, `mtp`, `dflash`, `draft-batch`, `draft`, `mtp-d1`, `batched-mtp`, `batched`) so the
    first pull avoids full-prompt drafter prefill before any neural arm is probed.
  - Parallel MLX loads (`mlxBatchSlots > 1`): whenever shared MLX decode slots are active on the loaded slot
    (`facts.batchSlotsServe == true`), `available` offers only shared-driver strategies (`batched-mtp`, `batched`,
    leading with `batched` on `>8K`) so even an initially solo stream enters `MLXDecodeBatchDriver` and never holds
    `ModelContainer.perform` across a full generation when a second stream arrives mid-turn; the context key still
    separates `<class>/<length>` from `<class>/<length>/batch`.
  - Per-context bandit supersedes static MTP speed/length gates: when `NativeStrategyRouting.Settings.active` is true,
    `NativeMTPGeneration.accepts` defers both `prefersPlainDecoding` (`>8K` cutoff) and the context-blind
    `NativeDraftSpeedGateRegistry` to `NativeStrategyRouting.available` and `NativeStrategyBandit`, so `>8K` prompts
    still try `plain`/`promptLookup` first while keeping MTP/tree arms eligible per `(promptClass, lengthBucket)`.
  - Warm prefix affinity: when a non-one-shot turn hits a retained partition cache (`keepsPrefix == true`) and no
    `ORVLET_STRATEGY_FIXED` override is set, `routeStrategy` yields (`nil`) so the conversation keeps its warm
    route cache instead of cold-prefilling to explore.
- **Reward**: measured end-to-end throughput (`outputTokens / wallSeconds`, prefill included, queueing before
  admission excluded), recorded only on successful completions with at least 16 output tokens. Cancelled or failed
  turns record nothing.
- **Safe online exploration**:
  - Every available strategy in a context is tried once in optimistic prior order (`count == 0`).
  - Thereafter, UCB1 scores `stat.mean / bestMean + c * sqrt(2 * ln(total) / stat.count)` with calibrated default
    exploration weight `c = 0.08` (matched to normalized GPU throughput variance).
  - Safe-exploration guard (`safetyFloorRatio = 0.65`, `reprobeInterval = 64`): once all available strategies in a
    context have at least one sample, strategies whose running mean falls below `65%` of the context's best mean
    are excluded from UCB exploration except on periodic drift re-probes (`total % 64 == 0`), bounding worst-case
    exploration regret on dominated arms while remaining responsive to workload shifts. A seeded PRNG breaks near-ties
    deterministically.
- **Enablement**:
  - **Default-on in production**: enabled automatically (`learns = true`) whenever a durable `strategyStore`
    (`stateDirectory`) is configured and neither `ORVLET_STRATEGY_BANDIT=0` nor `ORVLET_STRATEGY_FIXED` is set.
  - `ORVLET_STRATEGY_BANDIT=1` enables online learning even without a state directory; `ORVLET_STRATEGY_BANDIT=0`
    disables it; `ORVLET_STRATEGY_FIXED=<name>` pins one available strategy without learning; `ORVLET_STRATEGY_EXPLORATION`
    overrides `c`; `ORVLET_STRATEGY_TRACE=/abs/path.jsonl` appends one local JSONL line per routed turn (no prompt text).
- **Exactness ("never changes output")**:
  - Every offered strategy verifies drafted tokens with the target model; the bandit has no access to logits,
    samplers, or token streams.
  - `NativeDraftTreeIterator` prepares prompts on `NativePromptBoundary`'s fixed chunk schedule (`fixed-boundary-v4`
    with hidden-state emission) whenever `NativePromptSchedule.preparesItself(model)` holds, aligning prompt KV
    numerics across `plain`, `promptLookup`, `mtp`, `mtp-d1`, `tree-w3`, and `tree-w7` at all prompt lengths. Served
    draft-tree requests (`gatheredVerify = true`) verify short/medium-context (`<2,048` cached tokens, `<= exactRows`)
    tree blocks in a single forward via `NativeDraftTreeCacheView` with explicit `visibleSlots` (`mask: .none`, one
    query row per slot), avoiding a second chain re-verification forward on off-prefix branches or across MLX's
    1,024-token SDPA boundary while matching `plain` decoding bit for bit; when `mtp.draftTreeCosts` is present,
    `NativeMTPGeneration` also seeds `MTPRoundDepthPolicy` from that pair's calibrated marginal verify/draft costs
    instead of the 27B fallback constants.
  - Multi-row verification forwards in `NativePromptLookupIterator`, solo `MTPSpeculativeTokenIterator` (post-prefill),
    `NativeDraftTreeIterator` chain re-verification, `NativeSpeculativeGeneration` (`SpeculativeTokenIterator` and
    `NativeAdaptiveDraftIterator`, post-prefill), `NativeParallelDraftCandidateIterator` (`draft-batch` via
    `NativeRowOffsetKVCacheView: KVCacheAttentionProtocol` with `rowExact = true` on `mainModel`), and concurrent
    shared-slot `batched-mtp` (`MLXRowBatchAttentionCache.updateAndAttend` across shared rows plus
    `NativeRowExactAttentionCache` on lone verify rounds in `MLXDecodeBatchCoordinator.forwardMerged`) keep every
    verified target row on the same unmasked `[1, H_q, 1, D]` attention kernel and `MLXRowExactQuantizedMatvec`
    projection as `plain` and `batched` decoding, including past MLX's 1,024-token 2-pass SDPA boundary and `>8K`
    prompts. `MLXDecodeBatchCoordinator.chunkedPrefill` also chunks MTP prompt prefills on
    `NativePromptSchedule.standard(..., prefill: NativePromptBoundary.prefill, reservesFinalToken: true)` rather than a
    fixed 32-token slice so `batched` and `batched-mtp` produce identical prompt KV and Gated-DeltaNet recurrent states,
    and `MLXDecodeBatchModel.withTargetGraph` serializes CPU graph construction across target forwards and concurrent
    MTP drafters (`NativeSerializedMTPDrafter` / `NativeSerializedQwen35MTPDrafter`) so MLX `CompiledFunction` tracer
    swaps on shared target embeddings never race with concurrent draft graph assembly.

## Verification
- Unit and fixture suites: `NativeStrategyBanditRow2766Tests` and `NativeStrategyRoutingRow2766Tests` cover
  mixed-workload regret and throughput beat vs best fixed strategy, safe-exploration suppression of dominated arms
  with drift re-probing, `.over8K` plain-first prior ordering, solo vs parallel `batchSlotsServe` arm admission,
  default-on store enablement, reward floor, trace redaction, persistence round-trip, 2-branch
  `NativeRowOffsetKVCacheView` row-exact attention past 1,024 tokens, and multi-row `MLXRowBatchAttentionCache` /
  `MLXDecodeBatchModel` exactness across `batched` and `batched-mtp` (including concurrent hybrid Qwen3.5 Gated-DeltaNet
  schedules).
- Real-weight gates (receipt `docs/parity-workstreams/receipts/row2766-20261116/`):
  - Calibrated EAGLE-3 draft tree + MTP chain + promptLookup + plain mixed workload on `mlx-community--Qwen3-8B-4bit` +
    `RedHatAI--Qwen3-8B-speculator.eagle3` (`tree-w7`, `tree-w3`, `mtp`, `mtp-d1`, `promptLookup`, `plain`):
    default-on contextual bandit beats every single fixed strategy in aggregate `tok/s` with `0` greedy SHA-256
    mismatches across all arms and verified restart persistence.
  - Concurrent shared-slot batching (`batched-mtp`, `batched`) on `mlx-community--Qwen3.8-27B-4bit` (`parallel: 2`):
    routes concurrent streams onto `<class>/<length>/batch` (`batched` first on `>8K`), never changes greedy SHA-256
    outputs, and persists learned state across restart.
  - DFlash 2 + promptLookup + plain workload on `Nanbeige--Nanbeige4.3-33B-4bit` +
    `kapitsaprime--Nanbeige4.3-33B-DFlash2` (`dflash`, `promptLookup`, `plain`) and resident draft + parallel-candidate
    batching + promptLookup + plain workload on `mlx-community--Qwen3-8B-4bit` + `mlx-community--Qwen3-0.6B-4bit`
    (`draft-batch`, `draft`, `promptLookup`, `plain`): safe exploration suppresses dominated drafter arms on long or
    extract-heavy contexts and preserves `0` greedy SHA-256 mismatches across all 11 strategy names.
