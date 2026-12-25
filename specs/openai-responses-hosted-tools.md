# Hosted Responses tools and background responses (row 1499)

Status: partial. The provider selection (consent), the request wiring of each hosted tool and the
background create/poll/resume/cancel/expiry transport exist and are tested against a loopback
protocol fixture server. The agent-facing `HostedTool` tool, durable session ledger and the session
and UI projection of hosted outputs (citations, images, code output) are not implemented yet.

## Sources

OpenAI platform documentation (cited from the published guides; not re-fetched in the 2026-10-18
build session, which had no network access beyond approved downloads):

- Background mode guide (<https://platform.openai.com/docs/guides/background>): "Polling background
  responses" (create with `background: true`, poll `GET /v1/responses/{id}` while the status is
  `queued` or `in_progress`), "Cancelling a background response" (`POST /v1/responses/{id}/cancel`,
  idempotent), "Streaming a background response" (resume with `starting_after`), and its limits
  (background mode requires `store: true` and is not Zero Data Retention compatible; response data is
  kept only for a limited time for polling).
- Tools guides: web search (`web_search`, `url_citation` annotations), file search (`file_search`
  with `vector_store_ids`), code interpreter (`code_interpreter` with a container and `file_ids`) and
  image generation (`image_generation`, base64 `result`).
- The request and response shapes are those of the AI SDK OpenAI provider in the checkout
  (`@ai-sdk/openai` 3.0.65: `openai.tools.webSearch`, `fileSearch`, `codeInterpreter`,
  `imageGeneration`).

## Consent (provider setting)

`api.hostedTools` on an `openai-responses` provider (`packages/provider/src/config/provider-data-schema.ts`):
`{ webSearch?, fileSearch?: { vectorStoreIds }, codeInterpreter?: { fileIds? }, imageGeneration?, background? }`.

- Each entry is the user's explicit consent for that tool and names the only scope it may use: the
  listed vector stores and already uploaded file ids. Nothing local is uploaded; local files and
  local execution never move to a provider container.
- `hostedToolsGrantOf` (adapters `responses-hosted-tools.ts`) derives the model's `hostedTools` grant
  (contracts `HostedToolsGrant`): only for `openai-responses`, only from explicit entries;
  `background` alone grants nothing. Other API types never get a grant.
- `openAiHostedTool` builds exactly one SDK hosted tool from a provider-native contract with logical
  name `HostedTool`; the adapter refuses it on any other API type. Unknown kinds are refused.

## Background responses

`createResponsesBackgroundFetch` (adapters `responses-background-fetch.ts`) wraps the transport of
every `openai-responses` provider, below the credential layers. Only a non-streamed `POST …/responses`
whose invocation context carries `metadata.responsesBackground` is changed:

1. The body is sent with `background: true, store: true, stream: false` (a streamed request is
   refused: background results are polled).
2. The returned id is passed to `onCreated` before anything else, so the caller can record it
   durably.
3. `GET …/responses/{id}` is polled (500 ms, growing ×1.5 to 5 s) with the request's own headers
   until `completed`, `failed` or `incomplete`; the final object is returned to the SDK unchanged, so
   its items (web search calls, `url_citation` annotations, image and code outputs) are preserved.
4. `resumeResponseId` polls an existing response without creating a new one.
5. Abort sends `POST …/responses/{id}/cancel` once; a missed deadline (default 30 minutes) cancels
   too. `cancelled` and a 404 (`expired`) are reported as `ResponsesBackgroundError`; nothing is
   re-sent or retried silently.

Duplicate completion: polling a finished id again returns the same final object; deciding that a
result was already delivered belongs to the caller's ledger (not yet implemented).

## Not implemented (gap)

- The `HostedTool` agent tool (per-call approval naming the data that leaves, offered only with a
  grant), its durable ledger of background ids per session with resume after restart and refusal
  of a second delivery.
- Recording hosted outputs as session events (sources, image artifacts, code output) and showing
  them in the desktop.
- The provider settings UI for `api.hostedTools`.
- A live OpenAI run (owner step: an OpenAI API key and project).

## Verification

`apps/orvlet-cli/packages/adapters/test/responses-hosted-tools.row1499.test.ts` (loopback fixture
server): grant derivation, SDK tool mapping, background create/poll with citations kept and the
credential on every poll, pass-through of unmarked requests, cancel on abort, resume by id without a
second create, expiry and deadline reporting, refusal of streamed background requests.

## Implementation addendum (2026-10-18, wave 5): durable background Responses in the local Engine

The revised row-1499 requirement is the local form: background execution inside Orvlet's own
Engine, never a silent move to a provider container. This addendum is the contract the Engine code
and `BackgroundResponsesTests` implement.

### Wire contract

- `POST /v1/responses` with `{"background": true}` returns `200` immediately with the response
  object `{id: resp_…, status: "queued", background: true, output: []}` and runs generation
  detached from the connection; a client hang-up never cancels it.
- `background: true` with `stream: true` is refused with a named reason (background results are
  polled, or streamed by resume below); it is never silently downgraded. `background: true` with
  `store: false` is refused (background mode is stored by definition). Without a state directory
  the Engine refuses background with a named reason rather than keeping the record in memory only.
- `GET /v1/responses/{id}` returns the current durable object: status, partial output while
  running, and the final object (including `error` / `incomplete_details`) once terminal.
- `GET /v1/responses/{id}?stream=true&starting_after=<seq>` replays the persisted events with
  `sequence_number > seq` as SSE in order, then ends; a client that wants later events reconnects
  with a newer `starting_after`. Events are the same shapes the streamed path emits
  (`response.created`, `response.in_progress`, `response.output_item.*`,
  `response.content_part.*`, `response.output_text.*`, `response.completed` / `incomplete` /
  `failed`) with a monotonic `sequence_number` per generation (see restart rules).
- `POST /v1/responses/{id}/cancel` stops generation at the next token/tool boundary, records
  status `cancelled` and retains the partial output produced so far. Cancelling a terminal
  response returns it unchanged (idempotent).
- `DELETE /v1/responses/{id}` cancels any running work and removes the durable record.

### Durable store and status machine

- Owner: `BackgroundResponseStore` under `{stateDirectory}/background-responses/{id}/`
  (`record.json` written atomically by rename, `events.jsonl` appended and fsynced per event,
  `partial.json` with the latest in-progress response snapshot). Files are owner-only (`0600`).
- Statuses: `queued → in_progress → completed | incomplete | failed | cancelled | expired`.
  Terminal statuses are write-once.
- Each record carries a monotonically increasing `generation`. A generation is the single writer
  for its run: journal events, partial snapshots and the terminal write all carry it, and the
  store rejects any write from a stale generation or after a terminal status. That is what makes
  a duplicate completion delivery (a worker finishing after cancel, expiry or a restart already
  terminalized or superseded the record) a rejected no-op instead of a second effect.
- Expiry: a record expires 24 hours after creation (the store takes the TTL so tests can shorten
  it). Reading or cancelling an expired non-terminal record first stops its work and records
  `expired`, retaining the partial output; the record itself is removed only by `DELETE`.

### Restart rules

- On Engine start, non-terminal records are reconciled before they are served as current:
  expired ones become `expired`; the rest are re-queued under a new generation and regenerated
  from the stored original request, so the same id completes through polling. The event log is
  per-generation: a resumed generation starts a fresh log with `sequence_number` from 0.
- Tool agreement: local tools run only through the existing approval path (MCP tools through
  `EngineAPIToolBroker`, bound to the creating named key with the `mcp` scope; function tools are
  proposals returned to the client and are never executed by the Engine). A background response
  that was mid-MCP-tool-rounds at shutdown is **never replayed**: reconciliation marks it
  `failed` with error code `interrupted`, retaining its partial output, so no local tool effect
  can be duplicated by a restart. A completed record is terminal, so a restart never re-runs it.
- A resumed request whose stored continuation (`previous_response_id`) no longer resolves fails
  truthfully (`failed`) instead of silently starting a different conversation.

### Hosted-only tools

Tool types `web_search`, `web_search_preview`, `file_search`, `code_interpreter`,
`image_generation`, `computer`, `computer_use_preview` and `shell` are provider-hosted. Any
Responses request naming one — background or foreground — is refused with the named reason:
"The tool type '<type>' is a provider-hosted tool; the local Engine runs only function and MCP
tools you approve." Nothing is silently downgraded to a local tool.

### Verification (Engine)

`Tests/OrvletEngineTests/BackgroundResponsesTests.swift` against a scripted responder and a fake
Main tool broker: create → poll → completed with ordered replayed events; restart mid-generation
completes under the same id; a duplicate terminal write is rejected and an MCP tool executes
exactly once across completion + restart; cancel and short-TTL expiry stop work and retain the
partial output; stale completions after cancel/expiry are rejected; hosted-only tool types are
refused by name for background and foreground bodies.

## Approved local tools with sources and artifacts (2026-10-24)

The local tools a background (or foreground) response may run are the MCP servers the user configured
for the API key's bound project, through the approval path of `specs/engine-api-mcp-tools.md` (Main →
the window's Local Host → rules or the user's Allow). Search, file, code and image tools are such
servers; the Engine runs none of them itself and never substitutes a hosted tool.

### What a tool result carries

The window converts the MCP `CallToolResult` (`apiToolResultParts` in
`packages/ui/src/api-tools/apiToolApprovals.ts`) into:

- `output`: the text the model gets (text parts, else the structured content as JSON; `Error: …` when
  `isError`), as before;
- `sources` (at most 32): one per `resource_link` part `{type: "resource_link", uri, title?}` and one
  per embedded text `resource` part `{type: "resource", uri, title?, mimeType?}` (`title` is the part's
  `title`, else `name`); URIs are at most 4,096 characters;
- `artifacts` (at most 16): one per `image` or `audio` part and per embedded `resource` with a `blob`:
  `{type: "image" | "audio" | "file", mimeType, sha256, bytes, data?, uri?, name?}` where `data` is the
  base64 payload, `sha256` and `bytes` describe the decoded payload.

Main keeps the `apiToolsResult` line under its 56 KiB limit by dropping artifact `data` first (the
artifact keeps `sha256`, `bytes`, `mimeType` and gets `dataOmitted: true`), then cutting the output
text, then dropping sources from the end. Nothing is fetched, uploaded or written to disk.

### Engine items and events

- Each `mcp_call` output item carries the call's `sources` and `artifacts` arrays (Orvlet fields next
  to OpenAI's `output`/`error`; present only when non-empty). LM Studio `tool_call` output gets the
  same two fields.
- A background response with MCP tools journals its events as the tool rounds run:
  `response.created`, `response.in_progress`, then `response.output_item.added` / `.done` for each
  `mcp_list_tools` item and for each `mcp_call` item as soon as its result is known, then the final
  message's events and `response.completed` / `response.incomplete` with one monotonic
  `sequence_number`. The partial snapshot (`partial.json`) keeps every finished output item in order,
  so a cancel, an expiry or a restart interruption (`failed`, code `interrupted`) retains the tool
  calls with their sources and artifacts. Polling, event replay (`?stream=true&starting_after=`) and
  the final object all show the same items.
- Foreground streamed MCP responses keep their existing synthesized stream (items sent once the final
  answer is known).

### Polling through the key gateway

A program using a named API key creates background responses through the key gateway, so it must also
poll them there. The gateway admits, with the `inference` scope, `GET` and `DELETE`
`/v1/responses/{id}`, `GET /v1/responses/{id}/input_items` and `POST /v1/responses/{id}/cancel` for a
well-formed id, and forwards the query string of those `GET`s (`?stream=true&starting_after=<seq>`)
unchanged; every other route is still forwarded by path alone. A background record keeps the id of the
key that created it (`owner_key_id`, persisted). Through the gateway a key reaches only its own
background records: another key's record, a record created with Orvlet's own token, and foreground
(in-memory) stored responses are answered 404 "No stored response", exactly as an unknown id, so a
key cannot learn that someone else's response exists. Orvlet's own token keeps reaching every record.

### Retention

Background records expire 24 hours after creation by default. Settings → Local models → Orvlet Engine
→ **Background response retention** saves a whole number of seconds from 60 to 604,800 through the
app settings service. Main supplies `orvletEngineBackgroundResponseTTLSeconds` in the Engine hello
options. The setting takes effect when the Engine next starts and sets the deadline for new records.
Existing records keep their recorded deadlines. Invalid or unsaved input leaves the saved preference
alone. Expiry stays deterministic: a
non-terminal record read, cancelled or reconciled after its deadline becomes `expired` with its
partial output.

### Verification (2026-10-24)

- Engine: `ApiKeyGatewayTests.aKeyReachesOnlyItsOwnBackgroundResponsesThroughTheGateway`; `BackgroundResponsesTests` adds an MCP background run whose fake broker answers with
  sources and an image artifact; the items appear in the journaled events while the run waits on its
  next tool round, in the final object and in the replay, and a cancel during the second round keeps
  the first call's sources and artifacts.
- Window/Main: `packages/ui/test/apiToolResultParts.row1499.test.ts` and
  `tests/engine-api-mcp-tools.test.ts` (fitting artifacts under the line limit).
- Real app: `tests/fixtures/background-responses-local-tools-real-app.row1499.mjs` runs the desktop
  app with a real model, a project MCP server offering search, code and image tools
  (`tests/fixtures/local-tools-mcp-server.row1499.mjs`), a named API key with the mcp scope and the
  approval dialog, and records create, poll, replay, restart, cancel and expiry.

## Reasoning items and the encrypted carrier (row 2207)

`POST /v1/responses` accepts `reasoning.effort` `none`, `minimal`, `low`, `medium` or `high` (and
`reasoning.summary` `auto`, `concise` or `detailed`). A non-`none` effort sets the request's thinking
switch and reasoning effort, so a thinking model must be loaded; `none` leaves thinking off. On MLX
templates that do not render an effort level, `none`/`minimal`/`low`/`medium`/`high` also cap the
reasoning at 0/256/512/1024/2048 tokens so the answer fits the window and the turn stays cacheable. The reply
reports the requested effort and summary in `reasoning`.

A reasoned turn carries a `reasoning` output item before the message: `{type: "reasoning", id:
"rs_…", status, summary: [{type: "summary_text", text}]}`. With
`include: ["reasoning.encrypted_content"]` the item also carries `encrypted_content`, an AES-256-GCM
sealed copy of the reasoning text under the engine process key. Streaming emits
`response.output_item.added` (reasoning, output_index 0), `response.reasoning_summary_part.added`,
`response.reasoning_summary_text.delta`, then text/part/item done before the message item at
output_index 1. `include` accepts only `reasoning.encrypted_content` and `reasoning.summary`.

A follow-up may put a reasoning item back in `input` (before its assistant message). This process's
`encrypted_content` is opened and becomes the assistant turn's reasoning, which renders exactly like
`reasoning_content` on the chat route; its summary text is the fallback when no carrier is present.
`usage.input_tokens_details.cached_tokens` reports the prompt-cache tokens the engine reused, so a
follow-up that resends the reasoned turn shows its reuse. Reasoning items are refused elsewhere than
before an assistant message only when malformed; a foreign carrier is accepted as opaque and
contributes no text. The carrier is never logged.

Acceptance: with a thinking model, `reasoning.effort: medium` returns a reasoning item with a summary;
`include: reasoning.encrypted_content` adds a carrier that opens to the same reasoning; a streamed
turn emits the reasoning events before the message; a follow-up with the reasoning item parses the
reasoning back and reports cached tokens; `effort: none` leaves thinking off and `minimal` turns it on.
Limits: `output_tokens_details.reasoning_tokens` stays 0 (the engine does not separate reasoning
tokens), carriers are per process, and only `previous_response_id` conversations store their items.
