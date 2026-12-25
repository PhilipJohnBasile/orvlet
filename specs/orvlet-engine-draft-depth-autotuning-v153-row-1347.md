# Orvlet Engine draft-model speculative depth autotuning (row 1347)

## Scope

This behavior applies to the Engine's existing MLX draft-model speculative decoding path. It does
not tune a model-native MTP head, GGUF speculative decoding, or Metal kernel launch parameters.
The MLX speculative iterator receives its proposal count when it is created, so a completed
request's feedback selects the depth for the next request; an in-flight iterator is never mutated.

## Ownership and behavior

- The loaded `NativeDraftModel` is the sole owner of the configured depth, the current in-memory
  depth, and the measurement window. `NativeSpeculativeGeneration` reads one depth snapshot when it
  constructs a request's iterator and reports that request's measured decode result back to the same
  loaded draft.
- **Pinned vs adaptive.** An explicit `draftTokens` (load option, preset, or
  `orvlet-engine bench --draft-tokens N`) pins the depth: it is honoured exactly and never tuned.
  Only a draft loaded without `draftTokens` is adaptive, starting at the default depth 3 within the
  Engine's 1–8 range. Autotuning is session-local: it does not rewrite the load profile or preset,
  and reloading the draft or restarting the Engine returns to the starting depth.
- **Reproducibility.** A request with an explicit sampling `seed` always uses the starting depth and
  never feeds the tuner, so seeded runs of the same request are reproducible whatever earlier
  requests did.
- **Objective.** The tuner maximizes measured decode throughput (generated tokens per second of the
  generation phase), the quantity speculation exists to raise, rather than the raw acceptance ratio
  (a high acceptance at a depth whose draft passes cost more than they save is not a gain). Feedback
  is grouped only with samples collected at the active depth until the window holds at least 64
  generated tokens. The window's rate is recorded for that depth. The tuner then moves to an
  unmeasured neighbour (deeper first), or else to the neighbouring depth whose latest measured rate
  beats the current one by more than 5%; otherwise it stays. It clears the window after each
  decision. Depth always stays in 1–8.
- The tuner consumes the pinned runtime's request-level completion info (`generationTokenCount`,
  `generateTime`); it never infers token counts from generated text. The cumulative
  `status.model.draftAcceptance` remains a lifetime acceptance ratio. `status.model.draftTokens`
  reports the current active depth.
- No throughput improvement is claimed for any particular model pair: the tuner only selects among
  depths by their measured rate on this machine, and a same-build, same-prompt benchmark across
  depths remains the evidence for any speed claim.

## Ordering and failure semantics

- Snapshot the current depth immediately before iterator construction. Record feedback only after
  generation completes successfully and passes the existing completion validation. Cancellation,
  malformed output, missing completion info, zero generated tokens, and a non-positive generation
  time do not change the adaptive depth.
- A result from a request that used a depth which is no longer active is stale feedback and is
  ignored. This protects the loaded model's single adaptive state if future scheduling permits
  overlapping requests. No user setting, cache, owner/lease rule, or request admission order changes.
- No new persistence schema or migration is needed: adaptive state lives only as long as the loaded
  `NativeDraftModel` and is discarded when that model is released.

## Verification boundary

Unit tests cover the proposal window, threshold boundaries, bounded depth, and stale or incomplete
feedback. The production caller test (`NativeDraftDepthAutotuneModelTestsRow1347`) exercises a real
local draft/target pair (explicit `ORVLET_ENGINE_TEST_LIBRARY_FOLDER` / `ORVLET_ENGINE_TEST_DRAFT_FOLDER`
fixtures): an adaptive load starts at depth 3 and its measured rate moves the depth reported for
later requests one step at a time; the target's temperature-zero answer is unchanged; an explicit
`draftTokens` stays exactly at that depth; a seeded request uses the starting depth and repeats
exactly; and a reload returns to the starting depth. A local fixture or unit test does not
establish throughput improvement; any performance claim needs a same-model, same prompt and device
benchmark across depths.

## Model-native MTP feedback

The separate `NativeMTPModel` now owns adaptive depth for its actual MTP path as well. Completed,
validated generations submit pinned request telemetry at the exact depth used by that iterator.
Only the loaded runtime's `supportedDepths` are eligible:8 proposals with acceptance at least 0.80
advance to the next supported depth, at most 0.40 step down, and stale/empty/invalid feedback is
ignored. The current Qwen sidecar advertises only depth 1, so it stays at 1; no declared config field
creates support for 2 or 3. Configured load depth and adaptive active depth are kept distinct.
The explicit depth sweep suppresses adaptive mutation; restart/reload returns to the configured
starting depth. This connects the original MTP mechanism without counting the two-model draft
algorithm as its implementation. Real-model correctness and speed remain unrun until combined QA.
