# Self-tuning engine with proven-safe changes (row 2763)

Builds on "Tune for this Mac" (`specs/engine-model-tuning.md`). The Engine tries engine settings on a fixed workload and
keeps a change only when it is provably safe and measurably faster; a later regression undoes it; the user sees what was
adopted and what was refused, and why. Nothing is uploaded and no setting changes without a recorded A/B.

## Rules (`EngineSelfTuning`, Swift, pure)

- **Frozen state:** an A/B uses one prompt set (`promptSetID`), one seed and greedy decoding for both arms, and the same
  repeat count. The host reloads the model per arm; the logic receives only each arm's outputs and speed samples.
- **Output-hash gate:** each arm's outputs (token ids per prompt, length-prefixed) are hashed with SHA-256. Different
  hashes reject the candidate regardless of speed.
- **Adopt only on a measured win:** same hash, at least 3 repeats per arm, median gain at least 3 % and larger than the
  larger of the two arms' noise bands (relative range of the repeats). Anything else is rejected with a fixed reason
  (`outputsDiffer`, `tooFewRepeats`, `slower`, `belowMinimumGain`, `belowNoise`).
- **Canary and automatic rollback:** an adopted setting is re-run later on the same frozen prompts. It regresses when its
  hash changed, or its median speed fell more than 5 % and more than the combined noise below the adopted measurement.
  A regression writes a `rolledBack` entry; the setting in force is replayed from the history (`inForce`), so a rollback
  restores the previous adopted setting or the defaults.
- **History:** `<state dir>/tuning/history-<sha256 of model identity>.json`, entries oldest first, capped at 200, each with
  the knobs, verdict, reason, gain and noise percent, both hashes and the prompt-set id. Engine control method
  `tuneHistory {model}` returns it; the wire action is `history` (`orvletEngineTuningRequestSchema`).
- Ported ideas (frozen state, hash gate, interleaved repeats) come from an earlier engine project's A/B scripts; no code is copied,
  so there is no third-party notice.

## App

Settings -> Local models -> Orvlet Engine -> model row -> Tune for this Mac shows a **Tuning history** list under the
result, newest first: verdict (Adopted, Rejected, Rolled back), settings, gain and noise, reason, date. The panel reads it
through `providerSettingsService.orvletEngineTuning({action: "history"})` (hook `useTuningHistory`).

## State ownership and invariants (updated 2026-11-15)

- **Single mutable-state owner (`EngineModelHost`):** the `EngineModelHost` actor owns resident `EngineModelSlot` entries,
  the active tuning job (`modelTuning`, `modelTuningTask`, `autoSelfTuningRunning`), and the idle self-tuning timer
  (`autoSelfTuningTask`, `autoSelfTuningGeneration`). `EngineSelfTuning.HistoryStore` and `EngineSelfTuning.WorkloadStore`
  are file-backed stores under `<state dir>/tuning/` (`0700` directory, atomic writes).
- **Live-slot rollback invariant (`callerProfile` vs `profile`):** each `EngineModelSlot` stores both `callerProfile`
  (the `NativeLoadProfile` requested by the caller/preset before saved tuning and self-tuning are layered on) and the
  realized `profile`. Effective slot profiles are computed through one pure function,
  `EngineModelHost.effectiveSelfTuningProfile(callerProfile:saved:history:)`, which fills unset caller defaults from
  `saved` (`Tune for this Mac`) and overlays `EngineSelfTuning.inForce(history)`. Internal `tuningBypass` reloads preserve
  `callerProfile`. Rolling back an adopted entry therefore reloads the live slot from `callerProfile` + `saved` +
  remaining `inForce` history, clearing rolled-back knobs even when the rolled-back target field is `nil` in `Knobs`.
- **Real user workload capture and frozen replay (`WorkloadStore`):**
  - Completed non-internal chat turns (`complete` and `stream` when `!EngineSelfTuning.isInternalProbe`,
    `!request.oneShot`, `request.rawPrompt == nil`, `request.stageClocks == nil`, no qualification token probes, no
    multimodal attachments, and `qualitySearchDepth == 0`) record text turns into a capped 4-turn deduplicated ring
    buffer `<state dir>/tuning/workload-<sha256 of model identity>.json`. `EngineModelHost.verifyLoaded` also runs under
    `EngineSelfTuning.$isInternalProbe.withValue(true)` and `NativeLearnedResidency.$suppressRecording.withValue(true)`
    so post-load verification never pollutes `WorkloadStore` or `NativeLearnedResidency`, and `EngineBenchmark.measure`
    sets `request.allowsModelLoad = false` when `EngineSelfTuning.isInternalProbe` is true so preset defaults never
    reload over an arm's `effectiveProfile`.
  - Starting an A/B freezes the captured user workload into `<state dir>/tuning/promptset-<promptSetID>.json`
    (`promptSetID = "user-workload-<16-hex sha256>"`) and runs greedy, deterministic, multi-round comparisons on those
    exact frozen user turns. Explicit manual `tuneAB` calls on a freshly loaded model with zero captured user turns fall
    back to `orvlet-selftune-edit-chat-v1`.
  - `tuneCanary` (both automatic and manual) loads the exact frozen prompt set named by `adopted.promptSetID` so the
    canary compares against the identical user turns and output hash measured at adoption time. Both knob `tuneAB` and
    `tuneCanary` suppress `NativeLearnedResidency` recording so synthetic tuning rounds never fold into learned
    residency profiles.
- **Automatic idle scheduling and user-turn preemption:**
  - After each captured user turn, `EngineModelHost` schedules a single quiet-time timer (`ORVLET_ENGINE_AUTO_SELFTUNE_IDLE_SECONDS`,
    default `45` s when `stateDirectory` is configured; `<= 0` disables automatic runs).
  - When the quiet window elapses with `activeWork == 0`, `gate.isIdle`, `modelTuning.phase != .running`, the same slot
    still resident, and `!EnginePower.shared.backgroundPaused` (so Quiet mode, battery, Low Power Mode, and thermal
    throttling never run background probes or cause false duty-cycle rollbacks):
    1. If an adopted self-tuning entry is currently `inForce`, at least one new user turn completed since adoption or the
       last canary check, and `ORVLET_ENGINE_AUTO_SELFTUNE_CANARY_SECONDS` (default `300` s) has elapsed, the host
       automatically runs `startSelfTuningCanary(model:automatic: true)`.
    2. Otherwise, once at least `ORVLET_ENGINE_AUTO_SELFTUNE_MIN_TURNS` (default `2`) user turns have been captured, the
       host selects the next compatible candidate whose resulting knobs have not yet been judged in `history` and
       automatically runs `startSelfTuningAB(model:candidate:automatic: true)`.
  - Any incoming external request entering `prepareTurn` (`!EngineSelfTuning.isInternalProbe`) immediately cancels a
    waiting `autoSelfTuningTask` and preempts any running automatic job (`autoSelfTuningRunning == true`), restoring the
    effective `inForce` profile on cancellation so user turns never wait behind background tuning.

- **Active adopted stack and rollback (`EngineSelfTuning.activeAdopted`):**
  - `EngineSelfTuning.inForce` and `EngineSelfTuning.activeAdopted` share identical stack semantics: each `adopted`
    entry pushes onto the active stack and each `rolledBack` entry pops the top entry. When adoption `A` is followed by
    adoption `B` and `B` rolls back, `activeAdopted(history)` returns `A` so subsequent automatic or manual canary checks
    validate `A` against `A.promptSetID` and `A.arm`.
  - When the active adopted entry carries `learnedResidencyPlan` (row 2767), `EngineSelfTuning.rollback(of:...)`
    preserves `learnedResidencyPlan` on the `rolledBack` entry, `startSelfTuningCanary` marks the persisted
    `NativeLearnedResidency.Profile.adoption` verdict as `rolledBack`, and the host unloads and reloads the slot so the
    regressed residency plan stops applying immediately.
- **Effective flag governance (`EngineEffectiveFlags`):** `ORVLET_ENGINE_AUTO_SELFTUNE_IDLE_SECONDS`,
  `ORVLET_ENGINE_AUTO_SELFTUNE_CANARY_SECONDS`, and `ORVLET_ENGINE_AUTO_SELFTUNE_MIN_TURNS` are registered in
  `EngineEffectiveFlags.known` so startup flag validation emits zero false unknown-setting notices.

## The host job (`EngineSelfTuningJobRow2763.swift`)

- **Run safe A/B** (`tuneAB {model, tuningCandidate}` and automatic idle A/B): reloads the model once per arm from
  `slot.callerProfile`, runs the frozen user prompt set (`user-workload-<sha256>`, or `orvlet-selftune-edit-chat-v1` on
  manual invocation before any user turn) greedily for 3 rounds, and takes one speed sample per round across all prompts
  in the set so the noise band reflects run-to-run variance. `EngineSelfTuning.decide` judges it; the entry is appended
  and `effectiveSelfTuningProfile` is applied to the live slot. Candidates: `prompt-lookup`, `mtp`, `compiled-graphs`,
  `native-path`, `mlock`, and `learned-residency` (row 2767).
- **Re-check adopted setting** (`tuneCanary {model}` and automatic idle canary): re-runs `EngineSelfTuning.activeAdopted(history)`
  on `adopted.promptSetID` and compares against `adopted.arm` (unloading first when `adopted.learnedResidencyPlan != nil`
  so the active residency policy is freshly applied). A real regression appends a `rolledBack` entry, marks any active
  `learnedResidencyPlan` adoption as `rolledBack`, and reloads `effectiveSelfTuningProfile` onto the live slot.
- **Inspection & status**: `tuneHistory {model}` returns `entries` (including optional `learnedResidencyPlan` rendered by
  `TuningHistoryList` in `packages/ui/src/settings/local-models/TuningHistoryList.tsx`) together with `inForce`,
  `liveProfile`, `callerProfile`, and `capturedTurns`; progress reports through `tuneStatus` (`stage: "ab"`).

## Executed

- **Swift unit suite (`EngineSelfTuningRow2763Tests`):** `17/17` passed (`docs/parity-workstreams/receipts/row2763-20261115/swift-tests.log`), covering `decide`, `canaryRegressed`, `inForce`, `activeAdopted` stack restoration, `rollback` `learnedResidencyPlan` preservation, `HistoryStore` persistence/capping, `effectiveSelfTuningProfile` live-slot rollback knob removal, `WorkloadStore` deduplicated 4-turn ring buffer + `freeze` + path-traversal rejection, `nextUntriedSelfTuningCandidate`, and automatic idle/canary environment parsing.
- **UI unit suite (`packages/ui/test/tuningHistory.row2763.test.tsx`):** `3/3` passed (`docs/parity-workstreams/receipts/row2763-20261115/ui-unit-tests.log`).
- **Real-weight automatic self-tuning lifecycle (`tests/fixtures/self-tuning-auto.row2763.mjs`):** passed on Apple M5 Max (`docs/parity-workstreams/receipts/row2763-20261115/auto-lifecycle/result.json`) with zero `load`, `tuneAB`, or `tuneCanary` control RPCs and zero `engine.flag_notice` warnings:
  1. Sent two real `/v1/chat/completions` HTTP turns to `mlx-community--Llama-3.2-3B-Instruct-4bit` (`capturedTurns = 2`), froze `user-workload-feafcb40e22c5803`, and automatically adopted `promptLookupTokens = 8` (`+122%` speed, `1%` noise, matching greedy SHA-256 `ee3d9e1b...`, `liveProfile.promptLookupTokens = 8`).
  2. Sent a third real `/v1/chat/completions` HTTP turn; the next idle window automatically evaluated `compiledGraphs = true` and rejected it (`+0.2%` speed, `0.6%` noise, `< 3%` minimum gain) while keeping `liveProfile.promptLookupTokens = 8`.
  3. Sent a real `/v1/chat/completions` HTTP turn through batched preset alias `llama-batched` (`parallel = 4`); once idle, the automatic canary replayed `user-workload-feafcb40e22c5803`, detected the batched-decode slowdown beyond noise, appended `rolledBack`, and reloaded the live slot from `callerProfile` + `saved` so `liveProfile.promptLookupTokens` reverted from `8` to `0` while preserving `liveProfile.parallel = 4`.
  4. Sent two real `/v1/chat/completions` HTTP turns to a second checkpoint (`RecursiveSI--flint-int4`), froze `user-workload-f6602e511c3ae51c`, verified identical reasoning+text output hash, and automatically rejected `{ flintKernel: false, promptLookupTokens: 8 }` (`-53%` speed, `5%` noise), keeping the resident Flint megakernel active.
- **Real Electron UI acceptance (`tests/fixtures/self-tuning-history.row2763.mjs`):** passed on disposable profile + real `mlx-community--Llama-3.2-3B-Instruct-4bit` (`docs/parity-workstreams/receipts/row2763-20261115/ui/receipt.json`, screenshots `01-loaded.png`, `02-history.png`, `03-canary.png`), rendering `Adopted` and `Rejected` entries with gain, noise, reason, and canary re-check.

