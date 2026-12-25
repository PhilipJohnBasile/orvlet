# Host and Engine tensor ring (row 1191)

## Goal

The desktop Local Host embeds text with Orvlet Engine for knowledge collections and the code map
(`specs/knowledge-collections.md`, `specs/code-map.md`). Over `/v1/embeddings` every vector is
formatted as JSON text, sent through a TCP connection and parsed back into numbers. The tensor ring
moves embedding output from the Engine to the Host through shared memory instead: the Engine writes
each Float32 vector once into a private, file-backed ring, and the Host reads it from there. A small
Unix-socket control channel carries the request and the slot's metadata, never the tensor itself.

## Transport

- **Where.** At startup the Engine creates the directory `/tmp/ovt-<uid>-<port>-<generation>` with
  mode 0700, where `generation` is the first 16 bytes of SHA-256 of its per-process token, in hex. It
  holds `owner` (the Engine's pid), `tensor.sock` (a listening Unix socket, 0600) and `tensor.ring`
  (0600). The Host derives the same path from the endpoint and token it already resolves for each
  model request (`specs/orvlet-engine.md`, "Provider binding"); the token itself is never part of a
  path. Neither side follows symbolic links, and both refuse a directory, socket or ring file that is
  not owned by the user or has another mode. The Engine advertises the `tensor-ipc` capability in
  `ready` when its ring started; a ring that cannot start is logged and `/v1/embeddings` keeps working.
- **Ring.** 4 KiB header (magic `OVTRNG1\0`, version 1, slot count 4, at most 64 rows and 4096
  dimensions, the generation bytes) followed by four slots of 64 × 4096 Float32 values (1 MiB each).
  Slot headers sit at offset 64 + 64 × slot: state (0 free, 1 writing, 2 ready), rows, dimensions,
  byte count, a 64-bit sequence number and the request id's 16 bytes. Values are little-endian
  Float32 rows. The Engine publishes a slot (state 2) only after its data is complete.
- **Frames.** Newline-delimited JSON of at most 512 KiB, protocol `orvlet.tensor-ipc.v1`:
  - Host → Engine `embed {requestId (UUID), token, model, texts}`: 1–64 non-blank texts, at most
    64 KiB together; the token is compared in constant time.
  - Engine → Host `tensor {requestId, model, sequence, slot, rows, dimensions, promptTokens}` or
    `error {requestId, code, message}` with `code` `unauthorized`, `invalid_request`,
    `embedding_failed`, `busy` or `protocol`.
  - Host → Engine `release {requestId, sequence, slot}`; Engine → Host `released {…}`.
- **Embedding.** The Engine embeds with the same model host, encoder choice and memory admission as
  `/v1/embeddings` (`EngineModelHost.embed`); the ring adds no model state or second owner.

## Ownership and safety

- **Explicit ownership transfer.** A slot belongs to one request from reservation until the Host's
  `release`, the end of its connection, or the release deadline (10 s), whichever comes first. The
  Engine then zeroes the slot header and the bytes the request used, so no later request can observe
  them, and only then marks the slot free. Sequence numbers only grow.
- **No stale pointers.** The Host copies a slot's data into its own memory before it releases the
  slot: it checks the slot header (state, rows, dimensions, byte count, sequence and request id)
  against the `tensor` frame, copies the rows, and checks the header again; any difference fails the
  request. The returned vectors are Host-owned `Float32Array`s that stay valid after the slot is
  reused. Electron's V8 sandbox does not allow an `ArrayBuffer` over memory V8 did not allocate, so
  the Host's single bounded copy (a read of the shared file's pages) replaces JSON formatting, the
  TCP payload and JSON parsing; it is the only copy on the Host side.
- **Partial frames and stalled peers.** Every control-frame read and write has a 10-second timeout
  and frames are bounded; a peer that sends part of a frame, or never acknowledges a slot, is cut off
  and its slot freed. Writes never raise SIGPIPE.
- **Backpressure.** A request waits up to 30 seconds for a free slot and is then refused with
  `busy`; at most 16 connections are served at once and further ones are refused with `busy`. The
  Host never retries on its own.
- **Process death.** When the Host dies, the Engine sees its connection end and frees the slot. When
  the Engine dies, the Host's request fails; a killed Engine cannot remove its directory, so the next
  Engine removes this user's ring directories whose owner pid is no longer running.
- **Reconnect and isolation.** Every request uses its own connection and request id; a restarted
  Engine has a new port and token, hence a new directory, so the Host reaches only the current
  Engine. A frame or slot that names another request id or sequence is refused.

## Host use

`createOrvletEngineMediaService` takes `tensorTransport: true` for the desktop Local Host's
knowledge and code-map embeddings (`packages/services/src/node.ts`). `embed` then uses the ring when
the current Engine's ring directory exists, and `/v1/embeddings` otherwise (an Engine without the
ring). A ring request that fails after it started is reported as a failure, not retried over HTTP.
Both transports return `Float32Array` vectors. Main's media service (voice) does not use the ring.

## Verification

- `TensorIPCRingV153Tests` (engine): permissions and owner record, data and request-id binding,
  slot zeroing and sequence growth, wrong token and oversized frames, a mismatched release, a partial
  frame that times out, Hosts that die holding every slot, backpressure (`busy`, then a waiting
  request granted the released slot), the connection limit, the release deadline, and removal of a
  dead Engine's directory without touching live, foreign-mode or symbolic-link entries.
- `tests/orvlet-engine-tensor-ipc-v153-row1191.test.ts` (Host client against a scripted peer):
  path derivation, header validation, metadata and slot checks, a slot reused during the copy, error
  codes, cancellation and that returned vectors are Host-owned copies.
- `tests/orvlet-engine-tensor-ipc-live.test.ts` runs the real `orvlet-engine` binary with a GGUF
  sentence encoder already on disk, started with Main's own process starter: the media service's
  `embed` returns the same vectors over the ring as over `/v1/embeddings`; a Host process killed
  while holding a slot, a partial frame, every slot held (backpressure), an Engine killed during a
  request and a restarted Engine (new ring, stale directory removed) each behave as specified, and
  16 concurrent requests (the connection limit) receive only their own vectors. It also checks
  that released and abandoned slots are zeroed, the 17th connection is refused with `busy`, a wrong
  token is `unauthorized`, and a release naming another request ends the connection. It reports the
  control-frame and HTTP body sizes, the Host's transport-only cost (slot copy against JSON parse)
  and the end-to-end latency of both transports, and is skipped without the built Engine or the
  encoder. Acceptance evidence:
  `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1191/`.
