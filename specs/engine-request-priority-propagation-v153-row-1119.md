# Engine request priority from Orvlet model calls

This is the adapter-side part of `specs/orvlet-engine-serving.md` (parity row 1119).
The Engine already owns its bounded request queue in `EngineModelHost` and admits
requests in priority, aging, then arrival order. The model adapter only classifies
requests; it must not add another queue or duplicate accepted state.

The comparator's [README](https://github.com/ddalcu/mlx-serve#readme) also lists
continuous batching and cache reuse. This change closes the Engine priority-class
propagation gap only. The existing serving spec qualifies GGUF batching and
prefix sharing; MLX batching is explicitly not built, so this change does not
qualify batching for every runtime or establish a throughput comparison.

## Classification and boundary

- Only requests bound to the Orvlet Engine use the Engine priority header. The
  adapter recognizes that binding from the resolved model's
  `reportsPromptProgress` capability, which is present only for the Orvlet
  Engine provider placeholder resolved by the Host. A local URL by itself is
  not sufficient; ordinary OpenAI-compatible and mlx-serve endpoints receive
  no Orvlet-specific header.
- `ModelRequestSessionType` is authoritative: `main` and `subagent` requests
  use `interactive`; `other` requests use `background`. The resolved model
  status context supplies the type, including the existing operation/actor
  fallback where a caller did not set an explicit type. The adapter does not
  infer class from the operation name.
- The adapter supplies `X-Orvlet-Priority` per physical request. On the Engine,
  that header is validated and applied to inference admission by the existing
  server and `EngineTurnGate`; unsupported values fail closed there. Cache
  warming remains background by its existing server rule. On the built-in
  Engine, the runtime session class replaces any case spelling of a configured
  header with the same name; custom/cloud provider headers are left unchanged.
- Priority is transient request metadata. It is not stored in provider
  settings, prompts, or session history. Existing local diagnostics may show
  the header name with its value redacted; no new event or telemetry sink is
  added. There is no migration.

## Ownership and event order

The adapter reads the request's resolved model-call session type and attaches
the priority header while building each model attempt. The Engine's HTTP server
binds that validated class to the request task, then `EngineModelHost` enqueues
the turn if capacity is occupied. Admission remains priority-first, with aging
and arrival-order tie breaking. Cancellation continues through the existing
continuation lifecycle; an admitted canceled waiter releases its turn before
model work begins.

## Verification boundary

Focused adapter tests send requests through the production model adapter to a
loopback fixture and observe only the emitted priority class. Existing native
`EngineTurnGateTests` cover priority ordering, aging, cancellation, and route
validation. Those source tests do not establish live Electron or model
performance, and the GGUF continuous-batching acceptance remains separate.

The loopback priority fixture supplies valid model options, including an output-token limit
within the model's declared cap and a supported reasoning level. Production option validation
remains enabled so the request reaches HTTP before the fixture observes its priority header.

## Real-request priority on an MLX batch

`tests/orvlet-engine-priority-batching-row1119.test.ts` qualifies the Engine side
of row 1119 through the real engine process and its loopback HTTP API, using
`mlx-community/Qwen3-0.6B-4bit` with prompt reuse enabled. Each request carries
`x-orvlet-priority`, and each row's greedy output must equal a serial reference
produced by the same engine on its one-request profile:

- On a `parallel: 2` load, background work holds at most one row. A second
  background request waits while a row is free. An aborted background waiter
  leaves the queue without disturbing the other waiter. An interactive request
  joins the running batch, shares model forwards with it and finishes first.
  The queued background request runs once the background row frees.
- Aborting a running background row leaves its interactive sibling's output
  intact and returns every memory reservation.
- A background sibling and an interactive sibling in one explicit
  `prompt_cache_key` partition both reuse the partition's completed prefix while
  sharing forwards. A request in a different partition reuses nothing.

The aging bound (`EngineTurnGate.agingSeconds`, 30 s by default) is qualified on
the same real model by `MLXBatchingGoalRealModelTests.aBackgroundRequestIsServedWithinTheAgingBound`
with a 2 s testing interval, not over HTTP. Receipts:
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1119/`.
