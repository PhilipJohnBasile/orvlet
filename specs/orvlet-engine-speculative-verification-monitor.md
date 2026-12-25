# Speculative verification in the Engine monitor

## Scope

The Engine page already shows live generation rate, time to first token, prompt-cache reuse, memory pressure, and the loaded classic draft model's acceptance ratio. Row504 is adding native MTP status; this spec defines a request-level verification view for either path once the corresponding loaded model owner projects its real iterator telemetry into status. It does not add MTP generation behavior or per-step telemetry.

## Ownership and data flow

Each loaded speculative component owns its cumulative acceptance totals and most recent completed decode summary while it remains loaded. The classic draft path's `NativeDraftModel` and `NativeSpeculativeGeneration` already receive the pinned iterator's `SpeculativeDecodingTelemetry`. The native MTP path must project its corresponding telemetry through its own loaded MTP model owner. The Engine status response projects one bounded `speculativeVerification` value through `EngineModelHost`; the shared status schema validates it; the existing Engine monitor renders it. The renderer owns no telemetry state and keeps no second history.

The summary contains the iterator's round count, draft token proposals, accepted draft tokens, target verification calls and token positions, draft model calls, and emitted output tokens. Rejected draft tokens are the proposal count minus accepted count, matching the iterator's telemetry contract.

## Display behavior

While a classic draft or native MTP head is active and status includes its latest summary, the Engine page keeps the mode's existing acceptance meter and shows the latest completed speculative decode as a labelled request-level sequence: draft proposals, target verification, accepted and rejected draft tokens, and emitted output tokens. The view also gives round and model-call counts and labels the active model or MTP depth. It reads through the normal monitor snapshot; it never starts or changes the Engine.

Before the first completed speculative decode, the page says that no completed verification is available. When an unsupported request takes the regular generation path, its telemetry does not replace the last speculative summary. A generation that fails or is cancelled before it returns iterator telemetry does not become the latest summary. Reloading/unloading the active speculative component and restarting the Engine clear this in-memory summary, as they already reset its acceptance totals.

Each loaded component updates its latest summary only when a completion supplies non-nil verification telemetry, under its existing telemetry lock. Recording a nil or passthrough completion preserves the previous summary on that same loaded owner; the next completed verification replaces it. Cumulative count validation and passthrough diagnostics remain independent of this summary update.

The display must not imply that these counts are a per-step distribution or a time series. The pinned iterator exposes per-generation totals only. It must not infer counts from acceptance ratios, output tokens, or polling intervals.

## Privacy and protocol boundary

The summary contains counts only. It does not include prompts, responses, token IDs, tool names, arguments, credentials, or model files. It is optional in the status schema so existing Engine versions and snapshots without the new field remain readable. Invalid counts are rejected by runtime validation.

## Verification

A focused UI/schema test supplies a real-shaped status summary and checks both parsed fields and the rendered request-level sequence. Native draft mapping tests check the telemetry-to-summary counts. The MTP owner must add status projection and tracker coverage before the MTP view qualifies. Existing Engine monitor acceptance remains the source for live polling behavior; this change does not claim installed-app or real-model acceptance.
