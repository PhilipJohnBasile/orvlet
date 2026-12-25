# Agent aids for local models

Orvlet does not run or serve models. These are agent-layer behaviors that help models served on
this Mac or the local network work as agents: a text protocol for tool calls when a model has no
usable native tool calling, tool output that is sized to the model's context window, and memory
admission before parallel subagents or workflow actors start on a model served from this Mac.
Related: `specs/provider-neutral-models.md` ("Prompt size", "Model discovery") and
`specs/model-context-compaction.md`.

## Tool calling

The built-in engine's `orvlet/Qwen3-1.7B-4bit` sometimes prints inert JSON instead of
calling a tool. When native tools are available, its compact and minimal interactive requests
describe the engine's `<tool_call>` envelope and tell the model to wait for a result.
After a successful Read, a second reminder reinforces the user's requested answer format.
Neither reminder grants permission, executes text, rewrites a response or adds a model call.
Skip this guidance on tool failures, recovery and steering, structured output, custom prompts,
workflow actors and child tasks. Other models and the Text and Off settings remain unchanged.

Each model has a **Tool calling** setting in its model settings: **Native**, **Text** or **Off**.
It is stored as `properties.toolCalling` (`native`, `text`, `off`) in the model's personal
configuration next to `promptProfile`. Configurations without the field parse unchanged and use
the default: Native when the model's effective tool calling (`properties.supportsToolCall`) is
`true`, otherwise Text, so a model without native tool calling still works as an agent (decided
2026-09-25). Off must be chosen explicitly. The model object used for a request carries the resolved mode
(`Model.toolCalling`), so the choice follows the model of each step, including subagent,
workflow-actor and compaction requests.

- **Native** sends tool definitions in the API request and reads the provider's structured tool
  calls. This is the existing behavior; nothing about native requests changes. Choosing Native
  explicitly for a model whose endpoint reported no tool calling sends the tools anyway.
- **Off** sends no tool definitions; the model can only answer in text. (Before this setting
  existed, a request with tools to a model without tool calling failed with "Model does not
  support tool calls".)
- **Text** is a shim for models whose native tool calling is missing or unreliable. The API
  request carries no tool definitions. Instead:
  - The tools are described at the end of the first system message in a compact form: one line per
    tool with its name, parameters (`name: type`, `?` for optional, enum values, nested object
    shapes two levels deep) and the first sentence of its description, then one short line per
    parameter description. The block is deterministic and tools keep their fixed order, so the
    prompt prefix stays byte-stable across turns. Provider-native tools (for example provider web
    search) are not offered in Text mode.
  - The model calls a tool by writing a block:
    `<tool_call>{"name": "Read", "arguments": {"file_path": "/abs/path"}}</tool_call>`. One reply
    may contain several blocks. Only this explicit form is a call: a `<tool_call>` block, or a
    fence labeled ```` ```tool_call ```` (or ```` ```tool ````). JSON anywhere else is ordinary
    text, even when it names a tool: in prose, a reply that is only a JSON object, an unlabeled or
    ```` ```json ```` fence, and code in any other language (a `<tool_call>` quoted inside a
    ```` ```python ```` or ```` ```xml ```` fence included). A launch configuration named "Debug" is
    not a call of the Debug tool. Inside a block the parser accepts the keys `tool`/`tool_name` for
    `name` and `input`/`parameters`/`args` for `arguments`, arguments given as a JSON string, and a
    ```` ```json ```` fence around the JSON. Text before and between the blocks is shown as the
    assistant's reply. Text after the last
    block is dropped: the model was told to stop there, and small models tend to continue with an
    invented outcome ("the file has been edited") or an invented `<tool_result`. A `</tool_call>`,
    `<tool_call>` or `<tool_result` inside a JSON string of a call (a file whose content quotes this
    protocol) is part of the argument, never the end of the block or an invented result.
  - Small models often drop the closing braces of the call or leave trailing commas, raw newlines
    or stray backslashes in strings; these are repaired before parsing. A reply that ended because
    it reached the output limit is never executed (its last call may be incomplete) and stays text.
  - A call's name must be one of the request's tools or another tool the runtime's offered-tools
    gate allows for the step (`specs/tool-approvals.md` "Only offered tools run"), such as a
    deferred tool ToolSearch can load, called by its exact name as in native mode
    (`specs/provider-neutral-models.md` "Tool search"). Any other name is sent back as a
    correction listing the request's tools. The gate stays the authority on what runs.
  - Parsed calls become ordinary tool calls: the normal executor runs them with the same
    permission checks, approvals, input validation and hooks as native calls, and the reply ends
    with the `tool-calls` finish reason.
  - Earlier tool calls are replayed to the model as the same `<tool_call>` blocks in the
    assistant's text, and tool results as a user message
    `<tool_result name="Read">…</tool_result>` (`error="true"` for failures). Consecutive results
    and a following user message are merged into one user message, because several chat
    templates require alternating roles.
  - A reply that clearly tries to call a tool but cannot be used (invalid JSON, no tool name, an
    unknown tool, arguments that are not an object) is not executed. The model is asked again in
    the same request with the reason and the expected format, at most twice. The correction
    exchange is not stored in the conversation; text already streamed stays, and a correction
    reply is held back and shown only where it adds text that was not shown yet (the repeated
    preamble is not shown twice). The reply's usage is the sum of all its attempts. If the model
    still fails, its reply is kept as plain text and the turn ends normally, so nothing fails
    silently.
  - Parsed calls get ids of at most 40 characters (`call_` and 32 hex digits), unique per call.
  - Requests without tools are never parsed for calls, but their history is still sent in the text
    form. Context compaction of a Text model sends no tools, so its summary never goes through the
    call parser or the correction retry.
    A top-level argument given as a quoted number or boolean (`"offset": "0"`,
    `"replace_all": "false"`) where the tool's schema expects that type is converted, and an
    argument name that matches a parameter only when case is ignored (`"COMMAND"`) takes the
    parameter's name. Other
    arguments that do not match the tool's schema are left to the executor, whose input validation
    error goes back to the model as the tool result.
  - When the reply has usable calls and the model then starts writing `<tool_result`, the shim
    stops reading the stream and the runner aborts that provider request (a local server stops
    generating into its slot) instead of waiting for the output limit, and finishes with the calls.
  - While the reply streams, text is shown until a possible call marker (`<tool_call` or a
    ```` ```tool_call ```` fence) appears; the rest is held back and emitted when the reply
    finishes.
- The Tool calling control is in the model settings next to Prompt size; its help explains the
  three modes. Choosing the default value leaves the field absent.

## Large tool output

Tool results already have per-tool budgets (`resultBudget`), and the tools with large output
(Bash, Grep, Glob, WebFetch, JavaScript, Agent, TaskOutput, workflow run reads) already save their
full output to a session artifact file when it exceeds the budget. This is extended, not
duplicated:

- **Threshold scaled to the model.** The budget a tool result may occupy in the model's context is
  the smaller of the tool's own `maxModelBytes` and half the model's context window in bytes
  (one eighth of the window at about four bytes per token), with a floor of 4,000 bytes: 4 KB for
  an 8K window, 16 KB for 32K, 64 KB for 128K, 100 KB for 200K. Models with windows of 200K tokens
  or more therefore keep today's budgets. Without a known model the tool's own budget applies.
- Tools with the artifact strategy spill at that threshold. Tools with the truncate strategy
  (including Read, which already pages its file with `offset`/`limit`) are truncated at it with
  the existing truncation note.
- **Excerpt.** The model receives the output's size, the artifact file path, the first and the
  last part of the output (together at most 2,000 characters, or a sixth of the scaled threshold
  when that is smaller, cut at line boundaries), the total number of lines, and a hint to read the
  file in pages with Read (`offset`, `limit`) or to search it with Grep. The suggested `limit` is
  200 lines; when the preview was scaled down for a small window it is the number of lines (at the
  output's average line length plus Read's line prefix) that fits the scaled threshold, at least
  10, so the suggested page is not truncated again. The same envelope is used
  when Bash persists its own output.
- The threshold limits text only. Images and other media blocks of a result (a Computer Use
  screenshot) stay with the shortened or spilled text.
- The artifact file lives in the session's artifact directory and is removed with the session's
  other artifacts. If writing it fails, the result falls back to truncation as before.

### Content-aware reduced view

When an output is saved to a file, the model sees a reduced view chosen from the content instead of
a fixed head/tail excerpt (`core/src/tool/content-aware-reduction.ts`; ledger row 1585, behaviour
re-implemented from OpenHuman's public documentation, no code copied):

- **JSON** (a top-level array, or the largest top-level array property such as `{"items": [...]}`):
  a table of the first five rows, the last three, every error row (an error/exception/stack field,
  `ok`/`success: false`, a 4xx/5xx `status`, a failed `status`/`level`, or an error message) and up
  to ten outlier rows (a numeric value more than six median absolute deviations from its column's
  median). Up to ten columns are shown; error fields of other columns are appended to error rows.
  Unparseable JSON is reduced as a log.
- **Unified diffs:** every file header and every hunk header, changed lines in order while they
  fit, runs of unchanged lines as `[n unchanged lines]`, and lockfile hunks (pnpm, npm, yarn, bun,
  Cargo, Gemfile, poetry, uv, Pipfile, composer, go.sum, SwiftPM, CocoaPods, mix, pub, Nix, NuGet)
  as their hunk headers plus one `[lockfile: n hunks collapsed, +a -b lines]`; a hunk none of whose
  changed lines fit is one note `[+a -b changed, u unchanged lines not shown]`. Hunks are delimited by their header line counts;
  combined-diff (`@@@`) and miscounted hunks end at the first line without a hunk marker.
- **Search hits** (`path:line:text`, at least 60% of lines): grouped by file with each file's hit
  count, hits filled round-robin so every file shows its first hits, the rest named by line.
- **Logs** (any error, stack-trace or failing-test line): every such line, including whole Python
  tracebacks, JavaScript/Java/Go/Rust/Swift stack frames and `FAIL`/`not ok`/pytest `E` lines,
  then the first and last lines and warning/summary lines while they fit. Each kept line shows its
  original line number (`L12: ...`); omitted runs are `[... n lines omitted (La-Lb) ...]`; identical
  critical lines are shown once with `[repeated n more times: ...]`. ANSI colour and CRLF do not
  hide a line.
- **Other text** keeps the previous head/tail excerpt.

Critical lines (error, stack-trace and failing-test lines, error rows, file and hunk headers, and the
names of files with hits) may use 60% of the model-scaled result budget; other lines use the
excerpt budget above. Diff `index` (blob id) lines are left to the original. A single kept line over 600 characters is cut with its line number and length
named. When critical lines exceed their budget, the remainder are listed by exact line ranges
(`[n more ... did not fit and are not shown: L..]`), never dropped silently. If the rendered
envelope still exceeds the result budget it is rendered again with 45%, then 30%, then only the
excerpt budget.

### Exact original by hash

The envelope names the SHA-256 of exactly the saved file's content, the line count and an estimate
of its tokens, and offers `ReadToolOutput (sha256, start_line?, end_line?)`, a read-only built-in
tool needing no approval. It returns the whole original or an inclusive line range, verbatim. It
finds a hash only through records the runtime wrote: the serializer's in-process index, then (after
a restart) the persisted tool-part metadata of this session (`serialization.reduction.sha256` with
`serialization.artifactPath`), read only from the session's model-visible messages, so a private shell message's (`!!`) saved output is never found (specs/composer-context-references.md, "Private shell messages"). Paths or hashes appearing in tool output text are never used. Every
call re-hashes the file and refuses, returning nothing, when it no longer matches. A range larger
than the model's result budget is refused with the number of lines that would fit, so a returned
range is never cut. Read and Grep on the saved path keep working as before.

Bash stdout beyond its 30,000-byte inline limit is saved whole by the shell adapter, and only the
first part is kept inline. The serializer then reduces that saved file, not the inline part, and the
hash names that file: the view is the same, the exit code (on failure) comes before it, and stderr,
stale-read and file-change notes follow it. The file is used only when it holds all of stdout (its
size equals the stdout byte count); otherwise Bash shows its inline part with the usual excerpt and
no hash. A background command's output file is used the same way once TaskOutput reads a finished
task (completed, failed, cancelled or killed): the task fields come before the view inside
`<output>`. A running task's file is still growing and is not hashed.

### Oversized output

A saved output larger than 16 MiB is not held in memory. One streaming pass computes its SHA-256,
counts its lines and keeps its first and last lines, up to 200 summary lines and up to 2,000
critical lines (errors, stack frames, failing tests, whole Python tracebacks). Critical lines past
those are named by line number (up to 5,000), and any beyond that are counted. The view is a log
view under the same budgets, headed "Reduced view (log, read as a stream because the file is too
large to hold, …)", whatever the content kind. The token estimate uses the decoded character count.
ReadToolOutput also streams: every call re-hashes the whole file and keeps only the requested lines,
so an exact range of any output is returned without loading it, and a whole output larger than one
result is refused with a line count that fits.

### Token accounting

Each reduced result records, per tool call, `reduction` = `{kind, sha256, totalLines, keptLines,
criticalLines, omittedCriticalLines, originalTokens, reducedTokens}` in the tool result event and in
the persisted tool part's `serialization` metadata (strict schema). Token counts are the runtime's
character-based estimate (`estimateTokens`), not a provider tokenizer count.

## Memory admission for local subagents

Parallel subagents and workflow actors can each make a local runtime load another model. Before a
subagent (Agent tool) or a dynamic workflow actor starts a turn on a model whose provider base URL
is on this Mac (loopback), the runtime checks memory:

- The estimate for the model is its size from discovery metadata when known (the model's
  `properties.memoryBytes`, for example Ollama's reported size), otherwise a conservative default
  of 8 GiB.
- Available memory: on macOS, free plus inactive, speculative and purgeable pages from `vm_stat`
  (the system reclaims these before swapping), never more than physical memory less wired and
  compressor pages. `os.freemem()` counts only free pages there and would hold back starts that
  fit. `vm_stat` runs asynchronously in the background, at most every two seconds, and its last
  sample is used (`os.freemem()` until the first one arrives or when it fails); the gate does no
  synchronous I/O. Elsewhere `os.freemem()` (on Linux already the available memory).
- The gate admits the start when the available memory minus the
  estimates of local starts that were admitted in the last minute (their model may still be
  loading) is at least the estimate plus a safety reserve (2 GiB or 10% of physical memory,
  whichever is larger). A start is always admitted when no other local subagent or actor admitted
  by the gate is running, so the gate never deadlocks and a single subagent never waits.
- Otherwise the start waits in first-in, first-out order and is re-checked every two seconds and
  whenever an admitted local start finishes. Waiting keeps the subagent's inactivity watchdog
  alive; cancelling the parent turn or run cancels the wait.
- While waiting, the parent conversation shows **Waiting for memory** for that subagent or actor
  (a workflow actor's wait cause is `memory`, next to `slot` and `backoff`), and a log entry names
  the model, the estimate and the free memory. Nothing is dropped or failed silently.
- Models on another machine (local network or cloud) and the main session's own turns are not
  gated. Nothing is sent anywhere; the check reads only this Mac's memory counters.

## Parallel request slots

A provider with a **Parallel requests** limit (`api.maxParallelRequests`,
`specs/provider-neutral-models.md`) admits at most that many subagents (Agent tool), dynamic
workflow actor turns and attempts (`specs/attempts.md`) at a time. This is independent of memory
admission and applies to any provider that has the limit, local or not.

- One process-level gate per provider id holds the admitted starts and a first-in, first-out queue.
  A start is admitted while fewer starts than the limit hold a slot of that provider; the slot is
  released when the subagent, the actor's turn or the attempt ends, and the next waiter starts.
  Without a limit nothing is gated. The main session's own turns never wait for a slot and do not
  take one, so a conversation can always continue.
- A subagent or actor first takes its slot, then passes memory admission, so a start waiting for a
  slot does not hold memory.
- While waiting, the parent conversation shows **Waiting for a free slot** for that subagent (a
  `subagent_message` carrying `slotWait`, like `memoryWait`), a workflow actor shows `waiting` with
  cause `slot`, and an attempt shows **Waiting for a free slot** (status `waiting-for-slot`). A log
  entry names the provider, its limit and the queue position. Waiting keeps the subagent's
  inactivity watchdog alive; cancelling the parent turn, run or attempt cancels the wait.
- The Host's attempt scheduler and the agent runtime process count separately (they are different
  processes); each keeps to the limit for the starts it owns.

## Ollama keep-alive for agent sessions

Ollama unloads an idle model after its keep-alive (5 minutes by default). A long tool call or a
user reading the reply can exceed it, and the next request then waits for a full reload. Ollama's
OpenAI-compatible `/v1` API, which agent requests use, has no `keep_alive` field, but a keep-alive
set through Ollama's native API stays with the loaded model until a request names another one;
`/v1` requests name none.

- An Ollama model has an optional **Keep loaded** setting in its model settings: 30 minutes,
  2 hours or until unloaded. It is stored as `properties.ollamaKeepAlive` (`30m`, `2h`, `-1`);
  configurations without it parse unchanged and send nothing extra. The setting is offered for
  providers whose base URL is on this Mac or the local network.
- With the setting, before each model request to that model the runtime sends
  `POST {origin}/api/generate {model, keep_alive}` without a prompt (Ollama's documented way to
  load a model and set its keep-alive) and then the unchanged `/v1` request. The call is awaited
  with the request's abort signal; a model that is not loaded is loaded by it, which the `/v1`
  request would have done anyway. A failure is logged and the model request proceeds; the call is
  never retried and never replaces the `/v1` request. The protocol of the provider does not change.
- The context length cannot be set this way (Ollama reloads a model whose options differ from the
  next request's), so a larger context uses a model copy with its own `num_ctx`
  (`specs/provider-neutral-models.md`, "Larger context for Ollama").

- **Small-window structural `Read`, `query`, and path recovery.** On models with context windows of
  16,384 tokens or less, `Read` scales its text output token budget to 12% of the context window
  (floor 600 tokens; ~983 tokens on an 8,192-token window, and 18% up to 32,768 tokens) so a single
  `Read` never trips `resultBudget` truncation or exhausts the window. When an initial whole-file
  read exceeds that budget on a small window, `Read` returns a compact structural outline (markdown
  headings, code declarations, or landmark lines with line numbers) plus the opening page and a
  navigation hint naming `offset`, `limit`, and `query`. Oversized explicit `offset`/`limit` ranges
  on small windows degrade to a bounded partial page instead of failing with
  `read_output_too_many_tokens`. `Read` also accepts an optional `query` string to return matching
  lines (with surrounding context and exact line numbers) within the token budget. When `Read`
  cannot find a leading-slash path outside the workspace (such as `/specs/foo.md`), it checks the
  same relative path inside `workingDirectory` and suggests the exact workspace path in the error.
- **Minimal profile bounds.** The Minimal prompt profile (auto-selected on windows of 8,192 tokens
  or less) offers only the 5 core tools (`Bash`, `Edit`, `Glob`, `Read`, `Write`), omits
  `ReadToolOutput` (and omits `ReadToolOutput` hints in persisted-output envelopes when the tool is
  not offered), uses curated concise tool descriptions within the minimal character limits, and
  caps injected `meta_user` workspace instructions and project memory to ~1,800 characters with a
  pointer to `Read` the full files when needed. Subagents and custom-prompt sessions running on
  windows of 16,384 tokens or less still narrow their offered tool set to fit the window.

## Repeated tool calls

Models, local ones most of all, sometimes call the same tool with the same arguments again and
again (reading one file, rerunning one failing command) instead of acting on the result. The
agent notices and says so; successful repeated calls are never blocked, while repeated identical
**failed** calls are stopped by a circuit breaker.

- Within a turn, the runtime compares each tool call with the previous one by tool name and input
  (object keys sorted, so key order does not matter). Identical calls in a row form a streak; any
  other call, or a steering message or queued input drained into the turn, ends it.
- When a streak reaches the threshold (`modelAnomalyGuard.repeatedToolCallWarningThreshold`,
  default 3) and again at every further multiple of it (6, 9, …), a short `model_anomaly` system
  reminder is added before the next model request: "You have called <tool> with the same input
  <n> times in a row. …" with the advice to use the result, take a different step, explain the
  blocker or ask the user. A `ModelAnomalyWarning` event (`repeated_tool_call`) is recorded with
  the count and whether the reminder was sent.
- Successful repeated calls always run normally: no refusal, no approval, no delay. At most
  `modelAnomalyGuard.maxBudgetWarningsPerTurn` (default 3) anomaly reminders are sent per turn
  (shared with the tool-call budget reminder); later streaks are still recorded as events.
- **Repeated failed tool-call breaker (per-model-turn accounting, FM #79 / #3430):** the runtime
  separately tracks consecutive model turns whose identical tool call **failed**
  (`success === false`). Multiple parallel failed tool calls inside the same model step
  (`modelTurn = state.modelStepCount`) advance a failure streak by **at most `+1` per model turn**
  so parallel tool-call batches (4–10 calls in one turn) never cause premature Turn-1 circuit
  breaker aborts. After 2 consecutive model turns with the same failing call it injects a concise
  recovery reminder; after 3 consecutive model turns it trips `repeatedToolFailureLimitReached` so
  the next model step runs without tools (`tools: []`) and the model explains the blocker or
  answers from gathered context instead of looping indefinitely. The runtime also exposes an
  optional `onModelStepToolBatch` observer hook emitting the authoritative `turnId` (`state.turnId`),
  monotonic `modelTurn = state.modelStepCount`, `assistantMessageId`, and committed visible tool
  batch outcomes (including terminal or aborting batches) for episode guards and
  benchmark/distillation recorders, and passes the authoritative `modelStepIndex` into
  `RepositoryToolEpisode.toolsForRequest`. Headless prompt runs (`HeadlessPromptHooks` /
  `prompt-command.ts`) forward `onModelStepToolBatch` directly to `AgentRuntimeConfig`.
- A threshold of 0 or less turns the reminder off.
- Tests: `apps/orvlet-cli/packages/core/test/repeated-tool-call-reminder.test.ts` (streaks, key
  order, reset by a different call, multiples, per-turn budget, threshold 0) and the end-to-end case
  in `apps/orvlet-cli/packages/bootstrap/test/apply-patch-acp.test.ts` (a scripted model repeats a
  Read three times; the fourth request carries the reminder and every call ran).

## Acceptance

1. With llama.cpp serving a small model at `127.0.0.1:8080` and Tool calling set to Text, the model
   completes a task that reads a file and edits it, with the normal approval prompts.
2. A Native model's requests are byte-identical to requests before this change.
3. A command with output far larger than the scaled threshold is saved to an artifact file; the
   model sees the excerpt and reads more of it with Read `offset`/`limit`.
4. Starting more local subagents than memory allows shows Waiting for memory for the queued ones;
   they start as earlier ones finish.
5. With Parallel requests set to 1, starting two local subagents shows Waiting for a free slot for
   the second until the first finishes.
6. With Keep loaded set on an Ollama model, a request to it is preceded by one
   `/api/generate` keep-alive call and `/api/ps` shows the chosen expiry afterwards.
