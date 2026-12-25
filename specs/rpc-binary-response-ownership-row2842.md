# RPC binary response ownership (original row2842)

## Scope and decision

The RPC module owns decoding. ChannelClient receives a complete message whose
producer must not mutate, detach, pool or reuse its storage after delivery. It may
borrow binary response payload ranges from that message. This is an explicit
internal ownership contract, not a change to wire framing or transport sends.
Custom IMessagePassingProtocol implementations used with ChannelClient must honor
the same contract. No additional cache, owner, transport or persistence is added.

BufferReader defaults to isolated copies. Its optional `borrowBinaryPayloads`
constructor option permits only `readBuffer` to return a view. IReader's optional
readBuffer hook handles DataType.Buffer and DataType.VSBuffer; readers implementing
only read remain compatible. Ordinary read and VSBuffer.slice still copy. The
ChannelClient header is decoded through read alone; only its response body opts in.
Strings, integers, arrays and JSON (including nested base64 binary) retain their
valid-input semantics. ChannelServer request decoding remains isolated.

Borrow only payloads at least 65,536 bytes, with an ordinary ArrayBuffer backing
allocation at most `2 * payloadBytes + 4096` bytes. Count the entire allocation,
not just the input view: a narrow frame within a large slab must copy. Each binary
sibling qualifies independently. Smaller payloads and disproportionate metadata
frames copy. SharedArrayBuffer storage is never borrowed. Consumers retain the
returned typed array/VSBuffer, which keeps storage alive after parsing and request
settlement. The exposed range is exact; consumers must not access or modify other
ranges by constructing wider views of its backing buffer. This is not read-only
memory enforced by JavaScript.

## Lifetime and settlement audit

MessagePortProtocol dispatches a received Uint8Array directly to the binary listener
without enumerating byte indices. The cost of distinguishing a frame from a control
message is independent of the number of bytes. A flow notification must still have
exactly the control marker and one supported state. Ignore unrelated messages.
Structured cloning supplies receiver storage and neither receive nor disconnect recycles it.
SocketProtocol and PersistentProtocol consume complete frames from ChunkStream;
the latter returns an exact chunk, a copying slice, or a fresh concatenation.
Neither protocol modifies delivered bodies on subsequent reads, ACK, reconnect
or disposal. QueueProtocol forwards the writer's completed concatenation.
ChannelServer's writer concatenates response data into a fresh message before
send, separating service-owned input from receiver payloads.

ChannelClient decodes synchronously, then dispatches by request ID. Promise
settlement removes handlers and resolves with data; cancellation removes handlers
and rejects, so late responses are ignored. Events fire synchronously and each
frame has distinct storage; listener removal and client/server disposal remove
handlers/subscriptions without invalidating previously returned bytes. No
detachment, transfer-list change, mutation or incoming frame recycling is added.

## Failure and acceptance boundary

BufferReader rejects noninteger, negative and out-of-range reads before advancing.
VQL decoding rejects truncated and overflowing claims instead of wrapping lengths
into unsafe views. Valid signed 32-bit integer encoding remains compatible.

Targeted tests cover default isolation, opt-in pointer identity, exact offsets and
sibling bytes after parser scope, metadata/backing-allocation retention fallbacks,
malformed claims, ChannelClient/ChannelServer promises, cancellation, events and
disposal, plus complete-frame socket delivery. Run the required source checks
serially through the coordination lane and retain exact outputs and hashes.
Pointer identity proves removal of this decode copy only. No RSS, peak-memory or
real Electron performance improvement is claimed without a matched real Electron
RPC mechanism before/after measurement. Original row2842 acceptance and broader
artifact/runtime gates remain parent-owned; this candidate does not promote them.

## Nested binary JSON encoding, single-pass bidirectional decode, and event errors (row 3313)

- **Nested Node `Buffer` and sliced view serialization (`packages/rpc/src/serialization.ts`):**
  When `serialize` falls back to JSON encoding for objects, its replacer inspects the original
  property on the holder (`this[key] instanceof Uint8Array`) before `Buffer.prototype.toJSON()`
  converts nested Node `Buffer` values into `{ type: "Buffer", data: [...] }`. Base64 encoding
  reads only `[bytes.byteOffset, bytes.byteOffset + bytes.byteLength)` (never the full backing
  `ArrayBuffer`), so sliced `Uint8Array` and `Buffer.subarray` views with non-zero `byteOffset`
  serialize only their slice. Both nested `Buffer` and `Uint8Array` values encode using the
  `__orvlet_rpc_nested_uint8array_v1` base64 marker and round-trip back to `Uint8Array`,
  preventing ~3.6x JSON expansion and preserving binary fields for receivers.
- **Single-pass bidirectional deserialization (`packages/rpc/src/channelClient.ts`,
  `packages/rpc/src/channelServer.ts`):** Bidirectional transports share one
  `IMessagePassingProtocol` between a `ChannelClient` and a `ChannelServer`. Each side decodes
  only the message header first and deserializes the body inside its message-type `switch` only
  for frames it owns (`ResponseType.*` payload frames on `ChannelClient`; `RequestType.Promise`
  and `RequestType.EventListen` on `ChannelServer`). `ChannelClient` keeps its
  `borrowBinaryPayloads: true` response-body optimization and isolated `read`-only header decode
  from row 2842 intact.
- **Event subscription error isolation (`packages/rpc/src/channels.shared.ts`,
  `packages/rpc/src/channelServer.ts`, `packages/rpc/src/channelClient.ts`):**
  `ResponseType.EventError = 205` carries `IRpcSerializedError` (`name`, `message`, optional
  `stack`, and structured passthrough fields `code`, `kind`, `status`, `retryAfterMs`, `data`,
  `detail`, `details`, `taskId`, `traceId`). `ChannelServer.onEventListen` validates that
  `channel.listen(...)` returns a subscribable function, handles re-entrant early disposal during
  synchronous subscription, catches synchronous throws, disposes any partially-acquired
  subscription disposable, leaves no dangling entry in `activeRequests`, and replies with
  `ResponseType.EventError` (falling back to `{ name, message, stack }` if a structured field is
  non-serializable) instead of crashing the Host event loop. `ChannelClient` removes the handler
  and active request, disposes the event `Emitter` without delivering the error payload to
  listeners, reconstructs the structured `Error` with passthrough fields, and logs the failed
  subscription.
- **Verification:** `packages/rpc/test/binary-response-ownership.row2842.test.ts` and
  `packages/rpc/test/rpcSerializationAndEventError.row3313.test.ts`.

## Queued channel request lifecycle and WebSocket transport disconnect (ASTRA-02, ASTRA-09)

- **Atomic queued request lifecycle in `ChannelServer` (`packages/rpc/src/channelServer.ts`):**
  - Ownership: `ChannelServer` is the single owner of both queued (`pendingRequestsById` /
    `pendingRequestsByChannel`) and active (`activeRequests`) request lifecycles as well as
    deferred flush timers (`flushTimers`).
  - Each request (`RequestType.Promise` or `RequestType.EventListen`) that arrives for an
    unregistered channel is tracked by an ID-indexed lifecycle entry storing `{ request, timer,
    state }` where `state` starts as `"pending"` and transitions at most once to `"dispatched"`,
    `"timed_out"`, `"cancelled"`, or `"disposed"`.
  - **Timeout:** When the `timeoutDelay` timer fires, the entry is atomically transitioned from
    `"pending"` to `"timed_out"`, removed from both the ID index and the per-channel queue, and
    its timer handle is cleared before sending `ResponseType.PromiseError` (for calls) or
    `ResponseType.EventError` (for event subscriptions). A subsequent `registerChannel` never
    flushes or invokes a timed-out request.
  - **Cancellation / disposal:** `RequestType.PromiseCancel` and `RequestType.EventDispose` check
    the pending ID index before active requests. If pending, the entry transitions to
    `"cancelled"`, is removed from both structures, and its timeout timer is cleared so late
    channel registration never invokes the handler or fires the timeout. If active, its
    disposable is invoked and removed from `activeRequests`.
  - **Flush / dispatch:** `flushPendingRequests` snapshots the channel's pending entries and
    atomically transitions each still-`"pending"` entry to `"dispatched"` (clearing its timer and
    removing it from the pending maps) before dispatching `onPromise` or `onEventListen`.
  - **Server disposal:** `ChannelServer.dispose()` is idempotent. It stops protocol ingestion,
    clears every pending request timer and flush timer, transitions all queued entries to
    `"disposed"`, clears both pending maps, and disposes every active request/event subscription
    disposable (isolating individual disposable throws so all remaining subscriptions clean up).
    No queued call, late flush, or post-disposal response frame executes after `dispose()`.
- **Idempotent transport disconnect termination (`packages/rpc/src/protocol.ts`,
  `packages/rpc/src/channelClient.ts`, `packages/client/src/websocket.ts`,
  `packages/web/src/main.tsx`):**
  - `IMessagePassingProtocol` exposes an optional `onClose?: Event<void>`. `SocketProtocol`
    subscribes to both `socket.onClose` and `socket.onEnd`, fires `onClose` at most once, drops
    writes once closed or disposed, and cleans up its emitters on `dispose()`.
  - `ChannelClient` subscribes to `protocol.onClose` (when provided) and disposes itself
    idempotently with a `ConnectionClosed` error. `dispose(reason?)` remembers the terminal error,
    rejects every promise waiting on `whenInitialized()` as well as every in-flight promise
    promptly, disposes active request/event emitters, clears remaining handlers, and rejects all
    subsequent `call()` attempts immediately.
  - `packages/client/src/websocket.ts` (`createWebSocketServiceConnection` / `connectViaWebSocket`)
    owns a single idempotent termination path that disposes `ChannelClient`, `SocketProtocol`, and
    the browser `WebSocket` wrapper (removing DOM listeners and disposing emitters) on WebSocket
    `close`, `error`, or `protocol.onClose` before invoking the caller's `onClose` callback at
    most once.
  - `packages/web/src/main.tsx` wires the WebSocket `onClose` callback so an established web
    session transitions to `WebBootstrapErrorScreen` with a retry action instead of leaving the
    UI bound to a dead RPC transport.
- **Verification:** `packages/rpc/test/channelLifecycleAndTransportClose.test.ts` and
  `packages/client/test/websocketDisconnect.test.ts`.
