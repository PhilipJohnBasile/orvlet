# Orvlet Engine embedding tensor IPC ring (v153 design)

## Scope and owner

This slice adds a private Host-to-engine transport for the dense embedding tensors already produced
by the configured local embedding model. The window's Local Host remains the IPC client. The
`orvlet-engine` process owns the Unix domain socket and mapped ring; `EngineModelHost` remains the
only owner that selects, admits, loads, runs and unloads the embedding model. The authenticated
loopback API remains the public local inference interface for other clients.

The first production caller is `OrvletEngineMediaService.embed()`. It sends text/control metadata
over the Unix socket and receives row-major float32 output from the shared mapping. The tensor
payload does not travel through HTTP or the socket. The existing service API may materialize
number arrays after reading the mapped output so returned values do not alias a slot that can be
reused; that adapter copy is outside the IPC transfer. The ring itself is transport, not a second
model cache, queue or inference owner.

The TypeScript mapping prototype currently uses Koffi's external-buffer view. Koffi documents that
some runtimes, including Electron, forbid those buffers. The unit-test mapper is injectable and does
not establish that the production Electron UtilityProcess can expose the mapped memory as a typed
array. Treat zero-copy output in that runtime as an acceptance gate; do not describe this transport
as production-ready until a real UtilityProcess check proves it or an approved compatible mapping
implementation replaces the prototype.

## Protocol and limits

- The engine creates a per-process directory with owner-only access, a mode-0600 UDS endpoint and
  a mode-0600 fixed-size mapped file. Both sides derive the private path from the current loopback
  port, effective uid and a truncated SHA-256 digest of the per-process token. The token itself is
  never included in a path; the UDS still requires the full bearer token on every request.
- The path-derived mapping is bound to the engine generation. A caller discards it when the endpoint
  port or token changes. It never reuses a socket or mapping after a restart.
- UDS frames are newline-delimited JSON control records capped at 512 KiB. Every request has a
  random request id, protocol version, operation, configured model id, bounded text input and the
  engine token. The socket validates the token and the same embedding input/model contract as the
  HTTP API, then invokes `EngineModelHost`'s existing embedding responder.
- The shared file has a versioned header and four fixed float32 slots. Each slot holds at most 64
  rows × 4096 dimensions (1 MiB). It contains no prompts, paths, credentials or model state. The
  control reply identifies request id, sequence, slot, rows, dimensions and prompt-token usage; the
  socket never carries tensor bytes.
- The consumer validates the file's owner, regular-file type, exact size, mode, magic, version,
  generation, sequence, slot bounds, dimensions, byte length and finite float values before exposing
  a view. One client request owns one slot until it acknowledges release. The server does not reuse
  a slot before that acknowledgement.
- One request failure closes only that connection and frees only its reserved slot. Cancellation,
  malformed frames, stale generations, non-finite values, over-capacity results, wrong model ids,
  unavailable encoders and permission failures fail closed with bounded errors. No automatic HTTP
  retry or fallback masks a transport failure.

## Event order and lifecycle

1. The engine starts on its existing supervised process lifecycle and creates its private directory,
   mapping and UDS listener. It does not start any model as a result.
2. An embedding caller obtains the current endpoint through the existing Host port and derives the
   private IPC path from that endpoint. Remote/web Hosts remain without this local capability.
3. The Host validates directory and file metadata, maps the file once for the endpoint generation,
   then sends a bounded UDS request. Request ids reject crossed replies; the engine's existing
   embedding admission remains authoritative.
4. After inference, the engine reserves a ring slot, writes validated float32 bytes, and replies with
   metadata only. The Host verifies generation/sequence/shape, reads a zero-copy typed view, and
   materializes the stable public service result while the slot is held.
5. The Host acknowledges that sequence. The engine releases the slot only for the matching request
   and sequence. A stale or duplicate acknowledgement changes no slot state.
6. On engine stop/crash, the UDS listener closes and its private directory is removed when possible.
   A restarted process has a fresh generation, endpoint token, socket and mapping. Stale files are
   never adopted; callers discard cached resources and surface the existing engine-unavailable
   behavior.

## Boundary and migration

There is no persisted schema or user-data migration. The loopback HTTP embedding route and its
wire-compatible response remain available. Only Orvlet's own Host embedding caller opts into the
new local transport while the local engine runs. Hosts without a local engine keep existing behavior
and report unavailable. This slice does not add a generic tensor command to the public engine API,
network listeners, plugin configuration, vendor integrations or tool authority.

## Acceptance

Focused tests must exercise a real UDS client/server and a shared file mapping on one process pair:
successful non-empty float32 tensor exchange, zero-copy mapped-view visibility in the shipped
Electron UtilityProcess, slot release and
reuse after matching acknowledgement, out-of-order and duplicate acknowledgements, wrong token,
wrong generation, malformed/oversized frames, bad descriptor paths, symlink/non-regular/wrong-owner
files, wrong size/mode/magic/version, invalid slot/shape/length, non-finite values, cancellation,
engine stop, and no silent HTTP fallback. A focused embedding-flow test must confirm the Host
production caller uses UDS/mapping while the existing HTTP API remains unchanged. Swift and Node
unit tests are separate from native engine build, real model inference, Electron acceptance and
offline runtime acceptance; those gates must be reported only when actually run.
