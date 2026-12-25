# Automatic context expansion

Ledger row 601 includes actual serving-window growth and a visible overflow notice. The session
runtime requests capacity after queued commands and model routing settle, before microcompaction
or automatic compaction. It uses provider-reported usage plus new input when available, otherwise
the existing estimator, and preserves the compaction policy's output and safety reserves.

The optional public `Model.admitContext` port is implemented only for the Host-bound Engine
provider. It resolves the existing request-scoped Host credential/endpoint and abort signal.
The HTTP operation has a 30-second deadline and propagates disconnect cancellation to the owner.
Invocation wrappers preserve the port and their task, workspace and processing-tier scopes.
Settled capacity is an immutable per-step Model view, refreshed every step including after
unload/restart/model switch, never a persisted provider setting or a second authority.

`POST /orvlet/context/admit` accepts `{model, requiredContextTokens}` (positive integer, at most
1,048,576; 4 KiB body). The existing token, Host and Origin checks apply. Only the owner can use
it; named-key/LAN gateway and no-load callers cannot resize models. The validated response names
the requested model, previous/settled serving windows, trained ceiling, and `unchanged`,
`expanded` or `refused`, with an English refusal reason. No prompt, token or private identity is
sent in this counts-only operation.

`EngineModelHost` owns resident slots and holds the existing exclusive turn gate while resolving
the current model/preset, loading if needed, evaluating capacity and committing growth. It checks
cancellation before mutation. Growth is monotonic within a resident load; duplicate/smaller
requests are idempotent. Explicit context loads/presets remain hard ceilings. Automatic loads
grow in bounded doubling steps up to trained capacity, subject to governor memory admission.
Unsupported native configurations return a refusal. Saved profiles and unrelated settings stay
authoritative.

An alias whose requested profile differs from the resident slot is not resized or reported as
settled. Admission returns a conflict so ordinary model selection applies that explicit preset
first; admission on the loaded preset then honors its cap. Context admission never invokes an
unload-first profile replacement as a side effect of probing capacity.

All Engine configuration changes, including presets, prompt reuse, library folders and idle TTL,
take that same exclusive gate. Validation still precedes admission; the configure operation's
existing first-mutation fence follows it. Cancellation while queued applies nothing. Once the
fence is crossed, the existing terminal-outcome protocol completes the mutation. Prompt-cache
retirement and TTL rescheduling apply after active generation/growth completes, and gate release
reschedules idle work with the new options. No caller of `configure` already owns this gate.
An active embedding load therefore completes against its captured identity before queued
configuration clears or replaces the selection. A request queued behind configuration still
revalidates its captured workspace/model identity and cannot retarget itself to the new root.

Ordinary MLX and single-slot GGUF grow their idle native serving ceiling after admitting the
whole new turn alongside retained caches. Trained capacity comes from original model metadata.
Caches are retired only after admission succeeds. Configurations requiring replacement build an
admitted candidate while the original remains resident; temporary weights/cache overlap counts
against the governor. A fully successful candidate replaces the slot atomically. Failure or
cancellation disposes of it and leaves the original model, profile and capacity usable. There is
no unload-first retry. Real inference still makes authoritative token and memory admission.

Growth adds a durable local transcript notice naming the old/new windows. Refused growth adds
one notice per distinct reason/window in a turn when the settled safe input budget is under
pressure, explaining the limit and existing compaction fallback. Local-only tool policy metadata
is excluded from the estimate (`specs/extended-model-context.md`). The current compaction strategy
and reactive recovery remain authoritative; no input
is silently dropped and a refusal never claims expansion. The existing local-notice event
projects live and through replay. Generation limits and usage use the settled per-step window.

Capacity notices alone carry an explicit user-message anchor in `ContextReloaded`. The runtime
persists them before publication as versioned `runtime/context_capacity_notice` session entries,
using the original event ID as the idempotency key and retaining the original turn, trace and
timestamp. This reuses the existing SQLite entry table; no SQL migration or provider message is
created. Other `ContextReloaded` replies, including `/reload`, remain live-only. A write failure
propagates instead of publishing an apparently durable notice.

Cold materialization validates the entry version, bounded text and identifiers, timestamp and
sequence. It accepts only notices whose user-message anchor remains on the active branch and
belongs to the recorded turn/session. Invalid, removed or mismatched anchors are ignored.
Original event IDs deduplicate live and durable copies; restored notices are ordered after their
anchored user input and before the following model response, preserving timestamp/sequence order
within a turn. Reloading a snapshot does not append another notice or another product turn.
Older databases need no backfill: historical memory-only notices cannot be reconstructed.
When entries were read successfully, they are authoritative even when empty; an uncommitted
memory-journal notice from a failed write cannot reappear in the stored snapshot. A runtime without
a persistence store still presents its validated live notices through the existing memory path.
Older clients ignore the new entry type, and rollback leaves it intact. Cold restoration never
restores serving capacity as a provider setting: the next request re-admits through Engine.

The focused regression closes/reopens a real SQLite store, uses the actual runtime admission and
publication path, and materializes through the product projection with an empty memory journal.
It checks growth/refusal/unavailable notices, stable IDs, ordering, live-plus-durable deduplication,
invalid records, rewind branch exclusion, and unchanged provider prompt messages/settings.

Verification covers protocol/auth boundaries, immutable wrapper/tier propagation, ordering before
compaction, explicit caps, cancellation, concurrent admission, trained limits, memory refusal
and rollback. Actual desktop acceptance uses the installed Llama 3.2 1B GGUF Automatic load
(32K initial, larger trained capacity), confirms native growth and retained history, and observes
the notice. MLX, batched GGUF, replay/restart and refusal gates are reported separately from
scripted tests. Qualification downloads no model and mutates no real profile.

The opt-in `tests/fixtures/wave20-context-expansion-acceptance.mjs` fixture drives the real
unpackaged Electron composer and Host-bound Engine provider. It clones the installed GGUF
into a disposable home, loads Automatic through the existing UI, submits synthetic history
beyond the initial serving window, and requires a visible growth notice, successful native
token usage beyond that window, and retained transcript. A clean quit/relaunch must replay
the same task, notice and messages before a new real request. A separate explicit-cap phase
checks the visible refusal and unchanged native cap. If generation remains active, it uses
the normal Stop control and records whether cancellation actually occurred. The accepted
2026-10-02 run completed its refusal without Stop; cancelledAfterNotice is false and
successful fallback generation is unqualified. Candidate source/asset
fingerprints and an externally supplied expected Engine binary hash guard both launches.
The fixture does not inject Model implementations, Engine credentials, endpoint overrides,
session events or accepted state. Read-only database evidence contains identifiers/counts,
not prompt contents. Screenshots and receipts stay in the chosen local run directory.

## First request larger than the loaded context (row 2223)

Product rule: when a model that supports context admission (the Engine provider) cannot hold the session's first request,
the session is refused instead of compacting on the first message. Compaction cannot shrink the system prompt and tool
schemas, so summarizing a conversation that has no history only fails mid-turn.

State ownership: `expandContextForStep` (runs before every model step, after admission settles the serving window) owns the
decision. The first request is a step with no model step before it and no assistant or tool entry in the request. When
admission leaves the window unchanged or refused and the request estimate (the same one admission uses: messages plus tool
schemas) is at or over the auto-compact threshold of the settled window, the turn fails with an `invalid_input` error that
names the loaded context, the request estimate and the smallest workable context (`requiredServingContext`). An expanded
window, an unavailable probe, a model without `admitContext`, and any later request keep the existing notice and
compaction behavior. Cloud models are unchanged.

Acceptance: a first request of about 6,000 tokens against a loaded context of 4,096 that admission will not grow fails
with a message containing "loaded context (4,096 tokens)" and the required size; no compaction runs and no notice event is
written.

### Executed (row 2223, 2026-10-30)

A real CLI agent session against a real Engine: the installed `orvlet app-server` (2026.10.20.3 build,
2026-10-30 12:14, containing this row's code) was started over stdio by `createOrvletAgentService`; the
Host resolved the engine endpoint/token per request; the engine loaded the real
`mlx-community--Qwen3-0.6B-4bit` at **2,048** tokens. The first request measured **2,192** tokens
(system prompt plus tool schemas plus the message). The session ended `status: error`,
`lastError.code: INVALID_INPUT` with:

`This model's loaded context (2,048 tokens) is smaller than the first request (about 2,192 tokens: system
prompt, tool schemas and your message). Load it with a context of at least 3,507 tokens, or use a model
with a larger context.`

Only the user message exists in the transcript; no compaction notice or summary event was written.
Fixture: `docs/parity-workstreams/receipts/w21-20261030/2223/run.mts` (exit 0, `ROW2223_REFUSED_OK`).
