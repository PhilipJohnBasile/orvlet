# Provider cache controls and provider-reported cache diagnostics (row 1500)

## Goal

Orvlet exposes the prompt cache controls a provider actually supports (partition key, cache
breakpoints, retention and explicit warming), sends each one only where the provider documents
it, and shows for every completed request what was sent and what the provider itself reported.
A provider's report, a missing report and Orvlet's own estimates are never shown as the same
thing: an unknown count is never displayed as zero, and a heuristic is never displayed as a
provider-confirmed hit.

Related rows keep their own scope: row 1386 (likely cause of a miss, a heuristic), row 1064
(engine cache warming from Settings), row 1075 (prompt cache timeline).

## Cache surfaces

The **cache surface** of a physical request is derived only from the request actually sent (URL,
provider id, body), never from the wire format alone:

| Surface | When | Partition | Breakpoints | Retention | Warming |
| --- | --- | --- | --- | --- | --- |
| `openai` | `https://api.openai.com`, Responses or Chat Completions | `prompt_cache_key` when the provider declares it | none (automatic prefix caching) | `prompt_cache_retention`: `in_memory` or `24h` | not wired |
| `anthropic` | `https://api.anthropic.com`, Messages | none | `cache_control` marks Orvlet places (system blocks) | `cache_control.ttl`: `5m` or `1h` | not wired |
| `orvlet-engine` | provider `orvlet-engine` on a validated engine loopback endpoint | `prompt_cache_key` (an engine partition) | none | none: the engine keeps at most 8 partitions until it evicts them | `POST /orvlet/cache/warm` for a task's partition |
| `other` | every other endpoint (local servers, gateways, Bedrock, Vertex, other companies speaking the same formats) | as the provider template declares | marks are sent in the Anthropic format but their effect is unknown | none | none |

### Test-only cache surface doubles (row 1646)

A loopback provider double can stand in for a cache surface only in an isolated test environment,
so the idle compaction and the resume warning (`specs/prompt-cache-idle.md`) can be exercised end to
end without a real provider key:

- The agent process reads `ORVLET_TEST_PROMPT_CACHE_SURFACES`: a comma-separated list (at most 8)
  of `<surface>@<origin>`, for example `anthropic@http://127.0.0.1:54321`. Nothing in Orvlet sets the
  variable; it is not reachable from settings, RPC, the renderer or a provider template.
- It is accepted only when the process runs under an isolated home: the `HOME` the process sees
  differs from the operating-system account's own home directory (`os.userInfo().homedir`). Under
  the user's real home, or when the account home cannot be read, the whole variable is ignored.
- Only `anthropic` and `orvlet-engine` can be declared, only for an `http:` origin on a loopback
  literal (`127.0.0.1`, `[::1]` or `localhost`) with an explicit port, and only with the same path
  rule as the real surface (`/messages` for `anthropic`, `/v1/...` for `orvlet-engine`). Any other
  entry is ignored. A public host, and therefore every provider host a shipped app talks to, can
  never be declared; without the variable every request keeps the table above (only
  `api.anthropic.com` is `anthropic`).
- Everything else follows from the request actually sent: the breakpoints and TTLs come from the
  `cache_control` marks in the body (retention still writes `ttl` only for `api.anthropic.com`, so a
  double sees Orvlet's default marks: 5 minutes), and cache counts are whatever the double reports.
- The wire report of such a request carries `testDouble: true`, so diagnostics and receipts never
  present a double as a real provider.

"Not wired" means Orvlet does not send anything for it; the diagnostics say so explicitly. OpenAI's
announced explicit breakpoints, warming and append-only configuration updates for GPT-6
(`https://openai.com/index/better-prompt-caching-for-gpt-6`) have no Orvlet wire mapping: their
request fields were not available to this implementation, so they are reported as
`not_wired`, and tool or effort changes remain ordinary full-request changes.

## Retention (request option `promptCacheRetention`)

A provider request option (`api.requestOptions.promptCacheRetention`,
`specs/cloud-provider-credentials.md`, "Request options"): `standard` or `extended`, labelled
**Prompt cache retention**: Standard, Extended. It is mapped by `mapProviderRequestOptions`, so the
card, the model editor, the request inspector's Request settings and the wire use one rule:

- OpenAI's own host (`https://api.openai.com`, Responses or Chat Completions):
  `prompt_cache_retention` = `in_memory` (Standard) or `24h` (Extended), unless the body already
  carries one (the model's rules win; reported as kept).
- Anthropic's own host (`https://api.anthropic.com`, Messages): `ttl` = `5m` (Standard) or `1h`
  (Extended) written into every existing `cache_control` mark of the body that has no `ttl`. Orvlet
  never adds a mark for retention; a request without marks reports the option as skipped ("The
  request has no cache breakpoint."). Marks are visited in Anthropic's prompt order (tools, system,
  messages) and `1h` is never written after a mark that already carries a shorter TTL, because
  Anthropic refuses a longer TTL after a shorter one; such later marks keep the default (5 minutes).
  When every unmarked mark comes after such a shorter mark, nothing is written and the option is
  reported as kept with that TTL.
- Every other endpoint: not sent, with the note "Not sent: only OpenAI's API (api.openai.com) and
  Anthropic's API (api.anthropic.com) accept a prompt cache retention; <API> here has none." This
  includes the Orvlet Engine, local servers, gateways and Bedrock/Vertex.

## Wire report (`cacheControls`)

The innermost transport layer (the request inspector's capture, `specs/request-inspector.md`)
derives a `ProviderCacheControls` report from the exact bytes of each physical request:

- `surface`: the cache surface above.
- `partition`: `sent` with the carrier (`prompt_cache_key`, `x-mtplx-session-id`, `id_slot`) and a
  12-hex fingerprint (SHA-256 of the carried value, never the value itself), or `not_sent`.
- `breakpoints`: the number of `cache_control` marks in an Anthropic-format body and their TTLs;
  state `sent` (anthropic surface), `sent_unverified` (marks sent to another surface), `none`
  (Anthropic format without marks) or `not_applicable` (another format).
- `retention`: `sent` with the wire value, `not_sent` with the Request settings note,
  `not_requested`, or `skipped` (option chosen, no mark to carry it).
- `warming`: `available` (engine surface), `not_wired` (openai, anthropic) or `unavailable`.
- `appendOnlyUpdates`: always `not_wired` (see above).
- `testDouble: true` only when the surface came from a test-only declaration (above).
- `account`: the account scope the request was sent under: `providerId`, the provider's
  saved-credential reference `credentialRef` when it has one (never a key or a key fingerprint), and
  `keyPool: true` when a key pool below the capture layer may re-send the request with another key
  of the same provider. Providers keep prompt caches per account, so diagnostics name it: the
  timeline and the dialog show "Account: provider <id>, credential <ref>" (or "no saved
  credential"), and a timeline row sent under another provider or credential than the previous
  request that reported one says "Sent under a different provider account than the previous
  request." A request without an account in its report is not counted as a change.

Bounds: at most 4,096 nodes are scanned for marks; anything beyond reports the count found so far
and `truncated: true`. The report is memory-only. It is attached to the inspector record
(`cacheControls`) and, keyed by the runner's request id (at most 256 entries, oldest dropped), to
the `model_request_completed` status of that request, so diagnostics match the actual completed
physical request and its provider response id.

## Provider-reported counts versus estimates

- `session/debug` rounds carry `cacheControls` and the existing provider-reported
  `cachedInputTokens`/`cachedWriteInputTokens`. A count the provider did not report stays absent
  (unknown); it is never coerced to zero.
- Prompt cache timeline (`specs/prompt-cache-visualizer.md`): each row names its source:
  "Provider reported N of M prompt tokens read from cache" (also when N is 0) or "Cache use not
  reported by the provider (unknown)", with the provider response id when known and a line for the
  controls sent ("Sent: partition key ·· retention 24h · 3 breakpoints (1h)" or the not-sent
  reason). A row without a provider report shows a hatched "unknown" bar, not a "not cached" bar.
  The summary note distinguishes "This provider reported no cached prompt tokens for these
  requests." (reported zeros) from "This provider did not report cache use for these requests;
  the amounts are unknown." (no report). The likely cause of row 1386 keeps its text
  ("Likely cause: ….") followed by "Orvlet's estimate, not reported by the provider.", and a note
  above the rows says token counts are the provider's own report while causes are estimates.
  Billing totals (`/cost`) keep using the provider usage exactly as before and are unchanged.
- **Unknown versus zero.** The AI SDK reports a missing cache count as 0 for every API format. The
  innermost transport therefore observes each successful response body as it streams through
  (bytes unchanged) and records, under the runner's request id, whether it carried a cache-read
  count (`cached_tokens`, `cache_read_input_tokens`) and a cache-write count
  (`cache_creation_input_tokens`). The `model_request_completed` status carries this as
  `cacheUsageReport { read, write }`; `session/debug` drops a count the response did not carry, so
  the timeline shows it as unknown. Cancelled streams record nothing and keep the previous
  behavior.
- The Last model request dialog shows a **Prompt cache** section with the same report.

## Explicit warming of a task's partition (engine only)

`session/warmPromptCache { sessionId }` (agent protocol; CLI `/warm-cache`; desktop **Warm cache**
button) asks the engine to prefill the task's last agent-step prompt into the task's own partition
without generating:

- The adapter keeps, in memory only, the last agent-step physical request of each session whose
  surface is `orvlet-engine` (at most 16 sessions; bodies up to 8 MiB; never persisted, logged or
  exported). It keeps the request's transport, URL and headers so the warm goes to the same engine
  instance with the same per-instance token, and never to another endpoint.
  A later engine request for the session replaces that source; a request whose body is oversized, not
  JSON, or lacks a `messages` array clears the session's previous source, so a warm never replays an
  older prompt (the warm then reports `no_request`).
- The warm request is `POST /orvlet/cache/warm` on that origin with `model`, `messages`, `tools`,
  `tool_choice`, `chat_template_kwargs`, `prompt_cache_key` and `cache_salt` from that body. No
  other field is sent; in particular no `max_tokens`, because the engine parses the warm body like a
  chat body and refuses `max_tokens: 0` (HTTP 400), while the route itself never generates. It never loads a model (the engine answers 409).
- Result: `warmed` with the engine's receipt (partition id, prompt, already-cached and kept tokens,
  `output_tokens` must be 0), `unsupported` (the task's last request did not go to the engine:
  "This provider has no cache warming in Orvlet; nothing was sent."), `no_request` ("No agent
  request of this task since the agent started; nothing was sent.") or `failed` with the engine's
  status. A failure is never reported as success. There is no retry and no background warming.
- Desktop: the Prompt cache timeline in Developer tools shows a **Warm cache** button only when the
  task's latest request that reported controls went to the engine (`warming: available`); for
  other providers it says "Cache warming for this provider is not wired in Orvlet; nothing can be
  sent." (`not_wired`) or "This provider has no cache warming in Orvlet; nothing can be sent."
  (`unavailable`). One click is one call (`IOrvletAgentService.warmPromptCache`, which asks only
  an agent that is already running, timeout 120 s); the button is disabled while warming, a
  result that arrives after the task changed is dropped, and the result line is the CLI's text
  (`describePromptCacheWarmResult`). A refusal or failure is shown as such, never as success.
- Warming runs no tools, produces no transcript entry and costs no provider tokens (local engine).
  It reuses the task's own partition key, so it cannot warm or read another task's partition.

## Partitioning invariants (unchanged, now tested end to end)

- Each task (session) uses its own `prompt_cache_key` partition (`specs/provider-neutral-models.md`,
  "Prompt cache keys"); another task never reads it, even with an identical prompt.
- Context compaction keeps the session's key; the compacted prefix is new content, so the next
  request's reported cache read is what the provider reports, not assumed.
- A model switch or a changed tool list is not given a synthetic miss or hit: the counts are the
  provider's; the cause is an estimate.

## Verification

- `tests/provider-cache-retention-row1500.test.ts`: mapping per endpoint and host, the Anthropic
  mark patch (applied, kept, skipped), not-sent notes, the model editor line and the dialog lines.
- `apps/orvlet-cli/packages/adapters/test/provider-cache-controls-row1500.test.ts`: the wire report
  for each surface and carrier, bounds, the requestId store, the engine warm store (only the engine
  surface, fields sent, results), and the transport chain writing retention onto the wire.
- `apps/orvlet-cli/packages/bootstrap/test/session-debug-timing.test.ts`: rounds keep
  `cacheControls` and unknown counts.
- `packages/ui/test/requestTimingView.test.ts`: provider-reported, reported-zero and unknown rows,
  the estimate label and the summary notes.
- `tests/orvlet-engine-warm-client.test.ts`: the Settings warm form (row 1064) sends no
  `max_tokens`.
- Desktop: `tests/fixtures/row1500-cache-warm-electron.mjs` (opt-in) runs the real Electron app,
  Local Host, built agent and release engine with a small MLX model: engine-reported timeline rows
  with account scope, Settings Clear cache, the Settings warm form on the real engine, Warm cache in
  Developer tools after the clear (receipt with 0 already cached), the next turn's engine-reported
  reuse, and the Last model request dialog's Prompt cache section.
- Real path: `tests/provider-cache-controls-real-engine-row1500.test.ts` (opt-in) runs the built
  agent (`orvlet.cjs app-server --stdio`) against the real Orvlet Engine serving two small MLX
  models through a recording loopback relay, and checks the wire and the engine-reported counts for
  repeat, tool change (Plan mode), model change, another task with the same prompt, compaction,
  clear + warm, and a second provider that reports no cache use.
