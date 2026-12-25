# Learned residency and prefetch for experts, layers and prefixes (row 2767)

Status: built and verified on real streamed MoE weights (`specs/self-tuning-engine-row2763.md` gate).
Code: `NativeLearnedResidencyRow2767.swift` (profile, plan, store, session, registry),
`NativeJANGHExpertStoreRow1269.swift` and `NativeGemma4ExpertStoreRow1975.swift` (both streamed
`NativeRoutedExpertStoring` stores: recording, plan application, pinned pre-warm, scan-resistant
decode-hot vs probation admission, learned next-layer read-ahead depth),
`EngineLearnedResidencyJobRow2767.swift` (status op and frozen-state A/B job), hooks in
`MLXEngine.swift`, `EngineModelHost.swift`, `EngineSelfTuningRow2763.swift`,
`EngineSelfTuningJobRow2763.swift`, `NativeAutomaticPromptCache.swift`,
`AutomaticPromptCacheStore.swift`, `packages/shared/src/orvlet-engine-tuning.ts`, and
`packages/ui/src/settings/local-models/TuningHistoryList.tsx`.
Unit tests: `NativeLearnedResidencyRow2767Tests` and `EngineSelfTuningRow2763Tests`.

## Built behaviour

- Scope: loads whose routed experts stream from SSD through `NativeRoutedExpertStoring`
  (`NativeJANGHExpertStore` and `NativeGemma4ExpertStore`), plus cold prompt-cache prefix reuse on
  fully resident MLX models. Fully resident models read no expert from disk, so only prompt-length
  buckets and restored cold prompt-cache snapshots are recorded for them and `learnedResidency` says
  so.
- Recording: every MLX load begins a session (`Registry.begin`) when the engine has a state folder
  and `ORVLET_ENGINE_LEARNED_RESIDENCY` is not `0`. Every streamed routed call records its layer,
  whether it was a one-token decode call, its distinct experts and how many missed in the cache;
  each completed turn records its prompt-length bucket (`Session.notePrompt`), and each restored
  cold prompt-cache snapshot records its opaque digest file name and token length
  (`Registry.notePrefix`). Counts and opaque file names only — never prompt text or token ids.
  Internal post-load verification (`EngineModelHost.verifyLoaded`), knob A/Bs (`startSelfTuningAB`),
  and canary probes (`startSelfTuningCanary`) run with `NativeLearnedResidency.$suppressRecording`
  set to `true` so synthetic probes never pollute recorded user workloads or alter `plan.id`.
- Folding: the session folds into `<state dir>/residency/<sha256(chip|model identity)>.json`
  (`0600`) at unload and before an A/B (even when `expertStore` is `nil`, so resident cold prefix
  restores persist). A fold adds only what is new since the previous fold; only a load's first fold
  counts as a session. A/B arm loads (`arm != .automatic`) never fold, so the frozen prompts never
  teach the plan they test.
- Plan (`NativeLearnedResidency.plan`, deterministic): needs 2 sessions and 256 one-token routed
  calls (or repeated cold prefix restores). Per pool, `(layer, expert)` pairs used at least twice
  are ranked across the pool's layers; the top 75 % of the spare slots (`slots - layerExperts`, so a
  prefill sweep always has a full layer of unpinned staging/working slots) are pinned (never evicted
  by decode or prefill staging, pre-warmed before the first request up to
  `ORVLET_ENGINE_LEARNED_PREWARM_GB`, default a quarter of the cache and at most 8 GiB), and the
  remaining 25 % of spare slots enter as decode-hot (protected tier) instead of one-touch probation
  (eviction from measured reuse). Read-ahead depth rises to 2 or 3 layers when recorded read-ahead
  precision is at least 60 % or 80 % and misses remain, prefetching the next streamed layers'
  hottest uncached experts. Cold prompt-cache snapshots restored at least twice (up to four) are
  pre-warmed into the file cache at load (`F_RDADVISE`, a hint that never changes a restore).
- Adoption and canary rollback: the plan applies to an ordinary load only after the
  `learned-residency` A/B (control `tuneAB` with candidate `learned-residency`, or quiet-time
  automatic scheduling in `EngineSelfTuningJobRow2763.swift`) adopts it through
  `EngineSelfTuning.decide` (identical greedy output SHA-256, >= 3 repeats per arm, median gain >=
  3 % and above both arms' noise bands). Each arm starts from an unloaded slot so `.current` (plain
  cache) and `.learned` (candidate plan) build fresh pools. The decision is persisted to the
  residency profile (`adoption`) and to the tuning history (`learnedResidencyPlan`, rendered in
  `TuningHistoryList`). If a later canary (`tuneCanary` or automatic idle canary) regresses, a
  `rolledBack` entry with the same `learnedResidencyPlan` is appended, `profile.adoption.verdict`
  becomes `rolledBack`, and the live slot reloads with the plain cache policy.
- Status: control op `learnedResidency` reports sessions, counts, the candidate plan, whether it is
  applied and the last decision.

## Executed

- **Swift unit suites (`NativeLearnedResidencyRow2767Tests`, `NativeGemma4ExpertStreamingRow1975Tests`, `EngineSelfTuningRow2763Tests`, `EngineEffectiveFlagsRow2659Tests`):** `38/38` passed (`docs/parity-workstreams/receipts/row2763-20261115/swift-tests.log`), including `suppressRecordingSkipsInternalVerificationAndCanaryProbes`, `gemma4StoreRecordsReadsPinsPrefetchesAndKeepsScoresBitExact`, `planRanksAcrossLayersReservesPrefillSweepAndSplitsPinsFromHot`, `readAheadDepthRisesOnlyWhenMeasuredPrecisionSupportsIt`, and `profileRoundTripsAtPrivatePermissionsWithoutTextFields`.
- **Real-weight streamed MoE + cold prefix proof (`tests/fixtures/learned-residency-ab.row2767.mjs`, `docs/parity-workstreams/receipts/row2767-20261115/result.json`):** passed (`pass: true`) on Apple M5 Max across `mlx-community--gemma-4-26b-a4b-it-4bit-orvlet-pack` (`30` layers x `128` routed experts = `3,840` experts, `12.85 GB` expert pack streamed from SSD) and `mlx-community--Llama-3.2-3B-Instruct-4bit`:
  1. **Cold prompt-cache prefix recording & `F_RDADVISE` pre-warm plan (`regimes.coldPrefix`, `state-prefix/`):** Load 1 wrote a cold KV snapshot (`574cbd2f...-2e22ad70....safetensors`), Loads 2 & 3 restored all `308` prompt tokens across `unload` boundaries (`161 ms -> 65 ms / 69 ms`), folding `prefixes: 1`, `prewarmedPrefixes: 1`, `restores: 2` into the `0600` residency profile with zero prompt text.
  2. **Constrained streaming pool A/B adoption, cross-restart persistence, and canary rollback (`regimes.constrained`, `state-constrained/`):** Under a `10.8 GiB` budget (`1,202 / 3,840` expert slots, `prewarmGB = 4`), two workload sessions (`3,960` routed decode calls, `1,852` distinct experts) produced `planID = 64abf47504fb8b08` (`805` pinned experts, `269` decode-hot experts) in a `0600` profile containing zero prompt text. `tuneAB(learned-residency)` verified bit-identical greedy SHA-256 (`11b5cb862e294d0594874062c9ea61a18b7d954909466f8baa09bf1c3e022e07`) across 3 rounds per arm, cut misses per routed call from `1.130` to `0.777` (`-31.2%`), raised decode median from `5.39` to `6.54 tok/s` (`+21.3%` vs `11.5%` noise), and adopted the plan (`applied: true`). Restarting a fresh engine process verified automatic cross-restart application (`applied: true`, `planID: 64abf47504fb8b08`); tightening the budget to `7.4 GiB` (`111` slots) and running `tuneCanary` verified bit-identical SHA-256 (`11b5cb86...`) and rolled the plan back (`verdict: "rolledBack"`, `applied: false`, `pinnedExperts: 0`).
  3. **Within-noise rejection (`regimes.nearFloor`, `state-near-floor/`):** Under an ample `14.0 GiB` streaming budget (`2,229 / 3,840` expert slots, `prewarmGB = 0`, `1,575` candidate pinned experts), `tuneAB(learned-residency)` verified bit-identical greedy SHA-256 (`2236665d17de28359b73f8c24eebd9112da06087e215a857793bcbd58402027a`) and rejected `planID = 7ff50d2b4f66332e` (`+8.0%` gain vs `99.4%` cold-to-warm noise, `verdict: "rejected"`, `applied: false`).


