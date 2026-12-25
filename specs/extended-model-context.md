# Extended model context

Orvlet can continue a conversation whose total history exceeds the selected model's serving
window. The CLI's existing compaction owner compresses older history through bounded model
requests, then resumes with the summary and recent turns. This is a larger conversation across
multiple requests; it never changes an Apple model's native context size or a checkpoint's trained
ceiling. The native runtime remains authoritative for token admission. Apple Foundation Models
is the first real-model qualification target, using its reported `contextSize`.

`input → AgentRuntime → admitted compaction → bounded summaries → existing compact boundary`

The existing settings, CommandInbox ordering, task/model selection, invocation credentials,
workspace identity, cancellation, summary provenance and commit/replay path remain authoritative.
There is no second history owner, provider fallback, hidden cloud request or new approval grant.
Disabled compaction and explicit Ask/clear/truncate strategies keep their existing semantics.

## Capacity estimates

Before the first provider usage observation, context admission counts provider-visible tool names,
descriptions and input schemas through the existing schema estimator. Execution policy, permissions,
output schemas and other local-only tool metadata do not consume model context. Provider-reported
usage already includes tools and is not counted twice. A refusal is shown only when the settled
window's safe input budget is actually under pressure. Re-admission still refreshes a stale serving
view after unload, restart or a model switch.

## Summaries larger than one model window

When a text-only compaction request exceeds the selected model's safe input budget, the existing
summary operation processes every source message in ordered sections. Role, tool-call and result
information is quoted as conversation data; sections cannot invoke tools. The normal compaction
instructions remain authoritative. Oversized individual text messages are split without dropping
characters or breaking Unicode surrogate pairs. No original transcript message is deleted or
rewritten. Existing transcript/context tools remain the route to the original detail.

Each request leaves a bounded output reserve and safety buffer. Section summaries are reduced
through further bounded passes until a final summary fits. Every actual request has its own
recorded projection, trace and usage fact under the original compaction operation. The normal
compact boundary is committed only after the entire reduction succeeds. Cancellation, provider
failure, empty output, tool calls, incomplete output or a non-shrinking reduction leaves the
original active history intact. Pass and request limits prevent unbounded model work. Unsupported
non-text media uses the existing media projection/recovery path; images, audio and video are not
silently discarded by this text path.

Intermediate section notes use a short factual-extraction prompt, a conservative word budget within
the output reserve, and omit empty headings and repeated filler. Explicit custom instructions and
the configured compaction template still guide extraction; the final reduction uses the normal
compaction prompt and format. The existing summary formatter removes analysis blocks before notes
become input to a later reduction pass. This avoids repeating the long default final-summary
instructions for every source section.

When the final summary and all notes from the preceding reduction fit within one quarter of the
native window, retain those ordered notes alongside the final narrative. If the notes fit but the
combined text does not, retain the notes as the summary instead. Adjacent identical lines in
generated notes are stored once with their repetition count; distinct statements and their order
are preserved. Original source text is never deduplicated. This prevents an
unnecessary second loss of small factual details during final formatting. The notes remain
model-generated, quoted conversation data with the same provenance as the summary; this does not
promise lossless recall of all original history.

Bounded sections do not initialize MCP or include temporary output-continuation and feedback-offer
entries in their source or persisted request events. Those entries retain their existing turn-only
lifetime. The post-compaction context count measures the resulting summary and preserved tail;
the input usage of the final reduction request is recorded as usage, not as the resumed context size.

Summaries are lossy. A long conversation is not a promise of exact simultaneous attention to every
earlier token or perfect recall. A new single input larger than the provider can admit still
requires a separately qualified long-input path; this conversation feature must not advertise
unlimited single-request input.

## Verification

Regressions exercise the real active-compaction path with a model that rejects requests exceeding
its window. They require every source section to be processed, bounded input plus output, retained
recent turns, unchanged original records, per-request events, cancellation and failure atomicity,
Unicode and tool-result coverage, and no tool execution. A separate short-turn regression excludes
local-only tool metadata from growth requests. Existing compaction strategies, durable capacity
notices, provenance and invocation boundaries remain regression gates. Actual Apple Foundation
Models, packaged UI, offline execution and cold-restart recovery are reported separately.
