# Outbound Responses WebSocket sessions

Ledger row 1498. A Responses provider can be set to **Responses transport: WebSocket**
(`api.requestOptions.responsesTransport: "websocket"`, provider card, Request options). Its
`POST …/responses` requests are then sent as `response.create` messages on a persistent WebSocket
to the same endpoint instead of one HTTP request each. The Orvlet Engine's inbound WebSocket mode
(specs/orvlet-engine-runtime-parity.md, "WebSocket mode") is a separate server-side feature.

## Sources

OpenAI WebSocket mode guide (<https://developers.openai.com/api/docs/guides/websocket-mode>):
the `/v1/responses` WebSocket; `response.create` with the Responses create body without the
transport fields `stream` and `background`; continuation with `previous_response_id` and only the
new input items; the connection-local cache (lost when the connection closes; with `store: false`
an uncached id returns `previous_response_not_found`); responses on one lane run in order; named
lanes (`stream_id`) and their events; the 60-minute connection limit
(`websocket_connection_limit_reached`); `error` events with `status`, `error.code` and, for a
lane, `stream_id`; the recovery list ("Reconnect and recovery"). The guide documents no
cancellation message.

## Behavior

- **Owner.** One WebSocket transport per provider endpoint inside the model adapter's provider
  transport (`responses-websocket-fetch.ts`), below the credential layers, so the upgrade request
  carries the request's own credential headers. The SDK above it is unchanged: the transport hands
  back the server events as server-sent events (streamed requests) or the completed response as
  JSON (non-streamed requests).
- **Lanes.** One connection per task lane: the model call's session id, its operation (agent step,
  title, compaction, …) and a digest of the credential. Requests on a lane run one after another; a
  request that arrives while its lane is busy gets its own short-lived connection, closed after
  its response. Orvlet uses only the default lane (no `stream_id`); events of named lanes are
  ignored. At most 8 idle lanes per endpoint stay open; the least recently used is closed.
- **Continuation.** The transport remembers, per connection, the last completed response: its id,
  the full input it was produced from, its output items and a digest of every other request field.
  A new request continues with `previous_response_id` and only the new items when its input is
  exactly that input followed by the response's own output items as the SDK replays them
  (reasoning items the SDK leaves out and empty messages are allowed to be missing) and no other
  field changed. Anything else (a model switch, compaction, an edited history, a new connection) is
  sent as a new response with the full input. No response id is invented.
- **Sequencing.** Events are delivered in arrival order; an event whose `sequence_number` is not
  greater than the last one of the response is a duplicate and is dropped.
- **Cancellation.** There is no documented cancel message, so cancelling a request closes its
  connection (code 1000). The connection's cache is lost; the next request on that lane opens a
  new connection and sends the full input.
- **Failures.** A close or hang-up while a response runs ends that response with an error ("The
  Responses WebSocket closed … before the response finished."), never replayed. An `error` event
  before the response began becomes an HTTP-style error with its `status` and `error`, so the
  existing failure classification applies.
- **Recoveries (explicit, once, logged).** Only before any event of the response reached the
  caller: `previous_response_not_found` (or the Orvlet Engine's `response_not_found`, which it answers
  for a response it did not keep, for example with `store: false`) on a continued request resends
  the full input as a new response; `websocket_connection_limit_reached` opens a new connection and resends the full input.
  A second refusal fails the request. Each recovery is logged (`model.responses_ws.recover`), as is
  each send (`model.responses_ws.create` with `previous_response_id` or `full:<reason>`). A
  connection older than 55 minutes is closed before its next request (`model.responses_ws.reconnect`).
- **No silent transport change.** If the endpoint does not accept the upgrade, the request fails.
  A configured proxy or custom certificate authority for the endpoint refuses the transport with a
  visible message (the WebSocket client does not use them); Orvlet does not fall back to HTTP.
- Credentials never appear in logs; lane keys hold a digest only.

## Acceptance

- `apps/orvlet-cli/packages/adapters/test/responses-websocket-row1498.test.ts` with the protocol
  fixture `apps/orvlet-cli/packages/adapters/test/fixtures/responses-websocket-fixture-server.ts`
  (a minimal RFC 6455 server with the documented message and error shapes): continuation across a
  tool round trip on one connection, duplicate events, cancellation, a dropped connection, both
  recoveries, other errors, separate lanes, the proxy refusal and a non-streamed request.
- `tests/openai-responses-stateless-websocket-built-cli-rows1537-1498.test.ts`: the built agent
  over the WebSocket, including continuation inside a tool round trip, restart (new connection,
  full input), model switch and compaction.
- `tests/responses-websocket-real-engine.row1498.test.ts` (opt-in): the same client against a real
  WebSocket peer, the Orvlet Engine's inbound WebSocket mode serving a small MLX model:
  continuation the engine accepts, cancellation mid-answer, a stateless follow-up.
- Not covered locally: a live provider. Owner step: with an OpenAI API key, set Responses transport
  WebSocket on an OpenAI provider and run a task with a tool call; the request log shows
  `previous_response_id` continuation and the provider accepts it.
