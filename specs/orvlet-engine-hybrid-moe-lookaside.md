# Hybrid MoE artifacts and lookaside drafting

Status: design accepted 2026-10-29; implementation split between the Qwen3.8-27B speed lane (PLD)
and a follow-up engine lane (hybrid artifact contract). Part of the Orvlet Engine
(`specs/orvlet-engine.md`).

## Why

Owner request: run a pruned, asymmetrically quantized Mistral-Large-4-class MoE (128 → 56/64 experts,
attention/shared experts at higher precision, routed experts at 1–2 bit) and accelerate coding/design
traffic with a lookaside n-gram/snippet cache plus prompt-lookup decoding (PLD) and an optional draft
model. The attached blueprint proposed a Python FastAPI gateway and a launchd daemon. Orvlet already
has one native supervisor, one local API and one speculative verify path; this spec adds the missing
capabilities there instead of beside them.

Review and numbers: `docs/research/mistral-large-4-hybrid-blueprint-review-20261029.md`.

## 1. Hybrid MoE artifact contract

A pruned checkpoint folder may carry `hybrid_moe.json` at its root:

```json
{
  "version": 1,
  "base_arch": "mistral_large_4",
  "total_experts": 128,
  "kept_experts": [0, 3, 7, "..."],
  "renormalize_router": true,
  "top_k": 3,
  "shared_experts": 1,
  "quantization": {
    "default": {"bits": 2, "group_size": 64},
    "overrides": [
      {"pattern": "attn_.*", "bits": 4},
      {"pattern": ".*shared_expert.*", "bits": 4},
      {"pattern": ".*router.*|.*gate_inp.*", "bits": 8}
    ]
  },
  "source_sha256": "<safetensors index sha256 of the source build>"
}
```

Rules:

- The loader validates `kept_experts` is strictly increasing, inside `[0, total_experts)`, and matches
  the expert tensors actually present in the index (no missing/extra routed expert). `top_k` must be
  `<= kept_experts.count`.
- Router rows are gathered by `kept_experts` and, when `renormalize_router` is true, softmax is taken
  over the kept logits only. The shared expert is never pruned.
- Per-tensor overrides are glob patterns; the first match wins; unmatched tensors use `default`.
  Every override must match at least one tensor or load fails (typo guard).
- `source_sha256` must equal the hash of the checkpoint's `model.safetensors.index.json` (or the GGUF
  tensor index) — a mismatched manifest refuses with `hybrid_manifest_source_mismatch`.
- No manifest → the folder loads exactly as today. A malformed manifest never falls back silently.
- The manifest is advisory metadata, not a trust boundary: weights still go through the normal
  safetensors/GGUF validation, memory admission and Metal gates.

Acceptance: synthetic tiny MoE (4 experts → keep 3, top_k 2) loads and produces identical logits to a
hand-pruned reference; router renorm proven; every refusal has a test; a real pruned checkpoint is
owner-gated (weights absent).

### 1.1 Implemented loader path (row 2358)

The manifest now has a consumer, split so the metadata half runs without a GPU:

- `Sources/OrvletEngine/NativeHybridMoEAdmission.swift` reads `hybrid_moe.json` (bounded at 4 MiB),
  takes the tensor names from `model.safetensors.index.json` (or a single shard's header when there
  is no index), hashes the index with SHA-256 when the manifest pins `sourceSHA256`, and refuses a
  `config.json` whose declared expert count is not the kept count
  (`AdmissionError.configExpertCount`). No manifest returns nil, so the resident path is unchanged.
- `Sources/OrvletEngine/NativeHybridMoEPrune.swift` turns the kept map into one decision per tensor:
  drop a pruned routed expert, gather router rows into kept order, slice a stacked bank whose expert
  axis is still the declared total, or keep. Every kept expert must still ship every projection its
  peers ship, or the load refuses. The decisions are pure name-and-shape arithmetic.
- `Sources/OrvletEngine/NativeHybridMoELoader.swift` applies those decisions to the MLX weight
  dictionary between `sanitize` and `update`, and `NativeHybridMoEPlan.load` performs the load
  through the engine's ordinary MLX loader with the same `OrvletWeightLoading` hook in-situ
  quantization uses. A manifest and load-time quantization together are refused.
- `Tests/OrvletEngineTests/NativeHybridMoELoaderRow2358Tests.swift` covers admission, both metadata
  sources, the config refusal, the prune decisions, the stacked slice, the missing-kept-expert
  refusal and the synthetic four-expert → three-expert MLX equivalence.

Executed on 2026-10-30 (no engine build; see the receipt):

- `xcrun swiftc -O` of the three metadata sources plus
  `docs/parity-workstreams/receipts/w11-20261030/2358/harness.swift`, then the harness: 25/25
  checks, including admission, the index hash, five refusals, the per-expert and stacked-bank
  decisions, and a four-expert → three-expert plain-Swift MoE load whose logits equal a hand-pruned
  reference element for element (and differ from the unpruned model).

Not run: the MLX equivalence test and the loader itself (`swift test`/engine build blocked by the
owner's exclusive Mistral load and a disk floor below 15 GB), and any real pruned checkpoint
(weights absent; owner-gated).

## 2. Lookaside draft cache

A local, per-workspace store of candidate continuations:

- SQLite at `<workspace>/.orvlet/lookaside.sqlite` (or the app support folder for global snippets),
  tables `snippets(id, language, text, uses, last_used)` and `ngrams(hash, tokens, next_tokens)`.
- Written only from text the user already produced or approved (assistant output and workspace files
  the user opened), never from hidden model state, credentials or network content.
- Opt-in per workspace; cleared with the workspace; bounded (default 64 MB, 50k n-grams); no telemetry.
- Query: given the last `n` tokens, return the longest stored continuation (1–16 tokens) plus a
  confidence (uses, recency). Pure function, deterministic, unit-tested without weights.

### 2.1 Implemented store and boundary

The persistent store is implemented in TypeScript; no engine Swift file owns it yet.

- `packages/shared/src/engine-lookaside.ts` is the pure half: provenance allowlist, n-gram
  derivation, suffix matching, confidence and the typed candidate-source contract. It imports no
  SQLite and no model code, so its tests run without weights.
- `packages/shared/src/node/engineLookasideStore.ts` is the SQLite half, opened at
  `<workspace>/.orvlet/lookaside.sqlite`; a new directory is created 0700 and the database is 0600.
  `openLookasideStore({ workspaceRoot, enabled: false })` is the default: a disabled store creates
  no directory, no file and no rows, and every write returns `disabled`. Enabling is per workspace.
- The schema keeps the §2 tables and adds `uses`/`last_used` to `ngrams`:
  `snippets(id, language, text, uses, last_used)` and
  `ngrams(id, hash, tokens, next_tokens, language, uses, last_used)` with a unique key on
  `(hash, tokens, next_tokens, language)` and an index on `hash`. `lookaside_meta` records
  `schema_version` and a SHA-256 of the resolved workspace root, so a database moved into another
  workspace is treated as absent rather than read or overwritten.
- A text-only write keeps a snippet but adds no n-grams; drafting needs the engine's token ids for
  the same approved text, because the store deliberately has no tokenizer. Writes accept only the
  provenance values `user`, `assistant` and `approved-workspace-file`.
  Anything else (`network`, hidden model state, credentials, an unlabelled caller) is refused before
  SQLite sees it. Text over 64 KiB is refused; a longer token stream is windowed to its most recent
  4,096 tokens, and the store never fabricates text it was not given.
- Bounds are 64 MiB, 50,000 n-grams and 5,000 snippets by default. After each write the store trims
  each row cap, then drops least-used/oldest snippets and n-grams and vacuums until the database
  file is under the byte cap. A corrupt or wrong-workspace database opens as unavailable: queries
  return nothing, writes are no-ops, and a request never fails. `clear()` empties both tables and
  vacuums.
- Ingestion derives n-grams of 2–8 tokens with up to 16 following tokens. A query takes the longest
  stored suffix match (2–8 tokens), then ranks the matching rows by confidence, recency, then a
  canonical token tie-break. Confidence is deterministic:
  `usage = 1 - 0.5^min(uses, 24)`, `recency = 0.5^(age / 14 days)`,
  `confidence = usage * (0.5 + 0.5 * recency)`, rounded to four decimals. A query is read-only by
  default; `recordAccepted` advances `uses` and `last_used` only when the verifier accepted at least
  one candidate, so a rejected proposal never raises confidence. `updateUsage: true` is the explicit
  proposal-time bump for callers outside the verify path.
- `packages/shared/test/engine-lookaside.row2357.test.ts` runs on a real temporary SQLite file
  (`pnpm exec tsx --test packages/shared/test/engine-lookaside.row2357.test.ts`) and covers round
  trip, bounds/eviction, workspace isolation, clear, corrupt survival, deterministic selection and
  opt-in-off no-writes.
- The typed boundary mirrors `NativeSpeculativeCandidateSource`:
  `SpeculativeCandidateSource` carries `identifier`, `proposedCount`, `acceptedCount`,
  `propose(limit)`, `record(proposed, accepted, emitted)` and `isActive`.
  `LOOKASIDE_CANDIDATE_SOURCE_ORDER` is `promptLookup`, `lookaside`, `mtp`.
  `LookasideSpeculativeCandidateSource` is the lookaside provider over this store, and
  `planSpeculativeCandidates` consults providers in that order under one draft budget. Neither the
  source nor the planner applies an acceptance floor: the engine owns exact verification and the
  per-request floor, as §3 requires.

The missing engine hook is named in §3.1. Until it exists the store is useful and tested on its own,
but no engine request reads it.

## 3. Prompt-lookup decoding in the speculative loop

`NativeSpeculativeCandidateSource` protocol with three providers, evaluated in order and capped by the
request's draft budget:

1. `promptLookup` — longest suffix of the current prompt that matches earlier prompt text; propose the
   following tokens (capped at the prompt boundary, never from generated output).
2. `lookaside` — the store above, only when enabled for the workspace and language.
3. `mtp` — the existing head (chain or tree).

All candidates go through the existing verify pass; acceptance is exact (point-mass proposal or
probability-ratio where the head allows it). A rejected candidate costs one verify row, never an
emitted token. PLD is enabled only when measured acceptance on the prompt class clears a floor
(default 0.5); otherwise the iterator falls back to MTP/AR for that request. Telemetry records
per-source proposed/accepted counts and the effective depth.

Acceptance: with a local model (Qwen3-0.6B-4bit for unit/e2e, Qwen3.8-27B for the headline run) show
(a) copy-heavy prompt accepts ≥1 lookaside/prompt-lookup token per round, (b) output is token-identical
to plain decoding, (c) decode tok/s improves on the same-Mac referee, (d) chat prompts do not regress
(the source turns itself off when acceptance is low).

### 3.1 Engine boundary

#### Production handoff requirements (row 2357, pending implementation)

The CLI's `AiSdkModelExecution` selects the built-in Engine transport separately from other
providers. The workspace owner must supply a per-workspace opt-in and the authoritative workspace
identity to that request path; a process-wide switch or an untrusted request field is not consent.
The opt-in defaults off. Remote identities cannot be collapsed to a local filesystem path, and a
request without an authoritative local workspace and consent does not open the store or send drafts.

Only explicitly user-produced or approved content may be ingested; tool results and arbitrary
network content do not become approved merely because they appear in a model request. Credentials
and private state are excluded. The same loaded Engine model's tokenizer supplies token IDs; IDs
from different tokenizer revisions must never share an index. Tokenization, store failures, model
changes, and malformed responses leave the original request usable without candidates. No remote
provider receives store content, and the handoff introduces no retry or external network access.
The request adapter and store access must not add synchronous disk work to the event loop.

The existing candidate field carries bounded token blocks, including a matching prefix, not a bare
continuation. The selected block must be compatible with the Engine source's three-token suffix
index and the actual formatted model prompt. The verifier remains the sole authority for emitted
tokens and acceptance accounting. A production-path regression must cover opt-in and isolation,
actual store ingestion and request handoff, tokenizer identity, and failure-closed behavior before
the local-model proof. No direct injection of candidate blocks constitutes that proof.

`NativeMTPGeneration.run` composes the prompt-copy provider and any request-supplied lookaside
snippets behind one ordered source (`NativeOrderedCandidateSources`), then passes its
`iteratorSource()` to `MTPSpeculativeTokenIterator`. The engine local API accepts
`orvlet_lookaside_candidates` on a request: a bounded array of token-id blocks (at most 32 blocks and
512 tokens, each block at least two ids). Malformed or oversized input is dropped silently; a bad
proposal never fails a request. The request field is parsed in
`LocalAPIRequest.lookasideCandidates` and tested in `NativeOrderedCandidateSourcesRow2357Tests`.

The Node/UI handoff below implements the workspace consent, preparation, worker ingestion and
request attachment path. Native route/admission qualification and the real-weight proof of
nonzero lookaside use, token identity, separate counters and speed-up remain required.

### 3.2 Ordered source composition (row 2357, engine half)

`NativeOrderedCandidateSources` (Sources/OrvletEngine/NativeOrderedCandidateSources.swift) composes an ordered
list of `NativeSpeculativeCandidateSource` providers into the iterator's single `MTPDraftCandidateSource`. The
first active provider with candidates supplies the round; the head drafts rounds nobody supplies. Per-source
proposed/accepted counters move only for the supplying provider (fixing the request-total counters measured in
row 1723), and non-suppliers still receive emitted text. `NativeMTPGeneration` now routes prompt-lookup through it.
`NativeLookasideCandidateSource` is an in-memory token n-gram provider (opt-in; fed token-id snippets by the
caller, no disk or network) that retires itself under the acceptance floor.
The Node/UI handoff below supplies approved text through the loaded tokenizer and returns bounded
indexed blocks from SQLite. A real-weight run showing token identity and speed-up is still required.

## 4. Supervisor and API

No new daemon. The engine keeper (`EngineModelHost` + the app's keeper) owns start/stop, ports,
heartbeat and last-model resume (rows 2151/2281). The native local API keeps serving
`/v1/chat/completions`; the lookaside store is engine-internal and never exposed over HTTP.

## 5. Refusals

- Hybrid manifest invalid/mismatched/missing experts → refuse at load with the reason.
- Lookaside disabled, corrupt, over budget, or wrong workspace → behave as absent; never fail a request.
- PLD candidate below the acceptance floor → fall back; never claim a speedup.
- Draft model absent → refuse the draft slot with `draft_model_missing`; never download.

## 6. Limits

- The owner-supplied PDF describes a 56-expert / `top_k=3` / 76.5 GB build. The arithmetic works
  only with ~1.2 bpw trellis experts **and** ~2-bit non-expert weights; mainline llama.cpp cannot
  read `IQ1_KT`/`IQ2_KT`, so the supported 128 GB target on this engine is a **48–56 expert
  mainline build at ~100–110 GB**. The 76.5 GB build is experimental until a real artifact is
  measured. See `docs/research/mistral-large-4-m5max-build-plan-20261030.md`.
- Stock UD-IQ1_S is 233 GB decimal (217 GiB), dense 19.0 GB + experts 214.0 GB; it is admitted as a
  streamed reference (~30 GB floor at 32K), not as a resident model.
- Pruning changes the model, not the engine's arithmetic; quality acceptance is a model-artifact
  evaluation, not something the engine can assert.
- SQLite lookaside gains are workload-dependent (code/boilerplate ≫ open chat); the acceptance floor
  exists so the engine never regresses chat.

## Verification (2026-10-30)

The merged tree builds and `NativeHybridMoELoaderRow2358Tests` runs to **10/10 passing** under
`swift test --skip-build`, including the MLX four-expert -> three-expert equivalence that §1.1 lists
as not run: the plan's transformed weights and a literal hand prune produce element-identical logits
on five prompt tokens, and the pruned model differs from the unpruned one. The local 227 GB
Mistral-Large-4 pack header read also runs here (drive mounted): `mistral-large4`, 128 routed
experts, 4 used per token, 72 blocks. Two test defects were fixed, neither weakening a check: the
footprint assertion now compares the router softmax conditioned on the kept set (log-sum-exp) rather
than an unconditional full softmax, and the real pack's `general.architecture` is its own
`mistral-large4` string. `NativeHybridMoEMini.logits` now returns the last position's logits, as its
documentation states. Gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm
check:english`, runtime identity — pass. Still absent: a real pruned checkpoint.

## Verification (2026-10-31, row 2358)

Added to `NativeHybridMoELoaderRow2358Tests`: `admitRefusesDuplicateOrOutOfRangeKeptExperts`
(duplicate, out-of-range, unsorted and negative kept ids refuse at `NativeHybridMoEPlan.admit`) and
`loadedModelRouteWeightsSumToOneOverKeptExperts` (the gathered 3-row router's softmax sums to 1 per
token). Existing tests cover kept weights by index, dropped router rows removed, and the 4 -> 3
hand-pruned logit equivalence. Executed / Not run lists are in the receipt
`docs/parity-workstreams/receipts/p5-cache-20261031/row2358/README.md`.

Hardware/format limit: the owner's 227 GB `mistral-large-4-1t-a52b-ud-iq1_s` GGUF is an unpruned
`mistral-large4` pack that the pinned llama.cpp does not load, and no pruned checkpoint exists; the
real-checkpoint prune stays owner-gated. The engine proves the loader on the synthetic model only.

### Row 2357 bounded adapter port

The model adapter accepts an optional workspace-owner capability, never a body option or an
environment flag. It resolves fresh authority per physical request, carries local workspace path
and identity, an explicit enabled flag and a consent epoch, and supplies only approved snippets.
No messages or tool results are implicitly ingested. An asynchronous store port owns SQLite work
outside the model request event loop. Its partition is the exact workspace identity and tokenizer
revision; existing unpartitioned rows are never admitted to this path.

The engine preparation port must return the actual formatted prompt token IDs and approved-text
IDs from one loaded tokenizer revision. Rendering text then re-encoding it is insufficient. It
also returns a request-bound preparation lease; generation must consume that lease or refuse
candidates after a model/template change. Missing preparation capability disables lookaside.
Store lookup uses exact three-token keys from bounded approved/prompt windows and each wire
block contains its key plus at most sixteen continuation tokens (32 blocks / 512 tokens total). Consent is rechecked after asynchronous work; revoked,
changed or remote authority yields no drafts. The existing engine verifier alone counts acceptance.
The production supplier, consent setting, HTTP preparation adapter and worker are specified below.
Source/fixture acceptance does not qualify the parent-owned native route or a real model.
The optional handoff has a five-second total budget. Timeout or cancellation leaves the inference
body without drafts. The asynchronous exchange receives the consent epoch and abort signal and
must validate them at its own write admission; late work cannot publish candidates after timeout.
Revision changes fail closed on the existing database (including legacy unpartitioned rows),
without clearing, retokenizing or otherwise migrating stored user content.

### Production Node/UI handoff (row 2357 follow-through)

The Local Host's existing private settingService owns `workspaceLookaside`, a bounded map keyed
by `workspaceIdentity?.trim() || workspacePath`. Each grant records its path, enabled state,
revocation epoch and explicitly approved non-secret text. Settings → Privacy exposes a local
workspace-only editor: text is not approved until the user confirms it contains no secrets and
presses Enable. Revoke rotates the epoch and disables ingestion/queries without deleting data.
There is no automatic conversation, tool-result or file ingestion and no new task-state owner.
The service assigns a fresh epoch to changed grants; the UI uses existing useSettings/platform
settings writes. Remote identities/sessions cannot read this machine's grants as local authority.

The production app factory supplies a per-workspace adapter backed by asynchronous reads of
that private settings document (the existing desktop-home convention). The adapter reads authority
before approval, after preparation, before exchange and before dispatch. Store writes recheck the
same grant/epoch/content inside the worker. Failures, revocation and cancellation mean no drafts.

The HTTP adapter posts the complete mapped OpenAI chat body plus `approved_text` to the running
Engine's `/v1/lookaside/prepare`, using the same request credentials and direct loopback transport,
with redirects refused and no retry. It validates model, tokenizer_revision, prompt_token_ids,
approved_token_ids and preparation_lease. Generation receives `orvlet_lookaside_preparation`;
parent-owned native admission validates the single-use body/model/template-bound lease and drops
only lookaside on expiry/replay/unload. No token IDs are guessed or reconstructed from decoded text.

A short-lived worker owns the existing LookasideStore and all SQLite/filesystem work for each
exchange. It closes the store and exits on completion; the caller terminates it on cancellation,
timeout or app close. A checked-in generated worker bundle embeds that same store implementation
so source, compiled CLI, bundled desktop and SEA do not depend on a runtime TypeScript loader or
loose worker asset. Its regeneration/check script is part of the targeted verification.
The database partition includes exact identity, tokenizer revision and consent epoch; a new grant
never reuses revoked/changed approval rows. Approved token ingestion is idempotent in the partition.

The exchange returns at most 32 blocks / 512 total tokens. Each is a three-token key plus at most
16 continuation tokens. Keys come from bounded prompt and approved-text windows, queried against
the store, rather than only the final generation-suffix markers. The native source dynamically
matches these keys as generation proceeds. The native verifier retains all acceptance accounting
and the original local-model parity, acceptance, speed and chat non-regression criteria.
The approved-text validator also applies the existing local credential/identifier refusal rules;
user confirmation remains necessary and heuristics do not establish that arbitrary text is safe.
The desktop agent build checks the generated worker against its current source before packaging.
The timed production proof runner uses the actual app factory with a temporary private settings
home/workspace, existing approved fixtures, and a dedicated parent-supplied engine/log. It neither
starts an engine nor downloads a model. Missing rounds, source counters, token parity, decode
improvement or a shutdown witness fail qualification rather than becoming a partial PASS.
Tokenizer/consent partitions share the original workspace-wide 64 MiB / 50k n-gram budget,
including retained legacy files. The existing asynchronous file-lock primitive serializes worker
exchanges across processes; the app owner releases that derived IO lease only after its worker
terminates. Quota inspection runs in the worker. Insufficient quota, corrupt retained files or
more than 32 partitions leave lookaside absent without deleting user data or retrying inference.
The preparation response may name the canonical loaded target for a preset alias. Node validates
that model identity's shape but keeps the original request model/body unchanged; native lease
admission, not a Node alias guess, binds the request to the actual loaded target and prompt.
Explicit `orvlet_speculation: off` skips optional preparation/store work, preserving the user's
request choice. The Qwen3.8-27B referee uses explicit zero presence penalty in both arms, as the
existing native MTP referee does: checkpoint-default presence penalty 1.5 intentionally rejects
MTP's stateless verifier. Product/checkpoint defaults are never changed. The default-sampling
attempt is retained as a negative runtime receipt, not reclassified as lookaside acceptance.
For the controlled same-Mac referee, the dedicated harness selects the existing static MTP
routing policy (`ORVLET_STRATEGY_BANDIT=0`), matching engine-draft-speed-gate.row1723, so an adaptive
router's exploration does not mix verification algorithms inside the paired measurement.
This changes only the owned referee process, not product/user settings, verifier admission,
acceptance floors, local model files or memory budgets. All such options are retained in receipts.
For streamed production calls, a request-local SDK middleware reads fresh workspace authority
before body construction. An admitted local lookaside grant suppresses only the SDK's automatic
`return_progress` insertion, because the existing native verifier rejects that optional diagnostic
mode. This derived AsyncLocalStorage flag is not consent and never goes on the wire; fetch/store
admission still rechecks the private grant/epoch. A bounded authority read failure keeps the usual
progress request. Opted-out and explicit speculation-off streams keep their existing progress.
The UI discloses that live prompt-prefill progress pauses for opted-in local drafts. Model-option
maps remain authoritative; an explicitly mapped progress request is never removed at transport.

The bounded worker exchange advances through each approved stream in 16-token strides: a
19-token block includes its three-token key and up to 16 continuation IDs, and the native source
indexes every interior three-token prefix. Adjacent overlapping blocks must not consume the
entire allowance on the first few dozen IDs. A regression requires a late approved prefix beyond
ID 200 to survive the real worker while preserving the 32-block / 512-ID bounds.
The referee copy fixture contains distinct approved lines decoded from a JSON string array. This
exercises copying and line boundaries without asking the production repetition guard to permit
runaway identical lines. That guard remains enabled. Missing finish events retain partial text,
event counts and adapter warnings as failed receipts; they never count as timing evidence.

The runtime receipt distinguishes equal output bytes plus loaded-tokenizer re-tokenization from
identity of the tokens actually emitted by generation. Re-tokenization alone must not mark the
original token-identity criterion qualified. Until an existing native production-request emitted-ID
witness is available, the harness reports those runtime checks separately and fails overall
qualification with the missing interface stated explicitly. It must not synthesize token IDs or
replace the production request with the raw-completion or stdio benchmark path.

The parent-owned optional `ORVLET_EMITTED_TOKEN_RECEIPTS=1` runtime witness may satisfy emitted-token
identity without changing generation routes. The harness correlates one available `serial` or
`mtp` stderr receipt to the actual response's X-Request-Id obtained through the existing public
request status sink. It requires equal SHA-256 int32le hashes/counts in every plain/drafted pair,
with counts reconciled to each request's emitted usage, at most 4096 IDs. Missing, duplicate,
wrong-request, unavailable, wrong-route, malformed and unequal receipts fail closed. Re-tokenized
visible output remains a separate additional check. No raw IDs or private text enter diagnostics.

The owned referee resolves the API preset through one authenticated preparation utility call with
empty approved_text before measuring its ten production calls. This settles the Engine's existing
preset-load warmup outside measurement: a catalog control load alone can leave the API preset
profile cold. The setup response and request ID are recorded separately; its unused lease is never
attached to a measured request. The strict receipt validator continues rejecting duplicate IDs,
including a nested load-warmup receipt and a real completion sharing one ID. This is setup only,
not an extra measured generation, a new inference route or a relaxation of any retained criterion.
