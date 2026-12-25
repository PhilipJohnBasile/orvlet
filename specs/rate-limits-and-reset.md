# Provider rate limits and reset times

## Goal

Hosted providers report how much of a rate limit is left and when it resets in the headers of every
model response. Orvlet shows exactly those values per provider, with their reset times, so the user
can see why requests are throttled and when capacity returns. Orvlet has no plans, quotas or
accounts of its own: nothing here is estimated, counted locally, reset by Orvlet or looked up from a
provider's account API. A provider that sends no rate-limit headers (most local servers) shows
nothing.

This replaces a removed simulation that invented plan quotas.

## Capture (agent runtime)

- The model adapter wraps each provider's transport (`createProviderRateLimitCaptureFetch`,
  `apps/orvlet-cli/packages/adapters/src/model/provider-rate-limits.ts`) directly above the
  credential/signing layer and below credential-pool rotation, so every physical response is seen,
  including a 429 that rotation then retries with another key. It reads response headers only; the
  response is returned unchanged and a parse error never fails the request.
- Headers read (names are case-insensitive; the parser is
  `parseProviderRateLimitHeaders` in `packages/shared/src/provider-rate-limits.ts`):

  | Header                                                                                                                                                    | Window                                                           | Values reported by the provider                                                                                                                     |
  | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `x-ratelimit-limit-<w>`, `x-ratelimit-remaining-<w>`, `x-ratelimit-reset-<w>` (OpenAI, Groq and other OpenAI-compatible services)                         | `<w>` (`requests`, `tokens`, …)                                  | duration such as `1s`, `6m0s`, `20ms`, `1h2m3s`; a bare number is seconds                                                                           |
  | `anthropic-ratelimit-<w>-limit`, `-remaining`, `-reset`                                                                                                   | `<w>` (`requests`, `tokens`, `input-tokens`, `output-tokens`, …) | RFC 3339 time; a bare number is Unix seconds                                                                                                        |
  | `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset`, and the legacy field names `ratelimit-limit`, `ratelimit-remaining`, `ratelimit-reset` | `general`                                                        | a duration with a unit; a number above 10¹² is Unix milliseconds, above 10⁹ Unix seconds, otherwise seconds from now; otherwise an HTTP or ISO date |
  | `RateLimit-Policy` (draft-11)                                                                                                                             | one policy per structured-field list item                        | `"name";q=<quota>;qu="<unit>";w=<seconds>`; qu defaults to `requests`, and w describes policy window length                                         |
  | `RateLimit` (draft-11)                                                                                                                                    | one live usage window per structured-field list item             | `"name";r=<remaining>;t=<seconds>`; t is an effective window, not an exact reset time                                                               |

- The HTTPAPI RateLimit and RateLimit-Policy field support follows
  [RateLimit header fields for HTTP, draft-11 as retrieved on 2026-09-30](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/11/)
  (work in progress, not a published RFC). Structured lists use
  [RFC 9651 Structured Field Values for HTTP](https://www.rfc-editor.org/rfc/rfc9651.html)'s item/string/parameter
  grammar, accept at most 16 items from a field of at most 4,096 characters, and ignore malformed
  fields. Policy and live-usage items are associated by their provider-reported name and, when
  both items report one, their matching partition key. Partition keys are validated but never
  included in the result. A matching policy contributes its reported quota and unit; an unmatched
  live item still reports its
  remaining value. w is shown as the policy window length; t is shown as the effective window.
  Neither is presented as a reset time because the draft does not define either as an exact reset
  timestamp. A reported quota unit is appended to the window label when available. No policy,
  quota, use, reset or entitlement is inferred locally.

- A window keeps `limit` and `remaining` only when they are finite non-negative numbers, and
  `resetAt` (an absolute ISO time computed from the response time) only when the reset value parses;
  the raw reset text is kept as `reset` (at most 64 characters). At most 16 windows per response.
- A response is recorded when it carries at least one window, or a retry time with status 429.
  The record is `{ providerId, credentialRef?, observedAt, httpStatus, windows, retryAfterAt? }`.
  `credentialRef` is the opaque saved-credential reference that signed the request (never a key;
  the same reference the provider settings show), so each account of a provider
  (`specs/provider-account-switcher.md`) has its own record. When the Host resolved the request to
  a task's own account — a pin or the most-quota policy (row 3073) — the record names *that*
  account's reference, not the active account's (row 3073).
- The store is memory only in the agent process: the latest record per provider id and saved
  credential (the newest response wins), at most 64 records, least recently updated first out. It is never written to
  disk, logged or sent anywhere, and an agent restart forgets it. Header values are numbers and
  times, never credentials.
- With a credential pool (`specs/credential-pools.md`) the record describes the key that answered
  last; key ids are not recorded.

## Protocol

`session/providerRateLimits` `{ sessionId }` → `{ sessionId, providers: ProviderRateLimitSnapshot[] }`
(schema in `packages/shared/src/provider-rate-limits.ts`, sorted by provider id). It is a read-only
request routed like `session/lastModelRequest`: the Host sends it to the agent that owns the task's
workspace (`workspaceIdentity?.trim() || workspacePath`, remote session id kept) through
`IOrvletAgentService.readProviderRateLimits`, only to an agent that is already running. The session
id routes the request; the answer covers every provider that agent process has talked to. A remote
workspace asks its own agent, so its limits are the remote host's.

## Wording

`formatProviderRateLimitLines` (shared, used by the desktop and the CLI):

- Header: `<provider id> · reported <local time> · HTTP <status>`. When the record has a
  `credentialRef`, the desktop adds ` · account <name>` for the provider's account that holds that
  reference (from the provider settings view), and the CLI adds ` · credential …<last 8
characters of the reference>`.
- One line per window: `<Label>: <remaining> of <limit> left · resets <local time> (in <duration>)`.
  Labels: `requests` → Requests, `tokens` → Tokens, `input-tokens` → Input tokens,
  `output-tokens` → Output tokens, `general` → Rate limit, anything else as sent with dashes as
  spaces. A missing part is left out (`<remaining> left`, `limit <limit>`). A reset time that has
  passed reads `reset at <time> (passed; the next response shows current values)`; a reset value
  that did not parse is shown as sent (`resets "<raw>"`).
- A reported quota unit follows the window label in parentheses. Provider-reported policy and
  effective windows are shown as durations; they do not assert exact reset times.
- A retry time: `Retry after <local time> (in <duration>)`.

## Desktop

- The composer's `/limits` (no arguments, no attachments) opens the **Provider rate limits** dialog
  for the open task; it is listed in the slash command menu once the task has a session. A task
  without a session shows the toast "Send a message first; no provider has answered yet.".
- The dialog lists each provider with the lines above, **Refresh**, and the note "Values come from
  the rate-limit headers of each provider's last response to this workspace's agent. Orvlet never
  estimates them." Without records: "No provider has reported rate limits since the agent started.
  Local servers usually send none." A failed read shows the error with **Retry**.
- A configured CLIProxyAPI hub adds a separate read-only section (`specs/cliproxy-hub-row3120.md`):
  **Refresh hub limits** reads the hub only when clicked, names the hub and read time, and shows
  each account's reported windows with the provider's own observation time. It is not Orvlet
  billing or an entitlement, it never resets or redeems a credit, and a failed refresh keeps the
  last successful windows marked stale.

## CLI

`/limits` prints the same lines for the providers the current process has talked to, or "No
provider has reported rate limits since this session started.". It is listed in `/help`, reads the
in-process store and sends nothing to the model. Arguments print "Usage: /limits".

## Verification

- `tests/provider-rate-limits.test.ts` (parser): OpenAI durations, Anthropic RFC 3339 and
  Unix-second resets, the generic and IETF headers with the epoch-milliseconds, epoch-seconds and
  delta rules, Retry-After in seconds, milliseconds and HTTP dates, invalid numbers dropped, the
  16-window bound, no record without rate-limit headers, and the wording (passed resets, missing
  parts, unparsed resets).
- `tests/provider-rate-limits.test.ts` (agent): the real model adapter (`AiSdkModelAdapter`) against
  local HTTP servers that answer with OpenAI-style and Anthropic-style header sets documented by
  those providers (no real provider is contacted); the store read through the agent's protocol
  query returns both providers with their reset times; a 429 with `retry-after` records the retry
  time; a response without headers leaves the record unchanged; the response still streams.
- `apps/orvlet-cli/packages/cli/test/limits-command.test.ts`: `/limits` output, the empty case,
  arguments and `/help`.
- `packages/ui/test/providerRateLimitsDialog.test.ts`: `/limits` parsing and the dialog summary.
