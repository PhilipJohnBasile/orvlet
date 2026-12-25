# Compaction on small context windows (ledger row 2580)

Related: `specs/model-context-compaction.md`. On small or provider-capped windows (8K-16K) the
automatic trigger is small, and the recent history kept after compaction used to be one whole
round regardless of its size. A kept round larger than the trigger made the very next evaluation
compact again.

## Behavior

- Automatic compaction keeps the most recent rounds whose estimated size fits in half of the
  trigger (`getCompactKeptTailBudget`), leaving the other half for the summary, system prompt and
  tool overhead. On windows of 16,384 tokens or less, active selection further bounds the kept tail
  by the available headroom after the system/meta prefix, target summary and post-compact reminders
  so post-compaction history lands well below the trigger. When even the newest round does not fit,
  none is kept and it is summarized. Manual compaction and non-small-window prompt-too-long retry
  selections are unchanged.
- Post-compact read-state reminders (`buildPostCompactReadStateReminderEntries`) scale down on
  windows of 16,384 tokens or less (at most 2 files, 120 tokens per file inline, 250 tokens total;
  larger files become one-line path references) so re-injected file contents do not immediately
  refill the compacted window.
- Compaction summary requests on windows of 16,384 tokens or less send no tools (`tools: []`), and
  reactive compaction passes the model's `autoCompactThreshold` so kept-tail budgets stay bounded.
  Bounded multi-pass summaries (`compact-bounded-summary.ts`) project media blocks to compact text
  placeholders rather than skipping bounded summarization on small windows.
- Automatic local microcompaction is enabled by default on windows of 16,384 tokens or less when
  `compact.microcompact.enabled` is unset and the compaction strategy is not `"ask"`, triggering at
  65% of the auto-compact threshold, keeping the 2 most recent tool results, clearing older failed
  tool results, and using a tighter elision cap (`maxOutputChars: 1400`, `keepEdgeChars: 350`).
- Minimal profile (`promptProfile: "minimal"`, auto-selected for windows of 8,192 tokens or less)
  reclaims fixed startup overhead by stripping JSON Schema noise (`$schema`, safe-integer maxima,
  defaults) and using crisp parameter hints in `minimalToolContract` (explicitly allowing short
  workspace-relative paths for `Read`/`Edit`/`Write` so small models do not mangle long absolute
  paths), using a concise `# Working method` core (`WORKING_METHOD_MINIMAL`), capping
  `AGENTS.md`/memory reminders (`700`/`350` chars), and omitting workspace instruction lines that
  reference unoffered tools such as `CodeMap`. When `Read` receives a missing absolute path whose
  trailing suffix matches an existing workspace file, `createMissingReadFileMessage` suggests the
  exact workspace path directly so small models recover in one step.
- Oversized small-window `Read` previews emit line-ranged structural outlines (`L64-L110: ## Section`)
  so the model can jump directly to a target section with `Read(file_path, offset, limit)` or `query`.
- Repeated failed `Read` calls targeting the same `file_path` normalize away `offset`, `limit`,
  `detail`, and `query` variations in the 3-strike failure breaker so parameter-tweaking retry loops
  still warn at 2 and disable tools at 3.
- Multi-pass bounded compaction on small windows (`<= 16,384`) deduplicates section notes and appends
  only missing-fact lines not already covered by the final narrative, avoiding redundant note bloat.
- Per-step output-token preflight (`resolveModelStepMaxOutputTokens`) estimates only wire-sent tool
  schemas (`estimateToolSchemaTokens`, excluding internal `outputSchema` and metadata) on
  unanchored steps, does not double-count tool schemas when anchored on `provider_usage`, optionally
  queries `Model.countInputTokens` (`POST /v1/token_count` on Apple Foundation Models) only on
  high-pressure (`>= 72%`) unanchored small-window steps, and clamps smoothly down to a small floor
  (`max(128, floor(contextWindow * 0.04))`) on windows of 16,384 tokens or less only when genuinely
  near the window limit instead of jumping back to the model's baseline output limit.
- The macOS Foundation Models bridge (`orvlet-foundation-models`) uses Apple's native
  `SystemLanguageModel.tokenCount(for:)` preflight (with an explicit framing reserve: 32 tokens with
  system instructions, 96 tokens without) before flushing HTTP 200 SSE headers, clamps
  `maximumResponseTokens` to the remaining window while honoring explicit smaller caller limits,
  returns HTTP 400 `context_length_exceeded` with exact token counts when the conversation overflows
  instead of dropping core tools, emits `finish_reason: "length"` when `maximumResponseTokens`
  truncates a reply (allowing `turn-output-token-continuation` to resume seamlessly while keeping
  `"stop"` on natural completion or repetition-guard stops), emits `usage` on streaming `tool_calls`
  when `stream_options.include_usage` is true, and exposes `POST /v1/token_count`.
- Repeat guard: after an automatic compaction the runtime remembers the resulting size. The next
  evaluation does not compact (`reason: recently_compacted`) until the history has grown by a
  quarter of the trigger (`getAutoCompactMinGrowthTokens`) beyond that size. Rewinding clears it.
- Composer context visibility: the hairline context usage bar (`ComposerContextUsageBar`) provides
  a popover on the context label showing per-category token breakdown (`System & prompt`, `Tool
  schemas`, `Instructions & memory`, `Conversation & tool output`), remaining headroom, auto-compact
  threshold, and prompt-cache hits, using only capability/usage data (zero provider/model name
  branches, preserving row 3224). `buildToolUsageDetail` measures only wire-sent tool fields
  (`name`, `description`, `inputSchema`) so internal `outputSchema` metadata never skews the
  context breakdown proportions. On `minimal` profile with `planEnabled`, write tools (`Edit`,
  `Write`, `HashlineEdit`) are omitted because Plan mode is read-only.
- The existing failure circuit breaker and rapid-refill breaker are unchanged.

## Verification

- `apps/orvlet-cli/packages/core/test/compact-small-window-row2580.test.ts` simulates a 12K window:
  the kept tail fits the budget, and an evaluation without growth does not compact.
- Unit tests verify 8K prefix-aware compaction headroom, bounded post-compact reminders, small-window
  auto-microcompact, output-token floor clamping, composer context breakdown modeling, and native
  bridge preflight.
- Live macOS 27 verification (`ORVLET_TEST_APPLE_EXTENDED_CONTEXT=1`) runs both bounded compaction
  (`extended-context-apple-live.test.ts`) and a 4-turn real-tool repository exploration benchmark
  (`apple-fm-multiturn-live.test.ts`) against the real on-device `orvlet-foundation-models` bridge.
