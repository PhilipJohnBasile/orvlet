# Engine connection pool and API-shaped errors (row 2538)

## Behaviour
- The local server admits connections through a fixed worker pool: `connectionLimit` normal workers plus the two
  control-reserve workers (`LocalModelServer(connectionLimit:connectionQueueLimit:)`, default 16 + 2).
  Each worker is a dedicated OS thread and serves one request at a time. A kept-alive connection waiting for
  its next request holds neither a permit nor a worker: a lightweight watcher re-queues it when readable
  (specs/orvlet-engine.md).
- Accepted connections beyond the busy workers wait in a bounded FIFO queue (`connectionQueueLimit`, default 64)
  instead of being refused at once. A worker takes the next parked connection and waits for a normal permit, or
  for one of the two control-reserve permits when the normal pool is full. A control-reserve connection may only
  request cancellation. Follow-up requests on already-admitted kept-alive connections rejoin the work queue
  without consuming a new-connection queue slot; the existing 32-connection idle cap bounds them.
- Only a connection past the worker pool and the bounded queue is refused, and it is never reset: it receives
  `503 Service Unavailable` with `Retry-After: 1`, `Connection: close`, and its request bytes are drained before
  close. When the workers free, parked connections are served in arrival order (the queue drains).
- Error bodies follow the requested API (`APIErrorFamily`, Sources/OrvletEngine/APIErrorShape.swift):
  - OpenAI (`/v1/chat/completions`, `/v1/responses`, other `/v1/*`): `{"error":{"message","type",...}}`
  - Anthropic (`/v1/messages`): `{"type":"error","error":{"type","message"}}`; 503 maps to `overloaded_error`,
    401 `authentication_error`, 429 `rate_limit_error`, 5xx otherwise `api_error`.
  - Ollama (`/api/*`): `{"error":"message"}`.
- Pre-admission refusals peek (MSG_PEEK, 1 s) the request line to choose the family; unreadable requests get the OpenAI shape.
- `LocalAPIRequestTrace.json` reshapes any error body for the request's route, so every existing refusal (400/401/403/413/503) follows.

## Executed
- `ConnectionPoolRow2538Tests` on the real loopback server with raw TCP sockets: queue-bound refusal in all four API
  shapes, queue drain after workers free, and a 20-connection burst against four busy workers with eight queue
  slots (all 20 either 200 or 503, none reset; parked connections drain). See
  docs/parity-workstreams/receipts/w162-20261102/row2538/README.md.

## Not run
Real-model concurrency under this limit; packaged Electron.
