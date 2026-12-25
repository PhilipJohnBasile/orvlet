# Model credential validation and diagnostics

The model adapter owns validation at the private request boundary. Before constructing an SDK provider, it validates API-key and custom-header values as HTTP field values and custom-header names as HTTP field names. Invalid control characters, unsupported Unicode code points, and invalid names fail with a fixed actionable error that contains no submitted value or native error cause. Static legacy inputs and credentials resolved for an individual attempt follow the same validation path. Empty header values remain valid.

Each resolved request carries a private diagnostic-redaction function that closes over its credential values. The values are not added to public configuration, protocol metadata, or a serializable diagnostic field. The model I/O writer applies that function recursively to string values and property names, including error messages, stacks, nested causes and response text, before compaction or persistence. Exact, trimmed, JSON-escaped and URL-encoded forms of known credentials are removed; common Authorization scheme prefixes are also separated from their token for redaction. Request and response header values remain fully redacted regardless of their names.

This redaction is derived from the request that actually ran; it does not mutate the provider registry, reuse another request's secrets, or maintain a process-wide credential cache. A validation failure occurs before SDK construction, network I/O, or SDK diagnostic generation. Generate and streaming calls use the same boundary and diagnostic writer.

Known request credentials must also be absent from status events, structured logger arguments, failure-sink errors, and errors returned to callers, including nested causes and response summaries. The runner retains the original failure privately for classification, cancellation, retry policy, and signature repair, and produces redacted copies at those output boundaries. Copies preserve error types and machine-readable failure metadata. Streaming explicitly handles SDK error callbacks so the SDK cannot print raw provider errors to the process console before the runner handles them.

Synthetic tests exercise invalid API keys, names and values, valid empty/Latin-1 field values, request-local redaction without serializable secret fields, and actual adapter failures with temporary model I/O files. Intercepted HTTP failures exercise both generation and streaming through the real SDK, with credential echoes checked across status events, structured logs, failure sinks, surfaced errors and causes, console output, and model I/O files. Native credential storage and real provider inference remain separate acceptance gates. Redaction of known representations is not a promise to recognize arbitrary transformations or unrelated secrets embedded in provider-generated content.

## Diagnostic module ownership

Generate and stream diagnostic entrypoints retain their existing request-local redaction
and record projection. The existing diagnostic writer, compaction-state map, sanitized
writes, bounded retention, rotation and state-update ordering move together into an adjacent
storage module as one owner. Aggregate resolution and pure compaction remain helpers of
that owner. Failure aggregation preserves its existing one-second bound and immediate abort
refusal; recording cannot delay cancellation or change the model request result. No new
credential cache, recording backend, retention behavior or debug output is introduced.
