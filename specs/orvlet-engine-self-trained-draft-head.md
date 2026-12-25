# Idle self-trained draft head (row 2765)

While the Mac is idle, the Orvlet Engine trains a small draft head for the loaded model on the target's own logged
outputs from the user's sessions. Everything stays strictly local on this Mac with zero telemetry and zero network
egress. The feature is on by default with an explicit opt-out and a Reset/Remove control. Every drafted token is
verified by the frozen target model, so emitted output is token-for-token unchanged; only speculative acceptance and
verification efficiency change.

## Ownership and boundaries

- **Main (`packages/desktop/src/main/`)** owns the persisted user preference (`orvletEngineDraftHeadSelfTraining`,
  default `true` = opt-out). Main includes `draftHeadSelfTraining` in the `hello` and `configure` control messages
  built through `buildOrvletEngineOptions`, forwards explicit reset requests (`resetDraftHeadSelfTraining`) over stdio
  when the engine is running, and removes persisted `{stateDirectory}/draft-heads/` files directly when the engine is
  stopped so users can always clear learned artifacts without starting the engine. Main never reads corpus tokens or
  weight tensors.
- **Local Host / CLI model adapter (`apps/orvlet-cli/packages/adapters/src/model/`)** owns per-session privacy
  classification for outgoing Orvlet Engine HTTP requests. The eligibility fetch sets
  `orvlet_draft_training_excluded: true` whenever the active invocation is:
  - a phone-local conversation (`phoneLocalOnly === true`, row 1706),
  - an ephemeral, temporary, or unpersisted chat (`engineSessionWipeEligible === true` or
    `cachePersistenceAllowed !== true`), or
  - a privacy-filtered / redacted request (`privacyFilterActive === true`, set around requests handled by
    `withPrivacyFilter`).
  The field is private to the loopback Orvlet Engine endpoint and is stripped before any non-Orvlet-Engine provider
  request.
- **Orvlet Engine (`EngineModelHost`, `NativeMLXEngine`, `NativeAPIGeneration`, `NativeDraftHeadSelfTraining`,
  `NativeDraftHeadStore`, `NativeDraftHeadTrainer`, `NativeDraftHeadIterator`)** is the single owner of the session
  corpus, bounded disk persistence, per-checkpoint artifact storage, idle-time training scheduler, ship gate, and
  target-verified serving attachment. Base model weights in `modelsDirectory` or library folders are strictly read-only
  and are never modified or deleted.
- **Settings UI (`packages/ui/src/settings/local-models/EngineDraftHeadSelfTraining.tsx`, mounted in
  `OrvletEngineCard`)** reads engine status through `providerSettingsService.getOrvletEngineState()`, updates the
  opt-out setting through `settingService.update({ orvletEngineDraftHeadSelfTraining })`, and invokes
  `providerSettingsService.resetOrvletEngineDraftHeadSelfTraining()` for explicit artifact removal.

## Storage and per-checkpoint isolation

- Root directory: `{stateDirectory}/draft-heads/` (owner-only `0700` permissions, excluded from Time Machine backups).
  When `stateDirectory` is absent (for example in unit tests without disk state), the corpus and trained heads stay
  in memory only.
- **Checkpoint keying:** every corpus partition, round ledger, and saved draft head is keyed strictly by the target
  checkpoint's canonical identity (`LocalMLXModel.identity`, derived from resolved path, artifact file sizes, inodes,
  and modification times), never by display name or filesystem path alone. Its on-disk folder is
  `{stateDirectory}/draft-heads/<sha256(checkpointIdentity)>/`. A draft head or corpus from one model or quantization
  can never be read, trained, or attached for another checkpoint.
- **Files per checkpoint directory:**
  - `corpus.json` (`0600`, atomic temp-file + rename): bounded list of `{ tokens: [Int], replyStart: Int }` token-ID
    samples only (never raw prompt/reply text). Bounded by both `tokenBudget` (default `200_000` tokens per checkpoint)
    and disk caps (`maxDiskBytesPerCheckpoint = 4 MiB`, `maxTotalDiskBytes = 32 MiB` across all checkpoints; oldest
    samples / least-recently-updated checkpoints are evicted first).
  - `head.safetensors` (`0600`, atomic temp-file + rename): float32 MLX arrays `wi` (`[2*d, d]`) and `wo` (`[d, d]`),
    written only when the ship gate passes.
  - `manifest.json` (`0600`, atomic temp-file + rename): schema version `1`, `checkpointIdentity`, `modelId`,
    `hiddenSize`, `vocabularySize`, `roundsCompleted`, `baselineRate`, `shippedRate`, `lastRoundRate`,
    `acceptanceDelta`, `corpusSamples`, `corpusTokens`, `verificationMode` (`batched` | `exact`), `headFile`,
    `headSha256`, `updatedAt`.

## Opt-out, capture, and removal invariants

- **Opt-out:** enabled by default unless disabled via settings (`orvletEngineDraftHeadSelfTraining: false`), control
  `hello` / `configure` (`draftHeadSelfTraining: false`), or env `ORVLET_ENGINE_DRAFT_HEAD_TRAINING=0`. Turning
  training off:
  1. Immediately cancels any queued or running idle training round.
  2. Suppresses all future corpus capture and idle training.
  3. Clears the in-memory corpus and removes persisted `corpus.json` files.
  4. Detaches any active session-learned draft head from resident engines so serving immediately uses plain target
     decoding.
- **Capture:** at completion of an ordinary MLX chat turn in `NativeAPIGeneration.generate`, `(promptTokens, replyTokens)`
  is recorded under the resident model's `checkpointIdentity` only when ALL hold:
  - `NativeDraftHeadSelfTraining.shared.enabled == true`,
  - `!request.draftTrainingExcluded` (excludes phone-local, ephemeral/private, and privacy-filtered/redacted chats),
  - `EngineCallerScope.current == nil` (owner's local sessions only; excludes LAN and external API-key callers),
  - `!EngineSelfTuning.isInternalProbe` (excludes benchmark, tuning, and canary probes),
  - `request.rawPrompt == nil`, `request.qualificationInputTokenIDs == nil`, `!request.oneShot`,
    `request.forcedReply == nil`, `request.forcedReplyTokens == nil`,
  - `calls.isEmpty`, `!text.isEmpty`, reply encodes to at least 2 tokens, and no image/audio/video media is present.
  Counts only may be logged; prompt and reply contents are never logged or transmitted.
- **Reset / Remove (`resetDraftHeadSelfTraining`):** cancels any running training round, deletes persisted corpus and
  draft-head artifacts under `{stateDirectory}/draft-heads/` (for one model checkpoint when specified, or all
  checkpoints when omitted), clears in-memory corpus/ledgers, and detaches active draft heads on resident engines.
  Base model weights are never touched.

## Idle-time scheduling and preemption

- **Idle gate (`NativeIdleTrainingGate`):** training may start and continue only when:
  - `enabled == true` (not opted out),
  - `activeRequests == 0` and no client request is queued (`!gateBusy`) and no tuning job is active,
  - elapsed time since last user/request activity `>= idleSeconds` (default `120` seconds; overrideable via
    `ORVLET_ENGINE_DRAFT_HEAD_IDLE_SECONDS` for local verification),
  - `!EnginePower.shared.backgroundPaused` (yields on Quiet mode, battery, battery drain, Low Power Mode, serious or
    critical thermal state),
  - `thermalState < 2` (nominal or fair only), and
  - `memoryPressure == 0` (normal only; yields immediately on warning or critical memory pressure).
- **Scheduling (`EngineModelHost`):** completing an eligible user turn on a resident model arms a single coalesced
  idle training task (`draftHeadTrainingTask`). Any incoming request (`prepareTurn`), memory-pressure warning/critical
  (`handleMemoryPressure`), model unload, opt-out (`configure`), explicit reset, or `shutdown` increments the
  preemption epoch and cancels the task immediately.
- **Non-blocking admission:** when the idle delay elapses, the host checks the idle gate and enters the turn gate via
  `gate.tryEnter(shared: false)` so background training never queues ahead of or delays a user request.
- **Per-step cancellation:** `NativeDraftHeadTrainer.runRound(shouldContinue:)` polls `shouldContinue()` before every
  Adam step (checking the preemption epoch, thermal state, power background pause, and memory pressure). An
  interrupted round stops at the next step boundary, records no ledger round, ships nothing, and leaves any previous
  verified draft head untouched.

## Head architecture, trainer, and ship gate

- **Head (`NativeDraftHead`):** depth-1 EAGLE-style residual head with `3 * d^2` float32 trainable parameters
  (`d` = target hidden size):
  `r = h + silu([h ; E(x_{i+1})] Wi) Wo`, `logits = r Wlm^T`,
  sharing the frozen target's input embedding `E` and output projection `Wlm` (never copied or modified). `Wo` starts
  at zero, giving a near-zero baseline on an untrained head. Dense (unquantized) tied or untied Qwen3 targets are
  supported; unsupported families or quantized embeddings/heads refuse cleanly with a reason and never fail serving.
- **Trainer (`NativeDraftHeadTrainer`):** runs frozen teacher-forced target passes over corpus samples to build
  `(h_i, x_{i+1}) -> x_{i+2}` examples labelled on reply positions only, holds out every `heldOutEvery`-th sample
  (default 5), and runs bounded float32 Adam steps per idle round (`stepsPerRound`, `batchSize`, `learningRate`).
  After each completed round, it measures held-out acceptance (head top-1 equals target's next-next token,
  `accepted / proposed`) on the held-out slice and records it in `NativeDraftHeadRoundLedger`.
- **Atomic ship gate:** a candidate head replaces the incumbent only when:
  1. the round finished uninterrupted,
  2. all candidate weights are finite (no NaN/Inf),
  3. `ledger.shouldShip(incumbentRate:)` returns `true` (held-out acceptance exceeds incumbent by at least
     `minimumGain`, default `0.01`, and did not regress from the previous round), and
  4. lossless verification qualification succeeds on a held-out sample (comparing `.batched` with
     `NativeRowExactAttentionCache` against plain single-token greedy decoding; if 2-row verification matches
     token-for-token it qualifies `.batched`, otherwise it qualifies `.exact` so serving output stays 100% identical).
  On approval, `head.safetensors` and `manifest.json` are written atomically via temp file + rename and attached to the
  resident `NativeMLXEngine`. On rejection, the previous verified head on disk and in memory stays completely intact.

## Target-verified serving and automatic fallback

- On `NativeMLXEngine.load`, when `draftHeadSelfTraining` is enabled and no explicit `draftModel`, `mtp`, `dflashDraft`,
  `dsparkDraft`, or `mtpHeadDraft` is loaded, the engine inspects `{stateDirectory}/draft-heads/<sha256(identity)>/`.
  It attaches the saved head only if `manifest.json` matches `selection.identity`, `hiddenSize`, and `vocabularySize`,
  `head.safetensors` matches `headSha256`, tensor shapes match `[2*d, d]` and `[d, d]`, and all weights are finite.
  Any mismatch or corruption logs a warning and falls back cleanly to plain target decoding.
- During `NativeAPIGeneration.generate`, an attached session-learned head serves via `NativeDraftHeadIterator` when
  `draftHeadSelfTraining` is enabled, `request.speculationRequest != .off`, no other speculative path is active, and
  `NativeDraftHeadIterator.accepts(request)` holds (greedy `temperature == 0`, no penalties/DRY/controls/logprobs/
  structured output/thinking/media, non-Harmony, no tool grammar constraint, trimmable full-precision KV cache).
- Every emitted token is the target model's own argmax:
  - `.batched` verification runs one 2-token forward `[pending, draft]` through `NativeRowExactAttentionCache`,
    accepting `draft` iff `verified[0] == draft` and trimming 1 KV position on rejection.
  - `.exact` verification runs one-token-at-a-time forwards identical to plain decoding, accepting `draft` iff the
    target's own argmax equals it.
- If the draft head produces a non-finite value or out-of-range token id, or is removed/disabled, the iterator
  immediately falls back to plain target decoding for the rest of the turn and detaches the head cleanly.
- Verified counts (`roundCount`, `draftTokenCount`, `acceptedDraftTokenCount`, `rejectedDraftTokenCount`,
  `targetModelCallCount`, `draftModelCallCount`, `targetVerifiedTokenCount`, `emittedTokenCount`) are reported through
  `SpeculativeDecodingTelemetry` and aggregated into `EngineStatus.draftHeadSelfTraining`.

## Verification

- **Swift CPU/synthetic unit & integration tests (`NativeDraftHeadSelfTrainingRow2765Tests`,
  `NativeDraftHeadTrainerRow2765Tests`):**
  - Opt-out suppresses corpus capture, clears in-memory and on-disk corpus, prevents training, and detaches active head.
  - Privacy exclusion (`orvlet_draft_training_excluded: true`) suppresses capture on private/redacted/phone-local turns.
  - Per-checkpoint isolation and bounded token + disk-byte budgets evict oldest samples without touching other models.
  - Idle gate defers while active, busy, warm (`thermalState >= 2`), under memory pressure (`memoryPressure > 0`), or
    background-paused; triggers once idle; cancels cleanly on incoming activity or pressure.
  - Trainer on synthetic deterministic tiny Qwen3 (CPU stream) produces a real `head.safetensors` + `manifest.json`
    artifact whose held-out acceptance rises across rounds, whose verified speculative output (both standalone and via
    `NativeDraftHeadIterator`) is 100% token-for-token identical to plain greedy decoding, and whose reload verifies
    SHA-256 and falls back automatically on tampering/corruption.
  - Ship gate rejects non-improving or regressed rounds and preserves the previous verified head intact; Reset/Remove
    deletes learned artifacts without touching base model weights.
- **TypeScript / Host / UI tests:**
  - `packages/shared` options/status/request schemas and `buildOrvletEngineOptions` opt-out default (`true`) and
    explicit `false`.
  - `apps/orvlet-cli` adapter sets `orvlet_draft_training_excluded: true` for phone-local, ephemeral, and
    privacy-filtered chats and strips it for non-Orvlet-Engine endpoints.
  - `packages/ui` `EngineDraftHeadSelfTraining` toggle, status display (samples, rounds, acceptance delta, active head),
    and Reset/Remove action.
- **Real-weight GPU acceptance (serialized GPU lane, separate from CPU lane):**
  - `NativeDraftHeadRealWeightsRow2765Tests` (gated by `ORVLET_ROW2765_MODEL_FOLDER`), receipt at
    `docs/parity-workstreams/receipts/p4-spec-20261030/row2765/`.
