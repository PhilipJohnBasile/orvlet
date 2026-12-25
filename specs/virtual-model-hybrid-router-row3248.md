# Hybrid / Auto virtual model (row 3248)

The model picker exposes one `orvlet-hybrid-auto` entry under the first visible Orvlet Engine
provider when an enabled local chat model and an enabled, configured hosted model exist.
Selecting it explicitly permits hosted inference. The picker identifies it as “Hybrid / Auto
(local + hosted)”. Existing selections and user data are unchanged.

## Ownership and admission

The provider registry derives the virtual entry, never persists a duplicate provider or credentials.
The session runtime retains the virtual selection. At ordinary turn admission it resolves the first
enabled Engine model and first configured hosted model in registry order (provider/model IDs,
never inferred model sizes). The runtime owns the turn decision; Host owns live machine sampling.
The normal provider auth, workspace policy, offline guard and admission gates apply to both
classification and answering. Children and execution-scoped uses fail explicitly rather than sending
a virtual ID to a provider. Virtual selection overrides other automatic turn routers.

Before local classification, the runtime asks the Host for a read-only load sample through the
existing runtime-header request channel with a distinct `hybrid-load` reason. This probe resolves
no credentials, starts no engine and acquires no memory lease. Load is high when one-minute CPU
load per logical processor is at least 0.8, Engine memory pressure is warning/critical, or Engine
thermal state is serious/critical. A stopped Engine still has OS CPU sampling. Sampling failure
fails the turn; absence of Engine conditions is explicit and does not fabricate an idle Engine.

High load routes directly to the hosted model without invoking local classification. Otherwise,
a single typed decision on the installed local Engine model classifies the query as `simple` or
`complex`. Simple means brief factual questions, greetings and straightforward transformations;
complex means multi-step reasoning, design, debugging and broad analysis. Classification gets the
current user text, plan/attachment facts, no tools, and the existing typed-decision validation.
Invalid output fails visibly without retry or silent fallback. Simple routes local, complex hosted.
Cancellation propagates; a canceled classification never switches or answers. The answer uses the
normal turn loop, credentials and tool approvals. Backend switches are turn-local, not persisted
as the user's model choice. A new turn samples again. The decision travels in the existing request
inspection record and shows answering provider/model, reason, classification performed/skipped,
and load evidence. No prompt or credential is added to the routing record.

## Boundaries and validation

Shared owns IDs, schemas and pure load policy. Provider owns the derived picker entry. Bootstrap
projects backend identity into the catalog and validates the virtual model at factory construction.
Core owns classification/turn dispatch; services samples OS/Engine state behind the existing Host
protocol. UI consumes the registry and request record, with no runtime imports.

Deterministic tests cover local, hosted and loaded-with-zero-classifier-calls regimes, malformed
classification, missing targets, canceled work, and rendered inspector visibility. The coordinator
alone runs `tests/fixtures/virtual-model-hybrid-router.row3248.mjs` against a real Electron app,
installed Engine checkpoint and configured hosted provider. Source/test success is not real-app
or GPU acceptance. The loaded leg must retain real load evidence and zero classification requests.
