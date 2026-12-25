# LM Studio-style stateful chat (`POST /api/v1/chat`)

> **Status: implemented in the Orvlet Engine** (`LMStudioChatAPI.swift`); request and streaming
> behavior compared with the current LM Studio REST documentation on 2026-09-30.
> This replaces an earlier plan for a Host-owned session store with Quick Pick dialogs; a simulation
> of that plan was removed on 2026-09-29 because it returned invented results.

Parity ledger row 673. LM Studio's REST API offers `POST /api/v1/chat`: a request names a
`previous_response_id` and the server continues that conversation without the client resending it.
The Orvlet Engine serves the same route on its authenticated loopback listener, backed by the same
in-memory store as stored Responses (`specs/orvlet-engine-runtime-parity.md`, "Stored responses").

The request and answer fields below were checked against LM Studio's current REST documentation
([chat](https://lmstudio.ai/docs/developer/rest/chat),
[streaming events](https://lmstudio.ai/docs/developer/rest/streaming-events)) and, on 2026-10-06,
against a real LM Studio 0.4 server (see "Verification").
Fields the engine cannot honor are refused with 400, never ignored.

## Ownership

- The engine owns the conversations: in its process memory only, never on disk, never logged, gone
  when the engine stops or restarts (Main restarts it with a new token). A continuation of an id the
  engine no longer holds is refused (400, as LM Studio answers), never a silently fresh conversation.
- The store is shared with `/v1/responses` (the same bounds: 256 conversations, 64 MiB, least recently
  used evicted first). An id from either route continues on either route; both keep the conversation
  as Chat Completions messages.
- The listener's loopback, Host, `Origin` and token checks apply. LAN sharing does not forward this route.

## Request

`POST /api/v1/chat` with a JSON body:

- `model` (required): a model id or alias from `GET /v1/models`; it is loaded if needed, as on the
  other OpenAI-shaped routes.
- `input` (required): a string (one user message), or a non-empty list of text items, each one user
  message. LM Studio documents `{type: "text", content: string}`; the engine also accepts its
  existing `{type: "text", text: string}` and `{type: "message", content: string}` forms. Images are
  refused.
- `system_prompt`: a string, the system message of this request only (not carried to continuations,
  as `instructions` on `/v1/responses`).
- `previous_response_id`: a response id (`resp_` and 24 hexadecimal characters) this request continues.
  Unknown, evicted or deleted: 400 `{error: {message, type: "invalid_request", param:
  "previous_response_id", code: "invalid_value"}}`, the status and error fields a real LM Studio
  0.4 server answers (observed 2026-10-06); the message says the engine keeps conversations in
  memory only. Never a silently fresh conversation. `/v1/responses` keeps its own 404
  `response_not_found` for the same ids.
- `store`: boolean, default `true`. `false` answers without keeping the conversation; the answer then
  has no `response_id`.
- Sampling: `temperature`, `top_p`, `top_k`, `min_p`, `repeat_penalty`, `max_output_tokens`, `seed`.
- `reasoning`: `"off"` (default) or `"on"`, `"low"`, `"medium"`, `"high"` (thinking on for a model
  that declares a reasoning protocol; the levels are not distinguished by the engine).
- `stream`: boolean, default `false`. `true` streams named Server-Sent Events. With no integrations,
  the engine sends `chat.start`, any observed `reasoning.start` / `reasoning.delta` /
  `reasoning.end` events, `message.start` / `message.delta` / `message.end`, then `chat.end` with the
  aggregate result. It does not emit model-load progress because the engine responder does not
  expose it, or prompt-processing progress because this endpoint does not request it. Streaming
  together with `integrations` is
  refused before inference until tool-round streaming can preserve the same approval and result
  semantics as non-streaming integration calls.
- `integrations`: supported for non-streaming calls as server-side MCP per
  `specs/engine-api-mcp-tools.md`; a named API key with the `mcp` scope and its existing approval
  path are required. Combined with `stream: true`, it is refused with 400.
- `context_length` and every other unsupported field: 400. The engine never changes a loaded model's
  context through an inference request.

## Answer

`{model_instance_id, output, stats, response_id?}`. In streaming mode this is the `result` value in
the terminal `chat.end` event; its output and measured statistics match the non-streaming result.

- `model_instance_id`: the model that answered (an alias stays the alias).
- `output`: `[{type: "reasoning", content}]` when thinking was on and produced reasoning, then
  `[{type: "message", content}]`.
- `stats`: `{input_tokens, total_output_tokens, stop_reason}` measured by the engine (`stop_reason`
  is `"stop"` or `"length"`, the chat route's `finish_reason`). No other statistics are claimed.
- `response_id`: present when the conversation was stored. The final streamed response is stored
  before `chat.end`, so a following request can use its id immediately.

Errors use the OpenAI error shape and statuses of the other routes (503 with `Retry-After` for a busy
or memory-limited engine). Before the SSE response starts, errors keep that HTTP error shape. After
it starts, an inference or stream-validation error sends the documented `error` event followed by
`chat.end` with only the text/reasoning actually received; the partial response is not stored and
does not receive a `response_id` or fabricated token counts. If the client disconnects, the engine
cancels and joins the model stream and sends no invented terminal result.

## Documented scope not implemented

- LM Studio documents image input items. This route still refuses images rather than dropping them;
  image continuation storage is not implemented here.
- LM Studio can stream model-load and prompt-processing events. The engine's responder does not
  expose model-load progress, and this route does not opt into prompt-progress events.
- LM Studio can stream MCP integration calls. This route currently refuses `stream: true` together
  with `integrations`; it does not synthesize tool progress from completed calls.

- `stats` holds `input_tokens`, `total_output_tokens` and the engine's `stop_reason`. A real LM Studio
  (0.4, observed 2026-10-06) also reports `reasoning_output_tokens`, `tokens_per_second` and
  `time_to_first_token_seconds` and has no `stop_reason`; the engine does not measure those three
  for this route and does not report invented values.
- With no `reasoning` field the engine does not think (`"off"`). LM Studio uses the model's own
  default instead (`capabilities.reasoning.default`, `"on"` for Qwen3), so the same request can
  answer with reasoning from LM Studio and without it from the engine. Clients that need one or the
  other send `reasoning` explicitly.

These limitations keep this focused route honest about the state the engine can observe. The broader
vision and MCP routes retain their own contracts.

## Verification

- `swift test`: `LMStudioChatAPITests` against a recording fake: continuation history (system prompt
  not carried), stored streamed response ids and following-turn history, named SSE event and final
  payload shapes, stream errors/cancellation, `store: false`, refusals (streamed integrations,
  context_length, images, unknown fields), 404 for unknown ids, interoperation with `/v1/responses`
  ids.
- With `ORVLET_ENGINE_TEST_MODEL_HOME`: a real MLX model remembers a fact across two `/api/v1/chat`
  turns joined by `previous_response_id`.
- `scripts/compare-lmstudio-chat-row673.mjs` sends the same non-streaming, continuation, streaming
  and unknown-id requests to a real LM Studio server and to the engine key gateway (both loopback
  only, plain HTTP/1.1 requests with only the headers it names), all with `reasoning: "off"`, and
  reports field-shape (key path and JSON type; output items kept apart per `type`) and event-name
  differences, never values. Any difference other than the ones listed under "Documented scope not
  implemented" is a mismatch, and the script and the live harness then exit 1. `tests/compare-lmstudio-chat-row673.test.ts`
  checks the script itself against two scripted loopback servers.
- `tests/fixtures/lmstudio-chat-row673-live.mts` runs that comparison live: the real engine binary
  through Main's process owner with an isolated home, a named key from Main's key store (so requests
  go through the key gateway), and an APFS clone of the GGUF file the real LM Studio serves. Run on
  2026-10-06 against LM Studio 0.4 (headless, `qwen3-0.6b` Q8_0): all four cases have the same
  statuses (200, 200, 200, 400), identical answer and `chat.start` shapes, and `text/event-stream`;
  the remaining differences are the `stats` fields and LM Studio's default reasoning and
  `prompt_processing.*` events listed under "Documented scope not implemented". The same run found
  two defects that were then fixed: an unknown id answered 404 instead of LM Studio's 400, and the
  key gateway refused every request from Node.js's built-in `fetch` (see
  `specs/orvlet-engine-api-keys.md`, "The key gateway"); a `fetch` request through the gateway now
  answers 200. Rerun with `reasoning: "off"` the same day (LM Studio holding the user's own loaded
  instance): no mismatches; the streamed `chat.start`, `message.start`, `message.delta`,
  `message.end` and `chat.end` events have the same shapes apart from the `stats` fields.
