# deterministic-intent-routing (row 2739)

Recognised intents are answered without a model call; ambiguous requests consult the model under a time budget, fall back on timeout or failure, and a kill switch disables the model path.

Implementation: `packages/shared/src/intent-router.ts`. Local only; no network, no telemetry. Ported as concepts from the owner-authored earlier project (MIT) under Apache-2.0.
