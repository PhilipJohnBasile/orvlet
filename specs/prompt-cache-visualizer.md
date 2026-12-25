# Prompt cache timeline

## Goal

In the Developer tools pane, the user sees for every main-turn model request of the task how much
of the prompt came from the provider's prompt cache, how much was newly written to it and how much
was processed uncached, request after request and grouped by turn, so a prompt change that stops
cache reuse is visible. It is built from the usage each provider reports; Orvlet does not see the
provider's cache and does not claim byte-level knowledge of it.

Design reference: Anthropic prompt caching reuses a byte-identical prompt prefix; the timeline shows
the effect of that prefix through the reported token counts. No code was copied.

## Data

`session/debug` rounds (`specs/request-timing.md`, `apps/orvlet-cli/.../session-debug.ts`): per
main-turn request the provider-reported `inputTokens` (all prompt tokens, cached included),
`cachedInputTokens` (read from the cache), `cachedWriteInputTokens` (written), the per-request hit
rate and the `turnId`. Kept in the agent's memory only (200 rounds per task).

## View (Developer tools pane → Prompt cache timeline)

- One row per request in order, a separator line between turns.
- A bar on a shared token scale (the largest prompt of the task): read from the cache, written to
  the cache, not cached (input − read − written, never negative). The row ends with the prompt
  size and the hit rate (`—` when unknown).
- **Prefix not reused**: a row is marked when the provider reports cache use for the task and the
  request read less than 90% of the previous request's prompt from the cache. A completed request can additionally carry a bounded likely cause as specified below. Older
  Hosts without that field retain the generic prefix-not-reused note.
- A provider that reported no cached tokens for any request of the task shows "This provider
  reported no cached prompt tokens for these requests." and the bars are all "not cached".
- Row 1500 (`specs/provider-cache-controls.md`): each row names whether the provider reported its
  cache reads ("Provider reported N of M …") or not ("Cache use not reported by the provider
  (unknown)", drawn as a dashed "Not reported (unknown)" bar, never "not cached"), the provider
  response id and the cache controls the request sent. A task whose provider reported nothing shows
  "This provider did not report cache use for these requests; the amounts are unknown." instead of
  the reported-zero note. Each row also names the account scope it was sent under and marks a change
  of provider or saved credential; above the rows, a **Warm cache** button warms the task's own
  engine partition when its latest request went to the Orvlet Engine.

## Verification

- `packages/ui/test/requestTimingView.test.ts`: the split of each request (read, written, not
  cached, clamped), the shared scale, the turn grouping, the prefix-not-reused rule (only when the
  provider reports cache use) and the rendered section.
- `apps/orvlet-cli/packages/bootstrap/test/session-debug-timing.test.ts`: rounds keep the turn and
  the cached token counts.

## Cache miss attribution (row 1386)

The model adapter owns one bounded observer per Host adapter, shared by its selected serving
models. Only successfully completed main-turn requests with a session ID, positive input count
and a known cache-read count advance that session's observation. Failed requests, cancelled
requests, auxiliary queries and an older completion cannot overwrite a newer observation.
At most 2,048 sessions are retained in memory; restarting the Host starts a new comparison
baseline. Neither the digest nor the request content is persisted or logged.

A miss uses the existing less-than-90-percent prefix-reuse rule and requires evidence that
this session's provider reported cache activity. The adapter compares the actual submitted
system/developer messages and tool definitions, from the exact transformed `options.messages` and `options.tools` submitted to the SDK. The
comparison retains only provider-facing tool name/type/description/JSON schema/provider ID and
arguments/strict flag/provider options. Local execute, validation and approval callbacks and
local permission metadata are omitted, so they cannot suppress or fabricate a wire-prefix change. It stores
only a SHA-256 digest, serving provider/model IDs, token counts and timestamps. Canonical
digest work is bounded to depth 32, 65,536 nodes and 16 MiB; unsupported or oversized input
leaves the digest unknown and cannot produce a system/tools-change assertion.

Likely causes, in priority order, are `model_changed` (provider or serving model changed),
`system_or_tools_changed` (the comparable digest changed), `likely_expired` (see below), and
`other`. A first observation or unknown cache-read usage receives no cause.

`likely_expired` is keyed by the **vendor**, never by the wire format. The vendor is known only
when the serving endpoint is the vendor's own API host: `api.anthropic.com` with the Anthropic
Messages API, or `api.openai.com` with an OpenAI API. Any other endpoint — a local server, a
gateway, Bedrock/Vertex, or another company that speaks the Anthropic or OpenAI format — never
receives an expiry assertion, however long the idle gap.

- Anthropic caches only prompt prefixes marked with `cache_control`, for the TTL the request
  asked for (default five minutes; `ttl: "1h"` for one hour), refreshed by each cache hit. The
  observer reads the TTL Orvlet itself submitted on the previous request (the longest requested
  TTL among its `cache_control` marks; Orvlet's own marks use the five-minute default). The
  unchanged prefix whose last cache activity is older than that TTL is `likely_expired`. A
  request without any `cache_control` mark gives no expiry claim.
- OpenAI caching is automatic and its eviction time is not requested by Orvlet. Only a gap of
  over 24 hours (the longest documented retention) is `likely_expired`; the ordinary
  five-to-ten-minute (up to one hour) eviction therefore shows as `other`.

These thresholds are diagnostic heuristics, not a measurement of the remote cache.

The completed status carries the enum through the public model contract. The owning runtime
records a validated cause and that completed physical request ID with the existing model
usage fact, matching session, trace, query source, serving model and operation. The observer
never writes a second usage store. `session/debug` carries the same validated cause into its
existing bounded 200-round snapshot. The timeline displays `Likely cause: …`; old rounds
without attribution keep their existing note. An inferred cause is not a token count or cost.

Migration `0030_prompt_cache_miss_attribution` adds nullable `cache_miss_cause` and
`cache_miss_request_id` columns to `model_usage`. Existing rows remain unchanged and unknown.
The cause column accepts only the four enum values. Existing 30-day usage retention applies.
Compatibility and rollback are additive: an older application ignores the new columns; keep
them and their recorded facts when reverting application code. No destructive rollback or
prompt-content backfill is performed.

`/cost` shows the latest 200 recorded causes of the task and its descendants (the existing
16-level ownership tree), newest first, identified by the real request ID and the originating
agent/session. More results set a truncation flag and an explicit bounded-history note. Older
Hosts omit the optional result fields and the section is absent. Both legacy and v4 usage
responses runtime-validate the same bounded enum and row schema.

Acceptance retains real completed-request usage as its source: generate and stream callers
publish a changed-prefix cause after an established cache write; retries/failures, unknown
counts, stale completions and other sessions cannot poison it. Migrated SQLite upserts retain
the cause and physical request ID, and reopened usage queries preserve root/child attribution
and the 200-row bound. The combined app must show the same cause in the timeline and `/cost`
without changing existing token/cost totals, approvals or request routing.

Built-agent acceptance: `tests/prompt-cache-miss-cause-built-cli-row1386.test.ts` starts the built
`orvlet.cjs app-server --stdio --surface desktop` (the Local Host's agent process) against a
scripted OpenAI-compatible model on 127.0.0.1 that reports `prompt_tokens_details.cached_tokens`.
Through real v4 commands it runs a first request, a reused prefix (no miss), Plan mode (the
submitted tools change: `system_or_tools_changed`), a model switch (`model_changed`) and an
unexplained miss on the same model and prefix (`other`). `session/debug` and
`v4/conversation/usage` name the same physical request IDs and causes, newest first in `/cost`;
per-model token totals keep exactly the provider-reported reads. The actual
`TaskCostCacheMisses` and `PromptCacheTimelineSection` components render the captured responses
(`packages/ui/test/fixtures/renderPromptCacheMissRow1386.tsx`). A new agent process resumes the
session and returns the same persisted causes while the in-memory timeline starts empty.
`tests/prompt-cache-expiry-built-cli-row1386.test.ts` (opt-in: it runs only when
`ORVLET_ROW1386_EXPIRY_WAIT_MS` is set) keeps the same built agent idle for that real time against an
Anthropic-format loopback endpoint and asserts the opposite of an expiry claim: a scripted
endpoint is not the vendor, so the miss stays `other`. `likely_expired` itself needs the vendor's
own endpoint and is covered by the observer unit tests (vendor host, requested five-minute and
one-hour TTLs, OpenAI 24 hours, unknown endpoints); scripted cache counts do not prove any live
provider's cache.

Desktop acceptance: `tests/fixtures/row1386-desktop-acceptance.ts` (one operator holding the
Electron lock; `ORVLET_FIXTURE_OUTPUT=<new dir>`) runs the unpackaged app, its Local Host and the
built agent with `--use-mock-keychain` in a disposable profile against the same scripted
cache-reporting loopback model. Through the ordinary composer, mode menu (Plan) and model menu
(including the app's "Switching models mid-task can lose cached context" confirmation) it produces
the three causes, checks `/cost` lists them with the persisted physical request IDs newest first,
opens Developer tools from the side pane and checks the prompt cache timeline names the same
causes, then relaunches the same profile and checks `/cost` again without any model request.

## Replay ordering, signature reset, persisted continuation, and prompt snapshots (row 3321)

To keep prompt prefixes byte-identical between live turns and cold-resumed sessions — and to
prevent provider signature rejections or silent prefix churn from breaking prompt caching — the
agent runtime and model adapter enforce the following invariants:

- **Assistant `blockIndex` interleaved replay ordering.** Every assistant reasoning block, text
  block, and tool call receives a shared monotonic non-negative integer `blockIndex` at emission
  time (streamed or non-streamed) and persists it on its `TextPart`, `ReasoningPart`, and
  `ToolPart` rows (re-written on every tool-state update; non-model display artifacts such as
  browser turn-end screenshots are excluded). When every block of an assistant message carries a
  valid `blockIndex`, both live history and cold-resume hydration sort and emit wire parts in exact
  interleaved `blockIndex` order (stripping `blockIndex` before serialization to provider SDKs).
  Keep this index when collecting tool calls from response groups or the flat result. A
  call may be listed in both forms. If the grouped entry lacks an index, use the matching
  flat entry's valid index, without adding another call or changing its arguments.
  Historical persisted messages missing `blockIndex` fall back cleanly to the legacy reasoning →
  text → tool-call order without mutating old records.
- **Persistent `signedReasoningReset` tombstone and pre-MCS Anthropic normalization.**
  - Removing reasoning-only or whitespace-only assistant messages for Anthropic Messages happens in
    core request projection (`provider-request-messages.ts`) *before* mid-conversation system (MCS)
    message placement rather than inside the adapter after MCS placement, preventing Anthropic 400
    errors where a `system` message precedes a `user` message after an assistant is deleted. When a
    pruned reasoning-only or blank assistant carries `signedReasoningReset: true`, pre-MCS pruning
    retains the reset boundary by carrying `signedReasoningReset: true` forward onto the first
    surviving assistant after it (or onto the final projected non-assistant message when no
    surviving assistant follows yet, such as an immediate output-limit `Continue` or follow-up user
    message), and `removeReasoningBeforeRepairMarker` honors `signedReasoningReset: true` on that
    boundary message so pre-reset signed thinking is never re-sent. Empty (`""` / `[]`) assistant
    placeholders remain untouched for token/usage anchoring, and non-final empty/blank array
    assistant messages passed directly to the adapter are repaired in place with `"(no content)"`.
  - Anthropic thinking-signature rejection matching strips backticks before matching phrases such
    as `"signature in thinking block"` while preserving Orvlet's `anthropic-5x-rules.ts`
    conversation-binding checks. Provider/model reasoning replay uses strict `(providerId, modelId)`
    equality with no cross-provider account grouping tables.
  - When a retry repairs rejected Anthropic thinking signatures and succeeds, the model result /
    finish event sets `signedReasoningReset: true` and, for history-bound Claude 5.x models, both
    `generateText` and `streamText` annotate the repaired reply's thinking blocks with the
    post-repair `orvlet.thinkingPrefix` digest computed over the repaired request prefix. The
    runtime stamps `signedReasoningReset: true` on the live assistant message and persists it in
    `AssistantMessageInfo.metadata`, so subsequent turns and cold-resumed sessions strip historical
    reasoning blocks strictly before the latest reset marker up front and produce the exact same
    prefix without re-triggering 400 rejections or falsely failing `clientCheck` binding checks.
- **Persisted output-limit `Continue` entries.** When a main turn hits `max_tokens` / `length` and
  injects the automatic output-token continuation prompt, the runtime persists it as a hidden
  `model-only` user message (`source: "output_token_continuation"`) without advancing
  `latestConversationMessageId` and records it in canonical `MessageHistory` without a turn-local
  `queryScope`. Live continuation turns and cold-resumed turns therefore replay the exact same
  continuation entry and keep their prompt prefix aligned.
- **Persistent `runtime/prompt_snapshot` with `promptProfileDigest` invalidation.** For main
  interactive sessions (excluding subagents, workflows, and execution-scoped turns), the runtime
  persists the rendered leading system prompt messages in `session_entry` under
  `runtime/prompt_snapshot`, tagged with `{ model: { providerId, modelId }, promptProfileDigest, system }`.
  `promptProfileDigest` is a canonical SHA-256 digest of user-controlled prompt profile settings
  (resolved runtime prompt profile, system prompt profile, agent profile instructions/settings,
  custom system prompt, prompt templates/variables, output style, and language), deliberately
  excluding application version and built-in default prompt copy. As a result:
  - Resuming a session across app upgrades with unchanged user settings and the same
    `(providerId, modelId)` reuses the frozen leading system messages byte-for-byte, preserving
    provider prompt-cache hits.
  - Editing any user Prompt Profile setting (`specs/prompt-profiles.md`) changes
    `promptProfileDigest`, automatically invalidating the snapshot so fresh system messages are
    rebuilt and re-recorded.
  - Explicit `/reload` clears the in-memory snapshot and writes a `{ cleared: true }` tombstone
    entry so resumed sessions also rebuild fresh context.
- **Retry-After positive jitter and shared admission retry cooldown.** In `runner-retry.ts`,
  provider `Retry-After` delays keep Orvlet's monotonic chunked sleep and `providerRateLimitResetDelayMs`
  precedence while adding bounded positive jitter (`+0..25%`, capped at `+5s`, never below the
  provider's `Retry-After` floor; omitted when `jitter: false`). Rate-limit cooldowns are shared
  per `(providerId, modelId)` bucket across concurrent subagents/workflows via both an optional
  `ModelRequestAdmission.retryCooldownMs` port method and a bounded process-local cooldown map,
  preventing synchronized 429 retry storms without adding hidden extra retries.

### Verification (row 3321)

- `apps/orvlet-cli/packages/adapters/test/replayOrderingAndResponses.row3321.test.ts`: interleaved
  `blockIndex` wire ordering and legacy fallback, Anthropic ordered folding rules, backtick-tolerant
  signature rejection matching, `signedReasoningReset` prefix projection (including propagated
  non-assistant boundary messages), non-local Claude 5.x (`clientCheck: true`) post-repair
  `thinkingPrefix` digest recomputation across `generateText` and `streamText` without loosening
  mismatches, stateless OpenAI Responses `include: ["reasoning.encrypted_content"]` and trailing
  reasoning cleanup, and `runner-retry.ts` positive `Retry-After` jitter and shared admission
  cooldown.
- `apps/orvlet-cli/packages/core/test/promptSnapshotAndContinue.row3321.test.ts`: live vs
  cold-resume byte-identical `blockIndex` replay, `signedReasoningReset` persistence round-trip,
  pre-MCS blank/reasoning-only assistant removal with `signedReasoningReset` boundary retention,
  persisted hidden `Continue` round-trip, and `runtime/prompt_snapshot` caching,
  `promptProfileDigest` invalidation, and `/reload` tombstones.
