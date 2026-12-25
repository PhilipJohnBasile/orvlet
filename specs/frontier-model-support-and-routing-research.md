# Frontier model support, adaptive routing, and harness research

Status: research and implementation intake, 2026-10-19. This specification adds
dated research targets beside the frozen HF2000 census. It does not change
the frozen `specs/hf2000-native-coverage.md` denominator, fabricate provider
entitlements, or claim that a catalog entry runs.

## Outcome

Orvlet should be able to use the strongest suitable model or agent for a
task without giving up its local-first boundaries:

- discover and qualify current frontier hosted models and current open-weight
  models from exact, dated sources;
- run each supported model through an identified local engine or an
  explicitly user-configured provider;
- choose a model/agent by measured task fit, latency, cost, context,
  modality, privacy and reliability, with a manual override;
- improve the harness itself only through versioned, reviewed, reproducible
  evaluation;
- refresh every listed application/engine comparison from dated primary
  sources so distinct top features become stable ledger rows rather than
  marketing claims.

## Dated model snapshot

`docs/model-coverage/trending-2026-10-19/snapshot.json` is the intake queue,
not a support claim. A model enters qualification only when its provider or
model-card source pins the exact model/revision, license, artifact format,
tokenizer/chat template, context and modalities. Leaderboards and trend
feeds are discovery signals only:

- intelligence signals must be separated from speed and price signals;
- Hugging Face `trendingScore` and downloads are separate signals and are
  not quality rankings;
- community derivatives do not qualify a base model;
- a hosted model with no primary provider evidence stays an unverified
  candidate and is never written into a shipped default catalog;
- "fastest" means measured time to first token, output throughput and
  end-to-end task time on the same hardware/provider conditions;
- "smartest" means task success on Orvlet's own versioned eval sets by task
  class. There is no universal winner across coding, reasoning, writing,
  vision, tools and long-context work.

Qualification for each candidate records load/generation, tools, streaming,
cancellation, errors, memory, speed and task quality at an exact revision.
Unsupported architecture, license, format or hardware remains a named
blocker with the failing case preserved.

## Adaptive model and agent router

The router extends, and does not replace, the explicit routes in
`specs/task-based-model-router.md`, review loops in
`specs/model-routing-and-review-loops.md`, blind comparison in
`specs/model-comparisons.md`, and Rooms in `specs/model-rooms.md`.

1. Classify the request locally: task type, required tools/modalities,
   context size, risk, latency/cost budget and privacy boundary.
2. Read a capability registry built only from qualified exact revisions and
   configured agents: task-class quality, speed, cost, context, tools,
   local/cloud location, reliability and current availability.
3. Score candidates predictively from Orvlet's own local outcome history.
   Until enough local evidence exists, run in shadow mode and show the
   would-have-chosen candidate without changing the user's route.
4. Respect hard constraints before scores: local-only work never leaves the
   machine; cloud use requires an explicitly configured provider; missing
   credentials, entitlements, context or tools fail closed.
5. For high-stakes or low-confidence work, optionally ask several qualified
   agents/models and use a named evaluator or consensus rule. Show the
   candidates, evaluator and reason for the winner; never present a
   synthesized answer as one model's verbatim output.
6. Record a per-decision receipt (features used, candidates considered,
   winner, estimates, actual latency/cost/outcome, fallback). Manual choice
   always wins over prediction. No central telemetry or training upload.

Kore.ai-style service routing, LangGraph/CrewAI supervisor graphs, Semantic
Kernel planners and Martian-style model routing are research patterns to
compare, not dependencies to adopt by name. The implementation must fit
Orvlet's existing service/runtime owners and permission boundaries.

## Harness² research track

Google Research's Harness² (`google-research/harness2`) recursively and
jointly optimizes an agent harness and its skills from execution traces. Its
public implementation separates a Practice set used during evolution from a
strictly held-out Exam set and uses a Parent Population Cache for candidate
selection. Orvlet's adaptation must be provider-neutral and local-first:

- evolve only versioned harness/skill artifacts, never base-model weights;
- keep Practice, validation and held-out Exam tasks separate;
- compare candidates on task success, latency, token/cost and regressions;
- require diff review and explicit promotion; rollback is the prior version;
- never let an optimizer change production code, permissions or provider
  configuration autonomously;
- report benchmark-specific gains separately from held-out transfer.

## Comparator deep-dive refresh

For every application and engine already listed in the ledger or feature
maps, refresh the comparison from dated official documentation, release
notes or source at an exact version. Extract top user-visible features, map
each observable behavior to one existing stable row or one new distinct row,
and record adopted, equivalent, differentiated or explicitly out-of-scope
outcomes. Duplicate marketing names for the same behavior do not create
duplicate rows. "Better" is only recorded when Orvlet has a measurable
local-first, offline, privacy, speed, usability or evidence advantage.

The "Orvlet user requirements" comparator is the owner's own requirement
set, so it has no vendor release. Its primary source is the owner's
directives as recorded in this repository: the ledger rows whose app is
"Orvlet user requirements" at the current ledger version and the dated owner
decision records. `scripts/owner-requirements-snapshot.mjs` writes a dated,
hashed snapshot of both; a refresh-log entry pointing at that snapshot dates
the comparator, and `--check` fails if the requirement set (rows or their
what-text hashes) changes afterwards. An unlinked map feature whose source
was unavailable at the map date is re-dispositioned only by an entry in
`docs/parity-workstreams/comparator-feature-resolutions.json` naming the
exact comparator, map file and feature, a dated primary-source artifact and
the new disposition; a resolution never links a ledger row.

## Acceptance

- The dated snapshot is reproducible from its named source URLs and query
  parameters, with retrieval dates preserved.
- Every snapshot candidate is primary-source verified or explicitly marked
  unverified; no unverified candidate is described as supported.
- Each qualified model has an exact-revision run receipt and local speed
  and task-quality measurements, or a named blocker.
- Router receipts prove hard privacy/capability constraints, manual
  override, shadow-before-automatic behavior, fallback, and consensus
  attribution on real configured routes.
- Harness candidates cannot be promoted without held-out results, a diff,
  and explicit review.
- Every comparator has a dated feature matrix; every top feature maps to a
  stable row or an explicit scope decision.

## Status addendum (2026-10-19)

The dated qualification pass in
`docs/parity-workstreams/research-qualification-2026-10-19.md` found every
snapshot candidate still unverified on this Mac: the only locally present
candidate repositories are metadata stubs without weights, derivatives do
not qualify base models, and 5.8 GiB of free disk blocks any download.
The shadow routing substrate (row 1545) passes its tests, but predictive
scoring still has no qualified-revision registry to read. No Harness²
optimizer exists. Five of 153 comparators were refreshed from installed
primary binaries; 148 remain at their 2026-09-27 mapping. Nothing in this
addendum changes the acceptance rules above.

Implementation addendum (2026-10-19, later the same day): the pure
decision layer now exists and is tested with fake providers —
`packages/shared/src/predictive-routing.ts` (local classification, the
qualified-revision capability registry and snapshot gate, hard-constraint
masking, cost/latency/quality scoring, majority/evaluator consensus,
receipts) and `packages/shared/src/harness-optimizer.ts` (Practice/Exam
separation, Parent Population Cache, promotion gate), specified in
`specs/predictive-router-and-harness-rows1594-1596.md`.
`rankAdaptiveRoute` accepts the predictive scores as an optional bonus;
the task runtime still owns every request and nothing routes
automatically yet. The comparator denominator is now machine-recounted
by `scripts/comparator-refresh-matrix.mjs`: 153 comparators, 1,377
feature entries, 97 without a linked row, 7 refreshed from installed
primary artifacts (Codex, Claude, Ollama, llama.cpp, OpenCode, Visual
Studio Code, ChatGPT), 146 still at 2026-09-27.
Snapshot candidates remain unverified: disk headroom returned (300 GiB),
but no candidate has an exact-revision local qualification receipt, so
the registry correctly reports all 15 unverified.
