# Orvlet Engine: beyond-256K Flint context with a confirmation (row 2200)

Flint's recommended window is 262,144 tokens. `KVCacheGeometry.extendedContextTokens` (Flint only: twice the trained window, 524,288)
lets an explicit `contextTokens` above 262,144 through, but only when the load carries `acknowledgeBeyondRecommendedContext: true`
(`NativeLoadProfile`, control param of the same name). Without it the load fails with `confirmation_required`, naming the recommended
262,144-token (256K) limit and the ceiling; above 524,288 it fails with `invalid_input` even when confirmed. Automatic never exceeds the
trained window, and every other model keeps the clamp. `NativeContextFit.choose(ceilingTokens:)` carries the raised ceiling.

Historical evidence (2026-10-26): `NativeFlintContextRow2200Tests` 4 passed; real checkpoint `host.load`: 400,000 refused without the flag (message
names 262144, 256K and 524288), 600,000 refused with it, 400,000 accepted with it (`contextTokens` 400,000), Automatic back to at most 262,144.
Needle run at 400K (`aFullWindowPromptRunsUnder48GiB`, 399,881 prompt tokens in 2,048 chunks, then 900 tokens decoded): the run completes,
prefill 889 s (450 tokens/s), peak memory 32.7 GB, cache 7.1 GB; the model did NOT retrieve the code `ember-4417-quartz` (it repeated filler
entries), unlike 19.7K where it did. That is the quality loss the confirmation warns about. The historical verdict was Partial: a correct needle answer at 400K was not proven.
The current qualification below supersedes that disposition without changing the retained failure.

## UI confirmation (row 2200)

Settings → Local models → Orvlet Engine offers 256K and 512K only when the trained window or explicit native extension reaches them. Choosing one opens a
confirmation that names the recommended 262,144-token (256K) limit and the 524,288-token (512K) ceiling; only the confirmed choice sends
`acknowledgeBeyondRecommendedContext: true` with the load. Choosing a standard context clears the acknowledgement. Pure model and tests:
`packages/ui/src/settings/local-models/engineRuntimeShared.ts` (`engineContextChoices`, `contextChoiceNeedsConfirmation`, `engineLoadRequest`)
and `packages/ui/test/engineExtendedContext.row2200.test.ts`. The Electron dialog itself is not run in this lane.

## Catalog-to-UI extension admission correction (2026-11-18)

`EngineCatalogEntry.contextTokens` remains the trained window. Native discovery additionally
projects optional `extendedContextTokens` from the existing `KVCacheGeometry` policy; only a
recognized Flint configuration supplies the extension. The validated shared model contract carries
that field through the existing catalog/service path. Older engines omit it and keep their prior
trained-window ceiling. No model-name inference or second policy store is introduced.

Load options offer explicit choices up to the native extension, while Automatic remains unchanged.
A confirmed extended selection uses the extended ceiling for both the request and its memory
estimate. An unconfirmed retained selection cannot exceed the trained window. The card chooses
a model advertising an extension when deriving available context choices. Native load admission
remains authoritative, including its confirmation and 524,288-token upper bound.

The older UI tests used `contextTokens: 524288`, which did not represent the actual Flint catalog
(`contextTokens: 262144`). The repaired regression must use the real trained/extended pair and
verify offered choices, confirmation admission and the fit estimate together.

## Resident decode capacity (2026-11-18)

A real production-API long prompt exposed a resident-kernel precondition after prefill: its four
65,536-token banks cannot adopt a cache beyond 262,144 tokens. Extended context admission must
therefore leave that resident kernel disabled when the admitted serving window exceeds its
capacity. Use the existing native mixed/full/sliding cache path for the whole load, and report the
reason in the existing load log. Do not enlarge the kernel's hard-coded Metal bank layout. Also
refuse oversized cache adoption before storage allocation at the low-level boundary.

The real load regression must verify that a confirmed 400,000-token slot has no resident kernel.
The failed API run remains failed; a subsequent 400K correctness run is required after this fix.

The retained CLI needle harness records the random needle, prompt digest and context before
launch, rejects engine exit or aborted HTTP responses, and emits a failure receipt instead of
leaving an unsettled top-level await. It waits for its owned child to close on every exit path.
The serial run lane supplies the overall deadline; no additional model execution is implied by
a harness syntax/static check.

The projected extension is intersected with the existing control-channel range (512 through 1,048,576), and omitted
when no extension above the trained window remains. A valid large-context declaration must not
emit an out-of-range optional field that rejects the whole model list. The official 256K/512K
projection is unchanged; metadata-only regressions cover the control-limit edge cases.

## Tokenizer-sized needle gate

The previous character estimate requested 400K but actually prefilling 456,180 tokens; that
retrieval failure remains retained. The harness now sizes the same filler/needle depth through
the existing loaded model `/apply-template` utility before any long inference. A bounded binary
search finds the shortest line count meeting the target, at most 64 tokens above it. Counts must
be safe positive integers, and failure to bracket/converge stops before inference. The needle
depth and correctness assertion do not change. The final generation usage must independently
match the measured count and remain in the target interval. Tokenizer sizing itself is not a
passing retrieval test. No model, cache precision or production inference policy changes.

## Current qualification (2026-11-18)

The full original row is qualified on the recorded Apple M5 Max/128 GiB Mac and existing
RecursiveSI Flint-int4 checkpoint. Actual source-Electron warning/cancel/confirm and 512K load
pass. The final ordinary source launch uses the staged validated helper and confirms the same
trained/extended projection. Real native tests reject unacknowledged 400K and confirmed 600K,
accept acknowledged 400K without the fixed-capacity resident kernel, and clamp Automatic.

The tokenizer-sized production API run prefills 400,001 tokens with zero reused tokens and
retrieves the random code 7232-333B in returned final content. It returns HTTP 200, 203 output
tokens and exits cleanly through the owned harness; all 16 checkpoint file hashes/inodes/mtimes
match before/after. The returned content includes explanatory text and a closing reasoning marker,
so this proves retrieval rather than strict code-only output formatting. The earlier 456,180-token
run remains a retrieval failure, and the initial resident-storage crash remains failed evidence.
This is one successful 400K case at 90 percent depth, not a claim of universal long-context quality.
Packaged builds, other hardware/checkpoints and other depths are outside this execution.

Receipt: `docs/parity-workstreams/receipts/row2200-current-needle-20261118/REPORT.md`.
