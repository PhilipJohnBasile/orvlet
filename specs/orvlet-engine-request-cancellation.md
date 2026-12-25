# Native request-ID cancellation

## Contract and reference

Ledger row 512 compares server-side cancellation with MTPLX. Its released
[v2.12.0 server implementation](https://github.com/youssofal/MTPLX/blob/v2.12.0/mtplx/server/openai.py)
defines `POST /v1/mtplx/cancel/{request_id}` and a response containing `ok`,
`request_id`, `cancelled`, and `active_requests`. Unknown or completed IDs return
HTTP 200 with both booleans false. A successful response acknowledges a
cooperative cancellation request; it does not assert that GPU work has finished.

Orvlet implements that route on its existing authenticated loopback Engine
listener. It cancels one currently registered chat or text-reranking HTTP request. It does not stop
the Engine, unload a model, change provider selection, cancel every request in a
cache partition, or replace the existing reasoning-end control. Existing Host,
Origin and token validation apply before registration or cancellation. The LAN
gateway's existing endpoint allowlist remains authoritative.

## Request IDs and lifecycle

For OpenAI chat requests, a nonempty `x-mtplx-request-id` header takes precedence
over `metadata.mtplx_request_id`. A string hint is trimmed, then must match
`[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}`. It is prefixed with `chatcmpl-` unless already
prefixed. The resulting ID is returned unchanged in the normal JSON or SSE
response. With no hint, Orvlet generates its existing random ID. Anthropic
messages retain generated `msg_` IDs and are cancellable once their ID is known.
Hints on Anthropic messages are not part of this compatibility contract. A request
that LAN sharing forwarded (it carries `X-Orvlet-Model-Load: never`) never uses a
hint: the relay forwards no `x-mtplx-request-id` header, and the engine ignores its
`metadata.mtplx_request_id`, so another device can neither collide with nor take the
id of a request on this Mac; it gets a generated id.

Text reranking on `/v1/rerank`, `/rerank`, `/reranking` and `/v1/reranking`
uses the same registry and terminal-response arbitration. Owner requests may supply
the same header hint; reranking does not accept a metadata hint or add metadata to
its task body. Without a header it generates an opaque ID. Its existing result
shape is preserved. LAN-forwarded requests ignore header hints, as chat does.
Registration follows JSON-envelope validation and precedes any model/admission
await. Cancelling a queued or admitted rerank stops its existing connection task;
the responder and shared Host turn remain responsible for releasing their resources.
Other utility and multimodal routes retain their existing disconnect cancellation.

Unlike upstream's random fallback for malformed hints, Orvlet returns HTTP 400
for a present malformed hint, including a non-string metadata value. An active
duplicate ID returns HTTP 409; it never overwrites another request. URL IDs use
the canonical ASCII form, with a maximum of 105 bytes after prefixing. Encoded
path separators, query strings, empty IDs and additional path segments are not
accepted. A path ID without the `chatcmpl-` or `msg_` prefix that names no
running request is looked up again with `chatcmpl-` prepended, so the hint a
client sent names its request; the reply's `request_id` is the ID that was
found. Clients must use a fresh ID for each new request: the API addresses
the current request, not a historical generation of a reused ID.

`LocalModelServer` remains the sole transport task owner. Its registry stores an
opaque handle and a cancellation callback bound to the existing client UUID,
never a file descriptor. After request validation, registration occurs before
the first model-listing or admission await. The callback cancels that exact
existing task; the normal Host gate, native stream and backend cancellation
paths release their own resources. No second queue, executor or model owner is
introduced. The registry is local to one listener instance, carries no prompt
content, and is not persisted.

The handle serializes cancellation and terminal-response admission. Once normal
completion or failure claims the terminal state, a later cancel reports false.
Once cancellation wins, a normal success cannot be emitted. Repeated cancel
requests remain acknowledged while the cancelled request is still unwinding.
Cleanup removes a mapping only when its handle is still the registered object,
so late cleanup cannot remove a replacement. The callback executes outside the
registry lock. The request remains counted until its work and stream cleanup
finish; `active_requests` is a snapshot of those registered chat and text-reranking requests.

Before SSE starts, explicit cancellation returns HTTP 499 with error type and
code `request_cancelled`. After SSE starts, it emits a terminal error frame with
the same code and ends the stream without a fabricated successful completion or
`[DONE]`. Peer disconnect and server shutdown keep their existing behavior;
normal stop sequences, tool calls and reasoning-end completion are not labelled
as explicit cancellation. Monitor records contain only the static route template
and error code, never caller-supplied IDs or request text.

## Bounded admission and cleanup

The existing 16 normal connection permits remain unchanged. At saturation, at
most two additional connections may use a control reserve. Reserved connections
pass normal authentication and may only issue POST cancellation; other routes
are refused before their body is read or inference is admitted. Header reads
retain the existing five-second socket timeout. Every exit releases precisely
the permit owned by that client, including malformed requests, disconnect,
shutdown and cancellation. The reserve is a liveness allowance under normal
load, not a guarantee against clients deliberately occupying all bounded slots.

No schema or user-data migration is required. Existing clients without hints,
reasoning controls, abort-on-disconnect and model/cache ownership are preserved.

## Acceptance gates

1. Focused identity tests cover prefix/trim rules, header precedence, metadata
   types, boundaries, unsafe path forms, duplicate rejection, repeated cancel,
   completion arbitration, identity-guarded cleanup and listener isolation.
2. Real loopback transport tests cancel before model listing completes, during
   queued/admitted work and after SSE begins; explicit replies and monitor
   outcomes remain honest. Normal completion and tool completion stay normal.
3. A saturated normal pool still admits cancellation through the bounded reserve;
   wrong token, Origin, method and non-control reserve traffic cannot cancel or
   run inference. Shutdown and disconnect release all owned work.
4. Against an explicitly hashed native executable, actual MLX and GGUF streaming
   and non-streaming requests accept cancellation, stop without a success
   receipt, release their owner and permit a subsequent normal request. Cancelling
   one request leaves a differently identified request intact. All process and
   request waits are bounded; fixtures and their source hashes remain unchanged.
5. Real loopback reranking tests verify header identity, malformed/duplicate refusal,
   499 cancellation, no successful result after cancellation, cleanup, normal repeat,
   and isolation from a differently identified concurrent request. The Relevance
   panel additionally qualifies the exact checkpoint through its Host service.

Source tests, a source-built runtime, generated resource acceptance and a signed
desktop release remain separate evidence.

Implemented in `EngineRequestCancellation.swift` and `LocalModelServer.swift`
(2026-09-29). Evidence: `RequestCancellationTests.swift` (gates 1–3 against a
slow fake on real loopback transport: identity rules, 409 duplicates, repeated
cancel, arbitration, identity-guarded cleanup, 499 before SSE, the terminal
error frame after SSE without `[DONE]`, the saturated pool admitting only
cancellation through the reserve) and `RuntimeParityModelTests.swift`
`requestsAreCancelledByIdOnMLXAndGGUF` (gate 4 with a debug `swift test` build,
not a hashed release executable: Qwen3-0.6B-4bit MLX and Llama-3.2-1B GGUF,
streamed and not, followed by a normal request). The generated resource and a
signed desktop release are not claimed.
