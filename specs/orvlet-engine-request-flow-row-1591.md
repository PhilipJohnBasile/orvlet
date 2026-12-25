# Orvlet Engine: measured single-request flow (ledger row 1591)

## Goal

For one request the Orvlet Engine actually served, show where its time went as a measured flow:
the request's own phases (queue, prompt processing, first token, decode, finish), the model
stages of a measured forward pass (embedding, normalization with residual adds, attention with
the key/value cache, router, expert compute or dense MLP, output head), first-token latency,
decode tokens per second, storage bytes read, token counts, a waterfall of spans, a span table
and an evidence export. Every number comes from the engine for that request. Nothing is estimated
and nothing is inferred for a runtime that does not report it; a missing value carries the reason
it is missing.

Design reference: the user's requirement (2026-10-16) describes an external engine's per-inference
flow view. No code or text was copied.

## Owner

The engine's existing request meter (`EngineRequestMeter`, `EngineMetrics.swift`) owns the
request-level clocks and counters; `EngineRequestFlow` (`EngineRequestFlow.swift`) is pure data
derived from the finished request record. The model-stage probe is owned by the pinned
`mlx-swift-lm` model code through exact-hash local patches (`OrvletForwardStageProbe`, defined in
the Qwen3 patch and used by the Qwen3 and OLMoE model files). The engine arms it for one request
at a time; the engine monitor (`EngineMonitor`) keeps the last 32 flows in memory. Main and the
renderer only read them. Nothing is persisted, uploaded or logged beyond the existing request
log line.

## Request-level measurements (every served request)

Taken from the request meter's own clock (milliseconds from the moment the server started
reading the request):

- `queue`: arrival to admission (the request's turn came and its model was loaded; a model load
  caused by the request is inside this span).
- `promptProcessing`: admission to the end of prompt processing when the backend reports that
  boundary (`promptDone`). For MLX this is when the token iterator has prefilled the prompt and
  issued the pass that samples the first token.
- `firstToken`: end of prompt processing to the first output update. When the backend reports
  no prompt boundary, a single `promptToFirstToken` span covers admission to the first update and
  the flow says so.
- `decode`: first to last output update.
- `finish`: last output update to the end of the request (final usage, response write).

Metrics: `timeToFirstTokenMs` (arrival to the first output update), `decodeTokensPerSecond`
(generated tokens after the first ÷ the decode span, the same formula as Recent requests),
`promptTokens`, `cachedPromptTokens`, `generatedTokens` (the completion's usage),
`outputUpdates` (meter chunks), and storage reads:

- `storageBytesRead` and `storagePageIns`: the engine process's `ri_diskio_bytesread` and
  `ri_pageins` from `proc_pid_rusage(RUSAGE_INFO_V4)`, read at admission and when generation
  ended; the flow reports the difference. They are process counters, so the flow marks
  `overlapped: true` when another admitted request ran in this engine at any moment of this
  window, and the label says "engine process, admission to end". Reads before admission (a model
  load) are not counted in this window. Page cache hits read nothing from storage and count zero.

## Model stages (opt-in, one request)

Stage times exist only when the engine measured them inside the model's forward pass. Arming:
the control request `requestFlowArm` (Settings → Model library → Engine, **Measure model stages
of the next request**) arms the next admitted MLX text request; a loopback request can also ask
for itself with the header `X-Orvlet-Stage-Profile: 1`. One request at a time is measured; a
second request admitted while one is being measured is not measured (its flow says why).
`requestFlowCancel` disarms an armed, not yet admitted measurement.

How it measures: the patched model's forward evaluates (`MLX.eval`) after each stage and reads
the clock, so each stage's time is the wall time of that stage's GPU work with every earlier
stage complete. Stages: `embedding` (token embedding), `normalization` (RMSNorm before attention
and before the MLP plus the two residual adds of each layer, and the final norm), `attention`
(Q/K/V projections, QK norm, RoPE, the key/value cache update and attention, output projection),
`router` (the mixture-of-experts gate, softmax and top-k selection), `expertCompute` (the routed
experts' gated MLP and the weighted sum), `mlp` (a dense model's gated MLP) and `outputHead` (the
LM head or tied embedding projection). Passes measured: every prompt-processing pass before the
prompt boundary (at most 64) and the first decode pass after it; then the probe disarms, so the
rest of decode runs unsynchronized. Each measured pass records its token count, the key/value
cache offset before it, its start and end on the request clock, and per stage the summed time and
the number of stage boundaries.

The synchronization adds a command-buffer round trip per stage boundary, so a measured pass is
slower than an unmeasured one; the flow reports the measured pass's own duration next to the
request's unmeasured decode rate and never presents stage times as the unmeasured step time.

Supported: MLX `qwen3` (`Qwen3Model`) and `olmoe` (`OlmoEModel`) text models. Not measured, with
the reason in `stages.unavailable`: GGUF (llama.cpp reports no per-stage clock), other MLX
architectures (no stage probe in their model code), an attached draft model, DFlash or MTP-head
drafter or native MTP head (draft and target passes interleave), the fused decode step of row 1582
(it bypasses the model's stage code; prompt passes are still measured and the flow says so),
multi-slot batched decode, and a request that did not reach the model. Compiled graphs (row 1111)
compile only the sampling chain, not the model forward, so they do not prevent measurement. Prompt
lookup verifies several tokens per pass; its first pass after the prompt boundary is reported as the
decode pass with its token count. `expertCache` is reported only by runtimes that have one
(`model.expertCache` of row 1269); for a model whose experts are resident the flow says "experts
are resident; this runtime path has no expert cache".

## Engine routes and control

- `GET /orvlet/requests/{id}/flow` on the loopback API (same token, Host and Origin checks as the
  monitor routes; never loads a model or waits for a turn): the flow of a recent request, or 404
  `{error: {code: "not_found"}}` when the engine no longer holds it.
- Control `requestFlow {requestId}`: the same object. `requestFlowArm` / `requestFlowCancel`:
  arm or disarm the next measurement; the monitor reports `requestFlow: {armed, measuring}`.
- Recent requests rows carry `flow: true` when the engine holds that request's flow.

The flow object: `{object: "orvlet.request_flow", requestId, time, route, model, outcome, status,
durationMs, tokens: {prompt, cachedPrompt, generated, outputUpdates}, metrics:
{timeToFirstTokenMs, decodeTokensPerSecond, storageBytesRead, storagePageIns}, overlapped,
spans: [{id, parent, kind: "request"|"pass"|"stage", name, startMs, durationMs, tokens?,
cacheOffset?}], stages: {architecture, layers, method, passes: [{index, phase: "prompt"|"decode",
tokens, cacheOffset, startMs, durationMs, stages: [{stage, ms, boundaries}]}], unavailable?,
expertCache?} | null, notReported: {field: reason}}`. Any metric that was not measured is absent
from `metrics` and named in `notReported`.

## Engine page view

Recent requests rows with a flow get a **Flow** button that opens the request's flow below the
table: summary tiles (time to first token, decode tokens per second, storage bytes read,
generated tokens, prompt tokens with cached share), a waterfall of the request spans and the
measured passes on one time scale, a stage breakdown table per measured pass (time and share of
the pass), the span table, and **Export evidence** (the engine's flow object as JSON, saved with
the platform save dialog). A value the engine did not report shows "not reported" with the
reason; there is no placeholder number. The view reads the flow once when opened (no polling) and
never starts the engine.

## Verification

- `Tests/OrvletEngineTests/EngineRequestFlowRow1591Tests.swift`: flow derivation from scripted
  meter marks (spans never negative, missing boundaries named, rusage deltas, overlap), the route
  and control replies, and with `ORVLET_ENGINE_TEST_QWEN3_DIR` / `ORVLET_ENGINE_TEST_OLMOE_DIR`
  real served requests through `LocalModelServer`: stage profile present for Qwen3-0.6B (dense
  MLP) and OLMoE (router and expert compute), greedy text identical with and without the probe,
  and an unprofiled request's flow with stages unavailable.
- `packages/ui/test/engineRequestFlowRow1591.test.tsx`: waterfall geometry, stage table,
  not-reported rendering and export.
- `tests/fixtures/engine-request-flow-electron.row1591.mjs`: the real Electron Engine page with a
  real model: arm, serve one request, open its flow, screenshot and export.
