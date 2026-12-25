# Model context compaction budget

Text-only summaries that exceed the model's own safe input budget use ordered bounded sections
and reduction passes through the same compaction owner. See `specs/extended-model-context.md`.
The summary output reserve is additionally bounded by the model's serving window; a model's
declared output maximum cannot consume an entire small window during compaction.

Before these checks, supported Automatic Engine loads request safe context growth through the
typed model port (`specs/automatic-context-expansion-row601.md`). Settled native capacity drives
the checks and response limits for that step. Refused growth is visible and uses the existing
strategy; it does not authorize additional compaction or input loss.

The CLI runtime owns the active conversation, command admission, compaction lifecycle, and cancellation. Its pure compaction policy decides whether the current input usage warrants automatic compression. This policy change adds no persistence, replay state, background requests, or UI state owner.

The model's configured context window and maximum output size drive the decision. The output reserve remains the smaller of the configured output maximum (32,000 when unspecified) and the existing 21,000 ceiling, additionally capped at one quarter of the context window. The safety buffer remains 13,000 by default or its explicit configured value, additionally capped at one eighth of the context window. Fractions are rounded down to whole tokens. Invalid or nonpositive context windows use the existing 200,000-token fallback.

The automatic compression threshold is the context window minus these two reserves. A valid positive window must retain a positive threshold, even when its configured output maximum or safety buffer exceeds the whole window. For an 8,192-token model with a large output maximum, the threshold is 5,120 tokens; an explicit 1,024 output maximum increases it to 6,144. Existing default thresholds for 128,000-, 200,000-, and 256,000-token windows remain unchanged. The runtime continues to cap each actual model request against its remaining context budget; the policy reserve is not a promise that a model can generate its declared output maximum on every step.

The existing minimum-history check, provider-usage preference over estimates, failure circuit breaker, reactive context-overflow recovery, compaction admission order, and abort propagation retain their behavior. Requests below the threshold do not automatically summarize merely because a tool completed. Requests at or above it still qualify when sufficient history exists. Small models may still need compression when their instructions and tool results consume most of the window.

Regression tests cover short 8K tool conversations, below/at-threshold decisions using provider usage, an explicitly smaller output maximum, oversized reserve overrides, positive tiny windows, unchanged large-window budgets, and existing disabled/minimum-history/failure guards. Real packaged model execution and timing remain separate acceptance checks.

## User-selected automatic compaction threshold

Settings → Agent behavior → **Automatic compaction** has **Safe input budget used before compaction (%)**,
an integer from 1 through 100. The default is 100. This is a percentage of the safe compaction budget
calculated above, after the output reserve and safety buffer; it is not a percentage of the model's
full context window. Lower values summarize earlier and may summarize more often. A Reset action
restores 100. The threshold is `max(1, floor(safeBudget * percent / 100))`: one percent is the smallest
whole percentage, and the one-token floor preserves a positive threshold even for tiny contexts.
No setting can consume the output reserve or safety buffer. Existing minimum-history, failure and
rapid-refill guards remain in force, including at low percentages.

The setting service owns the persisted `autoCompactThresholdPercent` preference. An absent or invalid
stored value reads as 100 without changing unrelated data; settings writes and protocol requests
reject invalid, fractional and out-of-range values. The runtime owns each session's effective policy.
The existing app-preferences sync sends the validated value through
`workspace/updateCompactionPreferences` to the workspace's CLI, which updates resident sessions and
the preference used when creating or restoring a session. The next policy evaluation uses the value;
an already-admitted compaction completes against its original budget. Settings updates remain ordered
per workspace and use the existing broadcast only to reach the other windows. They create no new
task owner, queue, model request, or session event. New CLI subagents inherit the parent's policy at creation, and
desktop-attached remote workspaces receive the desktop preference through the existing Host bridge.

The Host also includes the value in runtime-materialization preferences, so a restarted or rebuilt
runtime sees the saved preference. An older Host that omits it preserves 100. An older CLI that lacks
the update operation may retain its old policy until upgraded; other sync failures are reported.

Verification covers persistence and invalid-value migration, protocol validation, unchanged default
budgets, exact custom threshold boundaries, live updates to real runtime instances before their next
policy evaluation, and the rendered control's save/reset behavior. Packaged app and real-model
acceptance remain separate checks.

## Compaction strategy

Settings → Agent behavior → **Automatic compaction** also has **When the context is full**, one of:

| Strategy | Stored value | What happens at the threshold above |
| --- | --- | --- |
| Summarize (default) | `summarize` | Unchanged: the model summarizes older turns; the most recent round is kept. |
| Clear old tool results first | `clear-tool-results` | Old tool output is cleared before anything is summarized (below). The conversation is summarized only if it is still at or above the threshold afterwards. |
| Remove older turns | `truncate` | No model request. The oldest rounds are removed until the kept recent rounds fit in half of the threshold (the latest round is always kept); a local note lists the user's earlier requests. |
| Keep only the current turn | `clear` | No model request. Everything before the latest round is removed and replaced by the same local note. |
| Ask me | `ask` | Nothing is compacted automatically. The transcript shows "The context is nearly full. Run /compact to compress it, or keep going." once per turn in which the threshold is crossed. |

- **Clearing old tool results** (the local microcompaction in `compact/microcompact.ts`): tool
  results of Read, Bash, Grep, Glob, WebFetch, WebSearch, Edit, Write, NotebookEdit, ApplyPatch and
  HashlineEdit are replaced by `[Old tool result content cleared]`, except the 5 most recent tool
  rounds, results that were errors (error traces are kept), and results with images, video or
  files. It runs from 90% of the threshold (at least 2,000 tokens below it) and after an hour
  without a model answer, and only when it saves at least 256 tokens. Tool calls stay paired with
  their (cleared) results. With the other strategies it stays off, as before.
- **Rule-based elision before clearing (row 1977).** When the clearing strategy triggers, a
  deterministic pass runs first over the same candidates (old results of the clearable tools, outside
  the 5 most recent rounds, never errors or media; no model request, no randomness, no clock):
  1. *Superseded*: a Read result whose file was later changed by a successful Edit, Write,
     NotebookEdit, ApplyPatch or HashlineEdit of the same path becomes
     `[Elided: superseded; <path> was changed afterwards (tool call <id>). Read it again if you need the current content.]`.
  2. *Repeated*: a Read, Bash, Grep, Glob or WebFetch result whose identical call (same name and
     input) ran again later with a successful result becomes
     `[Elided: repeated; the same call ran again later (tool call <id>); see that result.]`.
  3. *Trimmed*: any other result longer than 6,000 characters keeps its first and last 1,500
     characters around `[... N characters elided; run the call again to see all of it]`.
  Elision stops there when it brings the transcript below the clearing threshold (token-pressure
  trigger) and saved at least the minimum; otherwise the existing clearing runs on the elided
  transcript, and summarization is still only for a conversation at or above the compaction
  threshold afterwards. The latest user instruction, every assistant message, the 5 most recent tool
  rounds (so every pending or just-returned result) and every tool call/result pairing are never
  touched. The `MicrocompactBoundary` event carries an optional `elision` object (superseded,
  repeated and trimmed counts, characters saved) and the runtime logs `compact.micro.applied` with
  the same counts. `microcompact.elision.enabled = false` (policy config) turns the pass off, for
  measuring with and without it.
  **Prefix stability (row 2660).** The runtime writes the compacted entries back into the history, so each
  turn starts from the previous turn's output. A result only moves forward: full, trimmed (head and tail),
  rule marker, cleared. A cleared result and a rule marker never change except a marker escalating to
  cleared once, and a message before the first newly aged-out result is byte-identical to what the
  previous turn sent, so cached prompt prefixes stay valid. Scripted 30-turn run: 14% fewer prompt
  characters, microcompact ran on 19 turns, 41 earlier results changed exactly once as they aged out
  (`apps/orvlet-cli/packages/core/test/elision-prefix-stability.row2660.test.ts`, 2/2). Not measured against
  a real prefix cache hit rate.
  Verification (row 1977): `apps/orvlet-cli/packages/core/test/elision-row1977.test.ts` (rules, protection,
  determinism, toggle, fall-through to clearing, and a replayed scripted coding-task suite comparing
  overflow-failure counts and readable results with elision on and off) and
  `apps/orvlet-cli/packages/bootstrap/test/v4-compaction-elision-row1977.test.ts` (real protocol agent,
  scripted model on an 8K window: a repeated read is collapsed by rule and no summary request is made).
  The provider's own result budget already shortens a single result to a few KB on small windows, so
  the trim rule matters on larger windows. Real-model suite (`tests/real-elision-suite-row1977.ts`,
  2026-11-02, Qwen3-8B): ten real Read outputs (160 lines each) replayed at an 8,192-token window;
  elision fired 15 times, but 8/10 prefixes were still over the window and readable results were 5
  with and 5 without elision (clearing ran after the trim). The live turn itself overflowed at
  18,903 tokens. The toggle is policy config, not a user setting.
- **Remove older turns / keep only the current turn** reuse the compaction pipeline (selection of
  whole rounds, persisted boundary, post-compaction reminders, read-state reset, hooks, timeline),
  with a locally written note instead of a model summary: "Earlier conversation (N messages) was
  removed to fit the context window without summarizing. The user's earlier requests were: …
  Tool results from that part are gone; read files again if you need them." A round is never
  split, so every kept tool call keeps its result.
- **Ask me** never blocks the turn. If the provider then rejects a request as too long, the
  existing reactive recovery still summarizes, because failing the turn would lose more.
- Manual `/compact` always summarizes, whatever the strategy. Reactive recovery after a provider
  overflow always summarizes.
- A provider overflow is recognized by its code or wording (`context_length_exceeded` and the
  other documented codes, vLLM, llama.cpp and LM Studio wordings). The Orvlet engine's own refusal
  counts too: HTTP 400 with the CoreFailure code `context_too_large` or the message "... tokens of
  this model's N-token context window, leaving no room for a response". Before this, the agent
  reported the engine's refusal as a generic rejected request and never tried reactive recovery.
  When there is not enough history to summarize (a single round), recovery cannot shrink the
  request and the turn ends with the context-overflow error.
- The compaction marker in the transcript names what happened: "Older turns removed to fit the
  context", "Earlier turns removed; only the current turn kept", or the ask notice. Clearing old
  tool results adds no transcript row; it is recorded as a `MicrocompactBoundary` session event. The strategy travels in the compaction timeline's `reason`
  (`strategy:<value>`) and is projected as the marker's optional `strategy` field; older clients
  ignore it and show the generic label.

Ownership and plumbing follow the threshold exactly: the settings service owns
`autoCompactStrategy` (absent or invalid reads as `summarize` without touching other settings);
it travels in the app-runtime preferences and runtime-materialization preferences, and
`workspace/updateCompactionPreferences` accepts `preferences.strategy` next to `thresholdPercent`
(each optional, at least one present). The runtime applies it at the next compaction check; an
admitted compaction finishes with the strategy it started with. Command admission order is
unchanged: pending commands are drained before these checks run, exactly as before.

Verification: `apps/orvlet-cli/packages/core/test/compaction-strategies.test.ts` drives a real
`AgentRuntime` turn loop with a scripted model over many tool rounds for each strategy
(clear keeps error results and the latest rounds and pairs every tool call with a result;
truncate/clear make no summary request and keep whole rounds; ask makes no compaction and shows
the notice; summarize is unchanged), and `tests/auto-compact-preferences.test.ts` covers the
setting, protocol validation and a live update of a resident runtime.

## Switching to a smaller model

When a task switches to a model (local or own-key) whose context cannot hold the current
context, the conversation is summarized with the model it was used with before the switch, before
the new model's first request (ledger row 1648; design idea from Claude Code 2.1.301, no code
copied). Nothing is truncated silently.

- Every applied switch (the model menu or `/model`, a submission or a guide that carries another
  model; not an execution-scoped model) records the model the context was built with. Several
  switches before the next turn keep the first one; switching back to it clears the record.
- When the next regular turn starts (after its `TurnStarted` event, before its first model
  request) the runtime estimates the context and compares it with the new model's limit: its
  window minus the output reserve and buffer, i.e. the automatic compaction threshold at 100%.
  When it fits, or the new model's window is unknown, nothing happens. When it does not fit and the
  previous model's window is larger, the runtime compacts with the previous model
  (`compactReason: model_downshift`, trigger `auto`, phase `pre_request`, so `PreCompact` hooks,
  the configured compaction model role and the compaction row with its size before and after work
  as for any automatic compaction). The new model then answers. If the summary still does not fit,
  or no larger previous model is available, the task's normal automatic compaction (with the new
  model) and reactive overflow handling apply, exactly as before. Automatic compaction turned off
  (`compact.enabled: false`) turns this off too.
- The desktop composer offers the choice before switching: when the task's reported context
  exceeds the chosen model's estimated limit, **Compact before switching to <model>?** shows both
  sizes; **Compact and switch** selects the model (the compaction then happens when the next
  message runs), **Keep current model** leaves the model unchanged. The runtime makes the real
  decision with its own estimate, so a borderline case can differ.
- The token estimate after: every finished compaction row in the transcript whose sizes are known
  reads "<status> · <before> → <after> tokens" (the runtime's estimates before and after the
  summary), so after **Compact and switch** the row made before the new model's first request shows
  both sizes (it runs inside that turn, so the row sits in the turn's "Worked for …" section). A generated task title never contains the summary's `<analysis>` block or other
  markup tags (a title reply that is only such a block falls back to the first message).
- Desktop verification: `tests/fixtures/model-switch-compact-real-app.row1648.mjs` (real Electron,
  isolated home, mock keychain, a loopback double with a 400K and a 30K model) asserts the dialog's
  before size and limit, Keep current model, Compact and switch, the summary made by the 100K model
  before the small model's request, and the compaction row's before → after sizes.
- Verification: `apps/orvlet-cli/packages/bootstrap/test/model-switch-context-fit-row1648.test.ts`
  (a real app and a scripted loopback provider with 131K, 65K and 8K models: a submission on the 8K
  model after a long conversation is preceded by one summary made by the 131K model and the 8K
  request carries the summary instead of the history; switching back or to the 65K model compacts
  nothing; after a model-menu switch the summary is made by the model used before it). Not run: two
  real installed local models of different sizes (owner-gated hardware run), the desktop dialog
  in a real Electron session beyond the isolated run below.

## Summary provenance (outside content)

A summary or local note produced from history that contains outside content added without the
user's authority (`specs/acp.md`, "External content": entries whose source is `external_content`,
or an earlier summary already marked) is marked `derivedFromExternalContent` on its runtime
history entry. Compaction persists that decision on the summary message as
`metadata.compactSummaryProvenance = { version: 1, derivedFromExternalContent: true | false }`;
both values are written, so a stored summary without the member is known to predate it.
Hydration (`agent/session-history-hydrator.ts`, `agent/compact-summary-provenance.ts`) restores the
entry mark from the stored value. For a summary without the member (stored by an earlier app),
hydration decides from the persisted session: tainted if any message stored before it is outside
content (a user message whose input presentation is `external_content` or
`external_content_steer`) or a tainted summary; clean only when its compaction boundary names a
last summarized message that is still stored and nothing tainted precedes the summary; tainted when
the boundary or that message is missing (fail closed). The mark only removes the summary from the
memory extraction agent's input (`specs/agent-memory.md`); the model's own context, the
transcript and every other consumer see the summary as before.

Migration and compatibility: no SQLite schema change. The member is an additive optional field of
the message row's existing JSON `data` (sealed like the rest of the row on an encrypted store).
An older app ignores it. Rolling back keeps the stored members; a newer app reading them again
trusts them. No existing row is rewritten or backfilled; legacy summaries are classified in memory
on every hydration.

## Attached file budget

Settings → Agent behavior → **Automatic compaction** has **Attached file budget (tokens per
message)**: empty (the default: attached text files are read as before, up to the Read limits) or a
whole number from 500 to 200,000. It bounds the text of files attached to one message:

- Each text attachment (a local text file or pasted text sent inline; not images, PDFs, video, or
  files already sent by path) gets an equal share of the budget
  (`floor(budget / number of text attachments)`), estimated at four characters a token like the
  compaction estimator.
- An attachment within its share is unchanged. A larger one is sliced by whole lines: the first
  lines up to 70% of its share and the last lines up to 30%, with one line between them:
  `[… lines A–B of <file> omitted to fit the attached-file budget (N tokens). Read the file with
  offset A and limit B−A+1 to see them. …]`. Its preview is marked truncated, so the transcript and
  the model both know the view is partial; the file itself is untouched and remains readable.
- It applies to new user messages and to messages queued or steered into a running turn; history
  already sent is not changed.
- Plumbing follows the threshold: the settings service owns `attachmentTokenBudget` (absent or
  invalid reads as off), `workspace/updateCompactionPreferences` accepts
  `preferences.attachmentTokenBudget` (a number, or `null` for off), and the runtime keeps it as
  `compact.attachmentTokenBudget`.

Verification: `apps/orvlet-cli/packages/core/test/attachment-budget.test.ts` (slicing boundaries,
equal shares, non-text attachments untouched, the marker's line numbers, and a real 2,000-line file
resolved as a message attachment through the runtime's attachment resolver with a budget) and
`tests/auto-compact-preferences.test.ts` (the setting, protocol validation including `null`, and a
live update of a resident runtime). Not covered: an end-to-end upload through the v4 attachment
transfer.

## Apple on-device catalog defaults

The built-in Apple on-device and content-tagging model entries use a 2,048-token response budget within their 8,192-token context window. This is Orvlet's conservative request policy, not a claim of a separate framework output limit. It leaves room for the input and tool transcript and matches the bounded compaction output reserve. The on-device entries expose only disabled reasoning because the helper reports no reasoning capability for them. Private Cloud Compute remains a separate disabled-by-default entry; these on-device overrides do not change its capabilities or access requirements.

## Summary behind the compaction marker (row 2422)

The line in the transcript that marks a finished compaction ("Context compressed · 18,020 → 1,240 tokens") now opens.
When the compaction produced a summary, the line ends with **Show summary**; clicking it (or pressing Enter on it)
shows the summary text that replaced the older messages in a region labelled "Compaction summary", and the line
changes to **Hide summary**. Nothing is sent anywhere; the text is already in the session.

- The finished lifecycle event carries `summaryText` (the summary without the `<analysis>`/`<summary>` wrapper, trimmed,
  cut to 20,000 characters with an ellipsis). It is stored on the timeline part (`summaryText`) so the marker keeps it
  after the session is reopened, and it appears on the v4 `timelineMarker` row (`marker.summaryText`).
- Only a successful compaction with non-blank text opens. Running, failed, skipped, cancelled, truncate, clear and ask
  markers have no summary and stay plain lines. A session compacted before this row has no `summaryText`, so its
  marker stays a plain line (limit; the summary message itself is unchanged and still feeds the model).
- The summary is shown as text, never interpreted as markup. The text is the same summary the model receives, so it
  may contain file names or snippets from the conversation; it is shown only to the local user.
- Code: `CompactSummaryPanel.tsx` and the compact marker in `ConversationRowView.tsx`
  (`packages/ui/src/v4`), `compact-active-commit.ts` / `compact-persistence.ts` (core),
  `product-projection-leaf-compact-goal-1.ts` and `transcript-hydration-compact.ts` (bootstrap).

Verification: `packages/ui/test/compactSummaryPanel.row2422.test.tsx` (when a marker opens, text not markup),
`apps/orvlet-cli/packages/bootstrap/test/v4-compaction-summary-marker.row2422.test.ts` (a real protocol agent: the
finished marker row carries the clean summary), `tests/fixtures/compaction-summary-marker-real-app.row2422.mjs` (the
source Electron app: `/compact`, open the marker, read the summary, close it, restart the app and open it again).
Not covered: the TUI transcript (its compaction line is unchanged).

## Apple downshift after mixed-agent history (row 3228)

The existing model-switch/compaction owner must carry the long conversation across an Engine to
Apple switch, including a switch made while Work offline is on. An 8,192-token Apple serving
window still has the truthful 5,120-token safe input threshold; a larger previous model does not
authorize a larger target context or output allowance.

For a text-only model downshift, the existing bounded summary reducer reads the complete selected
history as quoted records, including tool-call/result records. It offers no operational tools and
runs no MCP initialization. Its input budget is the previous model's real window, while its final
summary and preserved whole-round tail are budgeted for the receiving model. All selected source
records pass through the ordered reducer; no older history is silently omitted or shortened to
make the transition pass. Original persisted messages remain available under the same task identity.
Reasoning selections, permission modes, privacy/provenance handling and existing compaction hooks
retain their owners and behavior. Only the final successful compaction boundary commits.

If summary generation fails or is cancelled, history is unchanged and the pending previous-model
route is retained while the task still selects the same target and no newer switch has replaced it.
An explicit retry can therefore use that larger model again. Existing automatic attempt limits and
cancellation remain in force; recovery does not silently switch providers, clear history or invent
Apple availability, entitlements or a separate Apple memory reservation.

Verification must retain the original long mixed-history order: native Engine/Apple turns and a
fork, configured-provider delegation (scripted upstream), real installed Pi with scripted upstream
delegating actual native targets, return to Engine offline, then the actual Apple downshift. A
shorter or earlier offline turn is not evidence for this repair. The retained 6,490-token failure
and fresh reproductions remain adverse receipts until this transition itself is repaired.

Acceptance waits bind to the exact newly persisted user message and a later terminal assistant
response. A previous answer, an in-flight compaction message, or an unrelated task projection
cannot satisfy the submitted turn. The receiving-model downshift must have a completed boundary
before its acceptance assertion; a started operation is not completion.

## Hash-only ReadFileState persistence, post-compact fresh restore, and dynamic summary reserves (row 3320)

### Hash-only `ReadFileState` persistence and deterministic parallel replay

`AgentRuntime` owns the session's live `ReadFileStateMap` and passes the same instance to
`ToolExecutor`. Persisted tool-part metadata (`metadata.readFileState`) never writes full raw file
contents into SQLite. Instead, every new snapshot emitted by `Read`, `Write`, or `Edit` stores:

- `schemaVersion: 1` (unchanged; zero SQLite migration), `tool`, `path`, `isPartialView`,
  `readAtMs`, `revisionId`, `mtimeMs`, `sizeBytes`, optional `offset` / `limit`,
- `contentSha256`: lowercase hex SHA-256 of the live entry's `content` encoded as **UTF-16LE**
  (`Buffer.from(content, "utf16le")`) so lone UTF-16 surrogates remain collision-free and hash
  equality matches JS string equality,
- `contentLength`: UTF-16 code-unit length (`content.length`) for O(1) mismatch short-circuiting on
  write-time stale checks without relying on disk byte length,
- `snapshotIndex`: monotonic per-state sequence number assigned synchronously when updating live
  `ReadFileState`, so parallel `Read`/`Edit`/`Write` calls inside one assistant message replay in
  exact deterministic write order on resume or rewind.

Read calls returning `file_unchanged` never mutate live `ReadFileState` and never write a snapshot;
hydration skips legacy `file_unchanged` snapshots so the original view and timestamp remain
authoritative. Backward compatibility: legacy snapshots carrying raw `content` without
`contentSha256` are hashed into `contentSha256` and `contentLength` during parse/hydrate so no
legacy raw text is retained in RAM and no database migration is required. Write-time stale checks
(`Edit`, `Write`, multi-file changes, `NotebookEdit`, and `TurnFileWatcher`) compare raw `content`
when present on live entries and compare `contentLength` + UTF-16LE `contentSha256` on hash-only
hydrated entries.

Live lookup and memory bounds: `ReadFileState` helpers maintain an O(1) nested index
`Map<canonicalPath, Map<rangeKey, ReadFileStateEntry>>` (avoiding linear scans over large sessions)
and enforce a bounded LRU entry cap (`DEFAULT_READ_FILE_STATE_MAX_ENTRIES = 512`, configurable via
`createReadFileStateMap`) so long multi-hour sessions never grow `ReadFileState` unbounded in RAM.
`Edit` and `Write` updates clear superseded range entries for the same canonical path before
recording the new full-view entry.

### Post-compact live `ReadFileState` fresh restore and `MEMORY.md` refresh

During compaction commit (`compact-active-commit.ts` and `truncate` in `compact-local.ts`), instead
of unconditionally wiping `this.readFileState.clear()` or injecting cached in-memory file text:

1. Candidate selection takes recently accessed `Read`/`Write`/`Edit` entries (excluding preserved
   non-unchanged `Read` paths, `.git/`, the approved plan file, instruction sources, and
   `MEMORY.md`), bounded by the model window (`<= 16,384`: up to 2 ref-only entries with 0 inline
   tokens; `<= 32,768`: up to 3 files, 1,500 tokens/file, 3,000 total; larger windows: up to 5
   files, 5,000 tokens/file, 50,000 total).
2. Security and freshness checks run before any restored text reaches the model or live state:
   - Symlink-escape checks (`resolveFileLinkRefusal` + canonical `realpath` containment),
   - Deny-read, project `Read` deny, secret-file, and private-state checks evaluated against **all**
     path forms (`canonical realpath`, resolved path, and raw tool-input `requestedPath`), failing
     closed on rule load errors,
   - Local disk reads open the canonical leaf with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (refusing
     leaf symlinks, FIFOs/devices, deleted files, and binary files cleanly).
3. Oversized files (`> READ_MAX_FILE_SIZE_BYTES`) emit a file-reference note only and write no live
   `ReadFileState` entry. Files exceeding the per-file token limit (including ref-only `<= 16K`
   windows) emit a file-reference note and write an `isPartialView: true` entry so edits still
   require an explicit full `Read`. Files within budget inject fresh numbered content and write a
   live full-view `Read` entry (retaining `requestedPath` for future deny checks).
4. Only after compaction persistence commits, `replaceReadFileStateAfterCompact` clears the shared
   `ReadFileStateMap` in place and populates the restored entries in oldest-to-newest order, then
   re-reads `MEMORY.md` fresh from disk (with the same `O_NOFOLLOW` / symlink-escape guards) and
   seeds a `seededFromContext: true` entry when readable. If persistence fails or compaction is
   aborted, live `ReadFileState` remains untouched. Restored entries are live-only and never write
   tool-part metadata snapshots.

### Post-compact background task status re-announcement
Compaction queries the runtime's `RuntimeTaskRegistry` (`compact-task-status.ts`) for the active
`branchGeneration` and appends sanitized `task_status` system reminders for running background
subagents (`local_agent`), recently ended subagents (within 30 seconds), and running background
shells (`local_bash` with `isBackgrounded: true`), escaping control/invisible/markup characters and
preserving surrogate pairs on truncation so the model does not spawn duplicate background jobs.

### Dynamic summary output reserve
`getAutoCompactOutputReserveTokens` scales the output reserve above 262.5K context windows at 8% of
the context window (`AUTOCOMPACT_OUTPUT_RESERVE_CONTEXT_WINDOW_RATIO = 0.08`, floor 21,000 tokens)
and supports optional reasoning headroom (`AUTOCOMPACT_REASONING_HEADROOM_TOKENS = 4,000` on
windows `> 32,768` when reasoning is active), always capped by the model's `maxOutputTokens` and
`floor(contextWindow / 4)`. Existing 8K/16K/32K small-window caps and 128K/200K/256K default
thresholds (`21,000` reserve, `166,000` threshold on 200K) remain unchanged. Compaction summary
requests in `compact-active-model.ts` use this dynamic reserve instead of the legacy fixed
`20,000`-token ceiling while preserving bounded small-window reduction, extension compaction, and
partial (`--up-to`) compaction hooks.

### Failure semantics and verification (row 3320)
- Skip missing, deleted, binary, symlink-escaping, `O_NOFOLLOW`-rejected or denied files without
  failing compaction. Abort signals cancel compaction before commit.
- Disposable Electron checks the session database and WAL, stored hashes and absent deep content.
  After compaction, require a fresh full-view edit and refuse an oversized file edit without a new Read.
- With a scripted local provider, run a finite background shell across compaction. Inspect the first
  post-compact request for the same running task ID and the instruction to avoid a duplicate.
  Capture the actual summary output limit at 200K and 400K context and stop the task by ID.
- Verification: `apps/orvlet-cli/packages/core/test/readFileStateHashAndCompaction.row3320.test.ts`
  plus `small-context-compaction.test.ts`, `apple-fm-small-window-context.test.ts` and `compact-*.test.ts`.
