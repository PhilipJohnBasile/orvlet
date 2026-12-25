# JustFit PhaseSwap vision offloading and bounded-workspace KVExec

## Problem

A multimodal model keeps its vision encoder resident for the whole turn even though the image
embeddings are projected once, at the start of text prefill. On a tight unified-memory Mac that
resident vision tower displaces KV cache, so long text decode either swaps or shrinks the context
window. Separately, a long-context prefill allocates a scratch workspace proportional to the whole
context, producing a worst-case peak that OOMs under a 24–36 GiB ceiling even though the per-token
work is tiny.

## Behaviour

### PhaseSwap vision-tower residency

`NativeJustFitPhaseSwapController` (`NativeJustFitPhaseSwap.swift`) walks the turn phases
`idle -> visionPrefill -> textPrefill ->
textDecode -> idle`. It reserves the vision tower through `EngineGovernor.reserveVisionTower` when a
turn begins with images, and releases that lease the moment image embeddings are projected
(`completeVisionProjection`), so `visionTowerResidentBytes` is zero for the entire text-decode
stretch. A later turn with new images reacquires the reservation. The governor admits or refuses
it with the same rules as any model reservation. A refusal surfaces as `visionTowerRefused`.
Actual weight and mmap release and reload require integration with the vision loader.

### Bounded-workspace KVExec

`NativeJustFitKVExecPlanner.plan` turns a unified-memory ceiling into an exact prefill chunk size and
a bounded scratch workspace:

1. subtract the resident working set and a safety margin from the ceiling to get `availableBytes`;
2. require the full-context KV cache (`maxContextTokens × kvBytesPerToken`) to fit, else fail closed
   with `contextExceedsCeiling`;
3. compute `chunkTokens = availableBytes / (kvBytesPerToken + scratchBytesPerToken)`, optionally
   capped by `maxChunkTokens`;
4. bound the scratch to `chunkTokens × (kvBytesPerToken + scratchBytesPerToken)`.

An explicit chunk cap bounds the planned workspace for long contexts. The governor's
`kvExecWorkspaceCeiling` reports the smaller of the unspent budget and the system availability
estimate, bounded by the request. Applying the chunk plan during model prefill requires an
execution-path integration.

## Invariants

1. The vision tower is resident only while image embeddings are being projected; during text decode
   `visionTowerResidentBytes == 0`.
2. The planner never returns a workspace larger than the available ceiling, and never admits a
   full-context KV cache that does not fit.
3. The chunk cap bounds the workspace: raising the ceiling never raises the scratch peak above the cap.

## Verification

`NativeJustFitPhaseSwapTests` and `NativeJustFitKVExecPlannerTests` prove phase transitions, the
vision-tower release/reload hysteresis, a refused reservation, the governor's bounded-workspace
ceiling, and workspace bounding under 24 GiB, 36 GiB and 64 GiB ceilings — all with injected budgets,
no real model and no GPU.
