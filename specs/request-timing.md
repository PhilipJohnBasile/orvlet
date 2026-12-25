# Model request timing: queue, first token, stream cadence

## Goal

For each main-turn model request of a task, the Developer tools pane shows where the time went:
waiting for admission, waiting for the provider's first event and first content (prefill), then
generation, and how evenly the streamed output arrived (jitter). A heatmap of the gaps between
streamed deltas shows spikes. Everything is measured by the agent on this Mac while it reads the
stream; nothing is sent anywhere and nothing is persisted beyond the agent's memory.

Design references: BaseRT reports prefill and decode speed separately; Orvlet measures what it can
observe as a client of any provider. No code was copied.

## What is measured (agent runtime, `runner-stream.ts`)

Per attempt of a streamed model request, from the moment the attempt starts:

- `admissionWaitMs`: time spent waiting for a request slot (`specs/parallel-tool-calls.md`
  admission) before the request was sent. 0 when the slot was free.
- `timeToFirstProviderEventMs`: first stream part of any kind from the provider (already
  reported).
- `timeToFirstContentMs`: first content part (text, reasoning or tool input), already reported.
- `durationMs`: until the stream ended (already reported).
- `streamCadence`: the arrival times of the provider's content deltas (`text-delta`,
  `reasoning-delta`, `tool-input-delta` stream parts), read as they come off the stream, before
  any buffering for retries:
  - `deltaCount`: number of content deltas.
  - `firstDeltaMs`: when the first content delta arrived from the provider. For OpenAI-compatible
    servers on this Mac or the local network the answer passes a `<think>` tag parser that holds
    up to 256 characters (`think-tag-reasoning.ts`), and at most until the stream has been quiet
    for 1.5 s (then the held text is released as answer text, so a short answer whose model
    pauses still shows, and streams to messaging channels, before the part ends), so
    `timeToFirstContentMs` (what the task showed) can be later than `firstDeltaMs` (what the
    server did). The cadence is recorded by an
    innermost observer middleware below that parser for those servers, and from the runner's
    stream for every other provider (their stream is not buffered).
  - `intervalsMs`: the gaps between consecutive content deltas in arrival order, in milliseconds
    rounded to 0.1 ms; the first 512 gaps only (`truncated` is true when there were more).
  - `meanMs`, `maxMs`, `stddevMs` (jitter): over every gap, not only the kept ones.
  - `p50Ms`, `p95Ms`: over the kept gaps.
  Absent when the request produced fewer than two content deltas.

A delta is what the provider sent in one stream event. Local engines usually send one token per
delta; cloud providers may group several. The pane therefore says "between streamed deltas" and
never claims per-token timing where the provider did not stream per token.

The values ride on the existing `model_request_completed` network status event (in memory; the
event type is transient, `session-event-retention.ts`).

`providerRequestId` on that event is the provider's own id of the request, read from the raw
response headers (`x-request-id`, `request-id`, `x-amzn-requestid`, `x-amz-request-id`, `cf-ray`,
first match, at most 256 characters). The event's `responseHeaders` map still keeps header names
only, with every value redacted; reading the id from that map would always yield the redaction
placeholder (the bug row 1346 fixed). A request id is an identifier, not a credential. The local
Orvlet Engine sends `X-Request-Id: <its request record id>` on every OpenAI-compatible reply (JSON
and streamed), the same lowercase UUID as its Recent requests row and a GPU trace's `requestId`
(`specs/orvlet-engine-power-and-diagnostics.md`).

## Session debug snapshot

`session/debug` rounds (main-turn requests) gain optional fields; hosts from earlier builds omit
them and the pane shows `—`:

- `turnId`: the turn the request belongs to, as the conversation rows name it: the permanent user
  message id announced by that turn's `TurnStarted` event (the product turn id), or the runtime turn
  id when no such id was announced. A consumer can therefore join a round to its `turnHeader` row
  (`specs/task-run-trace-export.md`, "Turn identity").
- The round's generation time and output tokens per second start at `firstDeltaMs` when the
  cadence was measured (else at `timeToFirstContentMs`), so a locally held answer does not inflate
  the rate.
- `providerRequestId`: the event's provider request id, when the provider sent one.
- `timing`: `{ admissionWaitMs?, firstEventMs?, firstContentMs?, durationMs?, cadence? }` with
  `cadence` as above. Only the latest 20 rounds keep `intervalsMs`; older rounds keep the summary
  numbers, so a poll stays small (200 rounds at most).

## Developer tools pane

- **Latency** section, one row per main-turn request (latest first, at most 20 shown):
  - A waterfall bar on a shared time scale: queue (admission wait), connect (to the first provider
    event), prefill (to the first content), generation (to the end).
  - Numbers: time to first content, generation time, output tokens per second (the existing
    `tokensPerSecond`), delta gap p50 / p95 / max and jitter (standard deviation).
- **Delta gap heatmap**: one row per request (latest 20), one cell per gap in arrival order,
  bucketed to at most 64 columns (a cell shows the largest gap of its bucket, so spikes are not
  averaged away); color intensity is the gap relative to the largest p95 of the shown rows, and a
  hover title gives the delta range and the gap in ms. A legend states the scale.
- Nothing is shown for a request without the values (older host, non-streamed request).
- **Metal GPU capture** (row 1346): the Engine page's capture card (Allow GPU capture, Trace folder,
  Capture next request, Cancel capture, the last outcome with Reveal in Finder) is also shown in
  Developer tools above the Latency section. The Orvlet Engine monitor stays the single owner of
  capture state: the pane reads it every 2 s only while the pane is enabled and the window is
  visible, reading never starts the engine, and a failed read stops polling until Retry. The waterfall
  row whose `providerRequestId` equals the last capture outcome's `requestId` (case-insensitive)
  shows a **GPU trace** marker with the trace path, its size and Reveal in Finder (or the error when
  the capture ended without a trace). The pairing is exact; a row without that id (another provider,
  an older host) is never marked, and at most the one captured request is marked.

## Verification

- `apps/orvlet-cli/packages/adapters/test/stream-cadence.test.ts`: the cadence recorder over a
  scripted sequence (gaps, rounding, the 512 cap with `truncated`, statistics over all gaps,
  fewer than two deltas → none), and `runStreamText` over a scripted provider stream with a busy
  request slot: the completed event carries `admissionWaitMs`, `timeToFirstContentMs` and a
  cadence whose gaps reflect the delays.
- `apps/orvlet-cli/packages/bootstrap/test/v4-request-timing.test.ts`: the real protocol agent and
  a scripted OpenAI-compatible model on 127.0.0.1 streaming one character per delta at set delays
  (60, 20, 20, 150, 20 ms): the `session/debug` round names its turn, `firstDeltaMs` reflects the
  server's first delta (earlier than the visible first content, which the local think-tag parser
  held), and the gaps show the 150 ms spike as the maximum.
- `apps/orvlet-cli/packages/bootstrap/test/session-debug-timing.test.ts`: rounds carry `turnId` and
  `timing`, and only the latest 20 keep `intervalsMs`.
- Row 1346 pairing: `EngineMonitorTests.eachReplyNamesItsRequestRecordInXRequestId` (the engine's
  JSON and streamed replies carry `X-Request-Id`, equal to the Recent requests row id),
  `apps/orvlet-cli/packages/adapters/test/provider-request-id-row1346.test.ts` (the completed event
  names the raw `x-request-id` value while the header map stays redacted),
  `apps/orvlet-cli/packages/bootstrap/test/session-debug-provider-request-id-row1346.test.ts`
  (rounds keep it), `packages/ui/test/developerToolsGpuTraceRow1346.test.tsx` (only the matching
  row is marked; failed outcome; no capture) and the Electron fixture
  `tests/fixtures/engine-gpu-capture-devtools-electron.row1346.mjs`.
- `packages/ui/test/requestTimingView.test.ts`: waterfall segments (never negative), latest-first
  rows on a shared scale, heatmap bucketing (largest gap per bucket, at most 64 columns, the p95
  scale) and the rendered sections.
