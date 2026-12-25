# Export a task run as an OTLP/JSON trace

## Scope

From the task's existing **Export…** dialog, a user can save a local OTLP/JSON trace file with
observed spans for turns, completed main-turn model requests whose runtime timing is still
available, and tool calls whose persisted start and end times are available. This is a user-created
file for a trace viewer the user chooses. Orvlet does not send it to a collector or retain another
copy.

This is a local file export, not telemetry. It adds no instrumentation, reporting, retry, collector,
network request, or environment-variable-controlled exporter. The general no-OTLP-exporter rule has
two explicit user actions only: this local Save action, and the optional user-owned OTLP/HTTP export
described below (`specs/standalone-desktop.md`).

## Sources and ownership

- The session pane's `ConversationProjectionStore.readAllRowsForExport()` is the read-only source for
  turn headers and tool-call rows. A log-epoch change refuses the read rather than returning a
  mixed snapshot.
- The pane queries the public `IOrvletAgentService.readSessionDebug` operation with that same task
  ID, workspace path, and `workspaceIdentity?.trim() || workspacePath`. The agent owns this
  read-only request-debug snapshot; the exporter owns no mutable history or cache.
- Each turn span uses the persisted `turnHeader.startedAt` and its persisted `endedAt` or
  `recordedEndedAt`. Each tool-call span uses the persisted `startedAt` and `endedAt`. A span is
  omitted if its required persisted times or turn parent are absent. `createdAt`, export time, or
  another event's time is never substituted to invent a start or end.
- A completed model-request round is exported only when it has a turn ID, observed duration, and
  observed completion timestamp (`recordedAt`). Its start is that observed completion time minus
  the observed request duration. Rounds without these fields or without a matching persisted turn
  are not emitted as spans.

## Turn identity

A `session/debug` round's `turnId` and a conversation row's `turnId` are the same identifier: the
permanent user-message ID that the turn's `TurnStarted` event announces (the product turn ID the
projection uses). The agent's debug observer records that announcement and reports it as the round's
`turnId`; when none was announced it falls back to the runtime turn ID. The exporter joins a round
to its turn only by this ID and never by timestamps. A round whose ID matches no persisted turn is
skipped and counted, never attached to a guessed turn. (Before this rule the two IDs differed in
real runs, so every real model-request round was skipped and coverage was always partial.) A turn
that queue-drain splits into several product turns keeps its rounds on the first product turn's ID;
its coverage is then reported from the persisted turn counts as usual.

## Trace structure

The file uses OTLP/JSON protobuf encoding: a `resourceSpans` array with one Orvlet resource, one
scope and a `spans` array. Every emitted span has a fresh trace/span ID (32/16 lowercase hex
characters), integer enum values, and nanosecond timestamps encoded as decimal strings. Turn spans
are roots. Model-request and tool-call spans refer to their turn's span ID as `parentSpanId`.
Original task, turn, request, and tool-call IDs are used only to associate records during building;
they are not serialized.

Span names and attributes carry only the operation type, sanitized tool name, observed status,
request index and observed timing facts. The file never includes prompt/message/reasoning text,
tool inputs or outputs, error messages, endpoint URLs, headers, model configuration or file paths.
Every serialized string passes the existing shared secret redaction. Private shell turns are
excluded using the same projection filter as conversation export.

## Coverage

Request timing is runtime observation, not durable task history (`specs/request-timing.md`). The
current `session/debug` snapshot is process-memory-only and bounded to 200 rounds; the detailed
delta cadence is bounded further and is not needed for this export. It can be unavailable after a
runtime restart or incomplete when older rounds were evicted.

The JSON resource carries explicit coverage attributes for expected/observed turn, request and tool
spans, with an overall `complete`, `partial` or `unknown` value. The preview shows the same
coverage. Expected model-request counts come only from persisted turn performance where present;
when those counts or debug observations are unavailable, coverage is `unknown`, not zero. Missing
or evicted observations do not produce placeholder or estimated spans. A trace can therefore be
saved with partial/unknown coverage, clearly labeled in both preview and file.

## Save and failure behavior

- **OTLP/JSON trace** is a format in the existing task Export… dialog. The preview shows the exact
  serialized output (the first 20,000 characters for large traces) and IDs that Save writes; Save
  uses that same built text and does not generate a second trace.
- Save uses the current pane's `IPlatformService.saveFile` and a `.otlp.json` suggested filename.
  Cancel writes nothing. A platform error is surfaced through the existing export failure message.
- If asynchronous row or debug reads finish after the pane changes task or workspace identity,
  discard that result and do not save it. A failed debug read produces explicit unknown request
  coverage; a stale owner is a refusal, not a partial export.
- A Save operation captures its pane owner and a unique in-memory operation identity. Once the
  platform write has been admitted, changing panes does not undo or cancel that authorized write.
  Its later success, error, cancellation or busy settlement can affect only the same current owner
  and operation. Changing the task, workspace identity or projection store, or unmounting the pane,
  invalidates the operation. A newer owner can open and save its own preview while the old result
  is pending; an old completion cannot close that dialog, show a toast, or clear its busy state.
- Repeated Save events before a render commit admit at most one operation for the current pane.
- Exports remain plaintext even when encrypted storage is enabled; the existing warning stays
  visible. No other filesystem write is introduced.

## Verification

- `packages/ui/test/taskRunTraceExport.test.ts` validates the OTLP/JSON fixture, IDs, parent links,
  timestamps, statuses, redaction, omitted incomplete spans, and the three coverage states.
- `packages/ui/test/conversationExportDialog.test.tsx` verifies the rendered preview matches the
  exact bytes passed to `saveFile`, no save before explicit Save, cancellation/error behavior,
  stale task/workspace owner refusal, and unknown debug coverage. Mounted regressions additionally
  cover late save success/error/cancellation, a newer pending save, owner round trips and unmount.
- `tests/task-run-trace-export-real-agent.row848.test.ts` runs a real protocol-agent turn with a
  tool call against a scripted model on 127.0.0.1, builds the trace from the agent's own rows and
  `session/debug` snapshot, asserts `complete` coverage (every expected model request, the turn and
  the tool call observed, none skipped), writes the exact bytes to disk and replays them in a
  separate Node process whose sockets all refuse to connect (zero collector connections). A second
  test rebuilds that same real trace and saves it while counting every socket connect: none.
- `apps/orvlet-cli/packages/bootstrap/test/session-debug-timing.test.ts` asserts the round `turnId`
  is the announced user-message ID.
- A local fixture export is written through the dialog's platform save boundary and parsed back as
  JSON. This does not establish packaged Electron acceptance or successful ingestion by a
  particular Jaeger/Tempo deployment.

## Trace summary (row 3204)

A saved trace file can be read back locally to see what a slow or failed run spent its time on. Orvlet
keeps no trace log of its own, so the input is always a file the user exported.

- `orvlet trace summary <file>... [--json]` (`apps/orvlet-cli/packages/cli/src/trace-command.ts`,
  `packages/shared/src/trace-summary.ts`) prints the span, trace and failure counts, the wall time, one
  line per span name (count, failures, total, average, maximum, longest first) and the ten slowest
  spans. A failure is an error status or a failed tool, request or turn state. A file that is not valid
  JSON or not an OTLP/JSON trace (no `resourceSpans`) is a problem and exit 1; a span without a name or
  a valid start and end is skipped and reported.
- Settings → Diagnostics → **Trace summary** shows the same data: Choose a trace file… opens the native
  file chooser, Main reads and summarizes the file (`traceSummaryFile.ts`, at most 64 MB) and the page
  shows the table. Nothing is sent anywhere and nothing is written.

Verification: `apps/orvlet-cli/packages/cli/test/trace-command.row3204.test.ts` and the real-app fixture
`tests/fixtures/trace-summary-real-app.row3204.mjs`.

## Optional OTLP HTTP export (row 3129)

Settings → Diagnostics → **OpenTelemetry export** can send a small diagnostics payload to one or more
OTLP/HTTP receivers the user owns. It is **off by default**. The user saves each receiver endpoint
(traces or metrics, at most eight), optional header names, and header values. Values are written to
the Host credential store under
`otlp-export:<endpoint id>:<encoded origin>:<lower-case header name>`; the local settings file
(`v2/otlp-export.json`) stores only endpoint URLs, signals and header names. Only the
Host writes and reads header values; the renderer never receives them and cannot change them
directly.

- Endpoints must be `http://` or `https://` without embedded credentials, a query string or a
  fragment. A bare origin gets `/v1/traces` or `/v1/metrics`; a full path must end with the selected
  signal's `/v1/<signal>` path. No vendor endpoint is built in. A persisted file is untrusted: every
  URL is validated again on read before any stored header is attached. The credential key includes
  the endpoint URL's origin, so a tampered file that points an existing endpoint id at another host
  cannot send the saved header there.
- **Test** is available only while the switch is on. It sends one empty OTLP export
  (`{"resourceSpans":[]}` or `{"resourceMetrics":[]}`) to the saved endpoint with the saved headers.
  The Host refuses Test while the switch is off, so a disabled exporter makes no outbound request.
  Redirects are refused (`redirect: "error"`), the response body is not read and not logged, and a
  failure is shown as-is. There is no retry.
- **Send diagnostics now** is the only export action. It reads the same aggregate 30-day usage
  snapshot the support bundle's usage section allows (the Host rejects any other range), then sends
  one diagnostic span with aggregate session, turn, token, tool and error counts, and metrics for
  summary counts, per-model requests and tokens, and per-tool calls and errors. Task titles, project
  folders, session ids, messages, file paths, endpoint URLs and header values are never serialized.
  Every string passes the shared secret redaction with e-mail redaction plus this machine's host name
  and local path handling, so a local model path such as `/Volumes/Client/model.gguf` or
  `[USER_PATH]/client/model.gguf` never appears in `orvlet.model.id`. Nothing is read from logs or
  task history.
- Saving writes the settings file and the credential changes under one lock; if the settings write
  fails, every header value it changed or deleted is restored. Opening Settings, saving endpoints or
  turning the switch on starts no request. There is no background export, startup export,
  environment-variable override, automatic endpoint check or hidden retry. A failed receiver does
  not block another saved receiver; each attempt is reported separately.
- `OTEL_*` variables never enable this exporter. The standalone network policy's explicit
  user-owned exception is recorded in `specs/standalone-desktop.md`.

Verification: `packages/shared/test/otlp-export.row3129.test.ts` covers endpoint normalization, the
empty export body, redacted payloads and forbidden private fields;
`packages/services/test/otlpExport.row3129.test.ts` runs the access against local HTTP servers,
including a 307 redirect, saved credential-store headers, the off-by-default state, one attempt per
receiver and the absence of header values in the settings file;
`packages/ui/test/otlpExportSettings.row3129.test.tsx` covers the off-by-default panel, saving, Test
and Send through the Host service without a render-time request.
