# Last model request inspector

## Goal

When a model answers strangely, the user can see exactly what Orvlet sent: the provider, model,
endpoint, headers, and the request body (system prompt, messages, tools, parameters) of the task's
last model request, with every credential removed. It is a local diagnostic: the request is kept in
the agent's memory only and is never written to disk or sent anywhere.

Design idea: Codex's `debug prompt-input` (Apache-2.0) prints the prompt a request would carry; no
code was copied from it.

## Capture (agent runtime)

- The model adapter wraps each provider's transport `fetch` (the innermost layer, after every
  request rewrite, so the captured body is the bytes that went on the wire). For each request it
  records: time, provider id, model id, the request's purpose (`agent_step` or another model call
  such as a title or compaction), HTTP method, URL, headers and body.
- Records are keyed by the session id of the model invocation context (the same id the task uses).
  Each session keeps two slots: the last `agent_step` request and the last request of any other
  purpose. The inspector shows the agent-step request, and falls back to the other slot only when
  the session has made no agent step yet; the dialog names the purpose.
- Memory bounds: 64 sessions (least recently written first out); a body larger than 4 MiB of JSON
  text is kept only up to that size with a note; image and other media data inside the body is
  replaced by `[<media type> data, N bytes]`. Nothing is persisted, logged or included in exports.
  A process restart forgets everything ("No model request since the agent started").
- Capturing never changes the request and never fails it: any capture error is swallowed.

- Request history (`specs/status-bar.md`, "Request history in the inspector"): a request sent
  inside a runner attempt carries the runner's `requestId` and is also kept in a per-session
  history (the latest 20, within 64 MiB of record text across sessions, oldest dropped first) so
  the model request monitor can show it by id. Same redaction, same memory-only rule.

- Request settings (`specs/model-capability-lifecycle.md`, "Applied and ignored settings"): each
  record carries `requestControls`, derived at the request options layer of that very request: the
  reasoning level and the effort fields in the body after the model's option map, the request
  options Orvlet wrote (`applied`), kept because the model's rules had already set the field
  (`kept`), skipped because their condition was not met (`skipped`), and the options that were not
  sent with the reason (`notSent`). Records of agents without it omit the field.

- Prompt cache controls (`specs/provider-cache-controls.md`): each record carries `cacheControls`,
  derived from the unredacted bytes at this same layer (surface, partition carrier and fingerprint,
  breakpoint count and TTLs, retention, warming, account scope by saved-credential reference), and
  the dialog shows it as a **Prompt cache**
  section. It never contains a cache key or credential.

## Redaction

Applied when the record is captured, so credential values never sit in the inspector's memory:

- Header values are replaced by `[redacted]` except for `content-type`, `accept`,
  `accept-encoding`, `content-length`, `user-agent`, `x-title`, `anthropic-version`,
  `anthropic-beta` and `openai-beta`.
- URL user info and query parameters whose name contains `key`, `token`, `secret`, `sig`,
  `password` or `auth` are replaced by `[redacted]`.
- Body object keys that name a credential (`api_key`, `apiKey`, `authorization`, `access_token`,
  `refresh_token`, `client_secret`, `password`, `secret`, `token`, `x-api-key` and similar) have
  their string values replaced by `[redacted]`.
- Every string in the record is passed through the provider's own credential redactor (the saved
  key and header values of that provider, as used for diagnostics; the values of headers that
  identify the client or describe the request, such as `user-agent` and `x-title`, are not
  credentials and stay readable) and through the token-shape
  patterns shared with the approval reviewer (bearer tokens, `sk-`, `ghp_`, `xox*-`, AWS access key
  ids, Google API keys, JWTs, private key blocks, `user:password@` in URLs). The conversation's
  ordinary text is otherwise shown as sent.

## Privacy filter

The capture sits below the privacy filter (`specs/privacy-filter.md`), so for a provider with an
active filter the inspector shows the request as it was sent: with placeholders such as
`[EMAIL_1]`, never the original values. The token-shape patterns above live in
`@orvlet/shared/privacy-filter` (`SECRET_TOKEN_PATTERNS`), shared with the approval reviewer and
the privacy filter's detectors.

## Protocol

`session/lastModelRequest` `{ sessionId }` → `{ sessionId, request: null }` or
`{ sessionId, request: { capturedAt, purpose, providerId, modelId, method, url, headers, body,
bodyTruncated, fallback, requestControls? } }` (schema in `packages/shared/src/last-model-request.ts`). It is a
read-only request routed like `session/debug`: the Host sends it to the agent that owns the
workspace (`workspaceIdentity?.trim() || workspacePath`, remote session id kept) through
`IOrvletAgentService.readLastModelRequest`, only to an existing agent (it never starts one).

## Desktop

- The task menu's **Developer** items (header "…" and the sidebar row's context menu) gain **Show
  last model request…**, enabled when the task has a session.
- It opens the **Last model request** dialog: provider and model, purpose, time, method and URL,
  the headers, and the body as formatted JSON in a scrollable code block, with **Copy JSON** (the
  whole redacted record, plain text through the clipboard API, confirmed by a toast) and **Refresh**.
  A note says "Credentials are removed. The request is kept in the agent's memory only."
  When the record carries `requestControls`, a **Request settings** section above the headers lists
  the reasoning level with its effort fields, "Sent", "Kept from the model's rules", "Skipped" and
  "Not sent" lines.
- Typing `/request` in the composer (no arguments, no attachments) opens the same dialog for the
  open task; it is listed in the composer's slash command menu once the task has a session.
- Without a request: "No model request since the agent started." A failed read shows the error
  with **Retry**. A remote workspace asks its own agent.

## CLI

`/request` prints the same redacted record as indented JSON for the current session, or "No model
request since this session started.". It is listed in `/help` (shared slash command help) and
custom commands cannot take its name. `/request` reads the in-process store; it sends nothing to the
model.

## Verification

- `apps/orvlet-cli/packages/adapters/test/last-model-request.test.ts`: capture through the transport
  wrapper with a fake fetch inside a model invocation context; headers, URL, body key and token
  redaction; the provider redactor; media replacement; the 4 MiB cap as text; slot preference;
  session bound; a request outside a session is passed through untouched.
- `apps/orvlet-cli/packages/cli/test/request-command.test.ts`: `/request` output and the empty case.
- `packages/ui/test/lastModelRequestDialog.test.ts`: summary lines, purpose names and `/request`
  parsing.
- Real app: after one turn with a local model, the dialog shows the request and no secret (a
  provider configured with a dummy key shows `[redacted]`).

## Current-request document receipts (row 1446)

The existing loader, inheritance decisions and canonical runtime history remain the owners of
context. The inspector observes them; it never reads another file, activates a rule or authorizes
a read. Its existing session-keyed memory store owns the resulting bounded receipt.
Application controls observe this store through the same public adapter module that constructs
the application's model transport. Importing a separate source-module instance does not observe
the application's request and cannot establish missing runtime provenance.

For each observed instruction/rule document, the last physical request carries its source path,
configured activation, activation reason, observed source revision when available, SHA-256 of
the exact loaded/rendered slice, and delivery state. A source revision hashes only the bytes
the existing bounded read observed; a slice revision hashes the rendered text actually matched.
Neither is a claim to have read an entire oversized file or the latest on-disk revision.

States distinguish configured/not triggered, selected but not proved on the wire, included in
this request, unavailable/withheld, and historical (seen in an earlier request, absent now).
Only exact text in model-input string fields at the innermost transport boundary establishes
Included. Tool schemas, parameters and labels alone cannot establish delivery. A changed or
privacy-transformed slice remains unproved. The wire request itself is unchanged. No request
means no receipt; failed admission cannot create an Included receipt.

Always instruction sources come from the existing context snapshot/bundle. The unmerged current request entries are observed before provider ordering can merge away
attachment origins; exact request-prefix slices are observed from existing rendered messages.
Glob rules come from their canonical scoped reminders. Nested instructions and successful or failed rule mentions
come from existing reminders, after their normal trust/Read-tool approval. Composer receipt
provenance comes only from bounded typed source paths, Read outcomes and exact section offsets
written by the existing composer owner; Markdown headings inside fetched output are never parsed
as source identity. Scoped/nested attachment owners supply the same typed source provenance;
rule ids and instruction markers inside document bodies are not receipt identities. This content-free canonical attachment metadata follows the existing
owner lifetime: composer metadata follows its existing persistence/hydration path and is validated
when restored; scoped/nested reminders remain runtime-only. Old attachments without it cannot
prove mentioned-source identity; no source is inferred from their text. The provider body and
its existing persistence are unchanged. Transport receipts themselves remain memory-only. Manual, on-request,
shadowed, blocked and off sources are observations of the same inheritance decisions; they are
never loaded to populate a receipt. Paired successful/failed canonical Read results also observe
configured on-request sources. A later refused read does not erase a slice still included from an
earlier successful read. Compaction removes reminders through existing owners. The
next request marks prior absent documents Historical; subsequent reattachment becomes Included
again. Resume without the in-memory capture does not invent historical delivery.

At most 256 receipts and 1 MiB of transient matching text are examined. Omitted counts are
explicit. Matching text is discarded after capture: receipts contain hashes and bounded redacted
metadata only. Receipts use the existing redaction, session bounds, request history and memory-only
lifetime. No new prompt log, persistence, telemetry or network operation is introduced.

The Last model request dialog renders receipts beside its existing redacted request. /context
links to that same inspector for its owning task. Every menu/command preserves workspace identity
and remote session routing. A task, workspace, remote connection or service change hides old data
immediately and invalidates pending completions; close/unmount does the same. An answer for a
different session is refused. Legacy agents without this optional field explicitly report that
document receipts were not captured. Draft/manual rules remain mention-only.

Verification uses actual loopback HTTP request capture with synthetic documents, existing loader
projections, normal rule admission, and mounted diagnostics. Native Electron/model/remote SSH
acceptance must be reported separately when not run. Full-row promotion also requires independent
review of the immutable candidate and exact criteria.

## Request id in the transcript (row 2408)

The chat error banner shows `Provider request ID: <id>` (and adds it to "Copy full error") so a user can
quote it in a support request. The id is the provider's `x-request-id` of **the request that failed**: the
newest `model_request_failed` network entry of the session debug read carries `providerRequestId`
(`failedProviderRequestId`), unless a later attempt completed (a retry that succeeded never lends the earlier
failure's id to an unrelated error). When no failed attempt has an id, the banner falls back to the latest
recorded round that has one, as before. The id is read through the existing session debug read (refresh 5 s,
skipped while hidden); it is not logged, stored or sent. Per-response details beside assistant messages are not
part of this change; the id for every response stays in the request monitor and developer tools.
Verified by `packages/ui/test/failedProviderRequestId.row2408.test.ts` and the real-app fixture
`tests/fixtures/provider-request-id-real-app.row2408.mjs` (a provider 400 answered with `x-request-id`).


## Tool-calling mode (row 2522)

The model's **Tool calling** setting (Native, Text, Off; Text is the default for a model without native tool calling) is named in the request inspector as a line
"Tool calls: native (tools sent in the request)", "Tool calls: text (JSON in the reply, automatic for models without native tool calling)" or "Tool calls: off (no tools sent)".
The mode is the one the request used, taken from the resolved model at request time (`requestControls.toolCalling`).
