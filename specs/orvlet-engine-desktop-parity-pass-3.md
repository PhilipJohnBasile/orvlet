# Engine and Model Library desktop controls

The native engine owns accepted load profiles, current model status, cache state and loopback
credentials. Settings owns runtime defaults and named presets. The UI holds drafts and renders
validated snapshots. It sends explicit user actions through Provider Settings and the existing
Host-to-Main request channel. The current model lease and native admission checks still apply.

## Loads and defaults

Load options carry the GPU power cap and streamed-expert cache bytes through both strict schemas.
The load editor and presets expose asymmetric key and value precision, GGUF prompt and micro-batch
sizes, and the image token cap. Blank controls omit the field and preserve native defaults.
Key precision accepts 16, 8 or 4 bits. Affine values accept 16, 8 or 4 bits, and TurboQuant values
accept 3 or 4 bits. Explicit asymmetric options exclude the legacy named KV mode. The native
engine validates backend eligibility and applies its existing fallback rules.

Advanced loads expose the paged MLX hot-tier budget, GGUF shared KV pool size, text-only VLM
loading, Smelt expert share and the fused one-token decode opt-in. The native engine validates the
complete model and settings combination. W4A8 stays off by default and applies to subsequent
loads on eligible M5+ Metal 4 hardware. Vision residency policy defaults to automatic tight-fit
detection and uses the native policy's existing idle and headroom defaults. Existing saved
settings and presets remain valid.

## Status and actions

Model details and Monitor show native load configuration and W4A8 gate receipts when present.
Silicon capabilities and observed per-layer KV dtypes are expandable. Monitor shows native
batching, paged spill and fused decode counters without inferring activity from preferences.

Loopback key rotation requires confirmation against the currently viewed credential epoch.
Main asks the existing process to rotate, invalidates the old epoch and refreshes the view.
The renderer clears the old key before the request. Examples, logs and URLs carry no key.
The Engine API page exposes the native metrics and chat routes and provides request examples
for typed decisions, SystemOne, and context admission. The live builder sends only fixed requests
to the current Engine through Main, which holds the bearer credential. The examples use
non-streaming responses and show total time and reported token counts.

Cache actions use fixed authenticated loopback routes from Main. The engine owns wipe and slot
admission. Wipe and slot erase require confirmation. The wipe receipt reports measured coverage
and skipped state. Named slots can be listed, saved, restored and erased with the native name
validation. Compiled-graph stats are read-only. No cache action starts the engine.

Model revision review binds the installed model ID, source, repository and candidate revision
before starting a download. A GGUF upgrade retains the exact installed variant and requires a
compatible projector at the reviewed revision if the installed revision included one. ModelScope must
still report the exact reviewed commit as current before transfer. Draft-head reset targets the selected model. Browse inspection
shows the existing quantization advice, and installed rows keep their three-line layout while
showing their declared Decisions capability.
