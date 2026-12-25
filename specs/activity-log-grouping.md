# Activity log grouping and orchestration summaries (ledger row 3216)

The conversation's activity log folds consecutive tool calls into expandable rows. Each row shows its
children with their inputs, status and output; a child that failed or was stopped is labelled, never
hidden.

- **Terminal** (existing): consecutive shell calls fold into one row. The summary counts the commands
  that ran; failed and stopped calls are reported separately and are not added to that count (row 3216
  correction).
- **Orchestration** (new): consecutive app-control calls (`app_list_tasks`, `app_create_task`,
  `app_start_task`, `app_delegate_task`, `app_message_task`, the worker actions, `app_interrupt_task`,
  `app_wait_task_idle`, `app_search_tasks`, and the other `app_*` actions listed in
  `packages/ui/src/v4/orchestrationGroups.ts`) fold into one **Orchestration** row. Its summary counts:
  - orchestration commands that happened,
  - messages and the distinct threads they addressed,
  - threads/workers/delegated tasks created or started.
  Failed and stopped calls appear as their own counts and are never counted as commands. A single
  orchestration call stays an ordinary tool row.

Code: `packages/ui/src/v4/orchestrationGroups.ts` (pure summary and grouping predicate),
`packages/ui/src/v4/conversationAssistantWorkItems.ts` (group construction and empty-stream filter),
`packages/ui/src/v4/assistantSummaryGroups.ts` (consecutive summary grouping and WeakMap category cache),
`packages/ui/src/v4/assistantSummaryStatistics.ts` (lexical path deduplication, statistics, icon priority, and change-file extraction),
`packages/ui/src/ToolCallBlocks/summaryGroupContext.ts` (`SummaryPreviewContext`, `SummaryIconOnlyContext`, `SummaryGroupBoundaryContext`),
`packages/ui/src/ToolCallBlocks/ToolSummaryRow.tsx` (`ToolSummaryRow` preview mode and `ConsecutiveSummaryGroup`),
`packages/ui/src/components/ai-elements/reasoning.tsx` (`SummaryPreviewContext` integration),
`packages/ui/src/ToolCallBlocks/renderers/orchestration-group.tsx` (the expandable row).

Verification: `packages/ui/test/orchestrationGroup.row3216.test.ts` and
`packages/ui/test/marathonThinkingSummaryGroup.wave4.test.tsx`.

## Marathon-thinking decluttering and consecutive summary groups (Wave 4A-3)

Long reasoning and coding loops alternate reasoning blocks with read/search, shell/REPL, session,
and file-write tool calls. Without cross-step folding, a 30-step trace expands into dozens of
individual timeline rows and flashes empty `<think>` shells while waiting for the first thought token.

### Empty streaming reasoning filter

- `buildAssistantWorkRenderItems` (`packages/ui/src/v4/conversationAssistantWorkItems.ts`) filters out
  streaming reasoning rows whose text has no non-whitespace characters
  (`row.state !== "streaming" || row.text.trim().length > 0`).
- Completed or interrupted reasoning rows continue to follow `isConversationReasoningRowVisible`
  (`specs/transcript-views.md`). Whitespace-only streaming reasoning shells never enter the work-item
  list, never flash in the timeline, and never shift the tail boundary row ID.

### Consecutive summary group folding (`assistantSummaryGroups.ts`)

- **Single owner and O(1) caches:** `ConversationProjectionStore` remains the sole owner of
  `rows.window` and its `{ history, tail }` partition (`specs/streaming-window-step.md`). Derived
  tool-row classifications (`summaryCategoryByRow`, `toolCallClassificationByRow`) and file-change
  summaries (`fileSummariesByRow`) are cached per immutable `ToolCallRow` object identity in
  `WeakMap`s so streaming tail updates never re-adapt or re-classify historical rows.
- **Eligible items:** `groupConsecutiveAssistantSummaries` and `foldConsecutiveSummaryGroups` fold
  runs of two or more consecutive summary-eligible items:
  - `reasoning` rows,
  - summary-eligible `toolCall` rows (`explore`, `run`, `change`, `session` categories), and
  - Orvlet's existing `exploreGroup`, `executeGroup`, and `changesGroup` render items.
- **Hard boundaries (never swallowed):** `assistantText`, `cuaGroup`, `orchestrationGroup`,
  `externalChildList`, `agentToolCall`, workflow tools (`packages/ui/src/lib/workflowToolNames.ts`),
  `pendingApproval` tool calls, policy-denied tool calls (`status === "error"` with
  `error.code === "denied"`, `reviewerDenial`, or `userDenied`), `subagent`, `timelineMarker`,
  and unclassified/interactive tools (`todo`, `ask-user-question`, `skill`, `plan-guidance`, etc.)
  always terminate any preceding summary group and render on their own.
- **Singleton preservation:** A single summary-eligible item with no adjacent eligible sibling stays
  unfolded (`isSummaryGroup === false`) so standalone reasoning blocks and single tool groups render
  without an extra disclosure layer.
- **Statistics and path deduplication:** `computeAssistantSummaryStatistics` and
  `formatAssistantSummaryStatistics` report concise English counts combining reasoning, exploration,
  commands/session operations, lexically deduplicated changed file paths (handling POSIX, Windows,
  UNC, `.` and `..` segments without touching the filesystem), and any non-denied failed tool steps
  so failures are never hidden.

### Compact rendering and `SummaryPreviewContext`

- **`ConsecutiveSummaryGroup` (`ToolSummaryRow.tsx`):** Owns only its local disclosure state
  (`open`). Structural closure derives from `SummaryGroupBoundaryContext`
  (`taskRunning && tailRowId === lastRowId`, with optional explicit override):
  - While collapsed and structurally running, it renders one rolling single-line preview of the
    active or latest step via `QueuedSummaryContent` inside a non-interactive `inert` container with
    `SummaryPreviewContext` enabled, avoiding layout thrash across rapid step transitions.
  - Once structurally closed (or while expanded), it renders a compact statistics header with a
    representative icon (via `SummaryIconOnlyContext`, falling back to `BrainIcon`) and toggles an
    expandable vertical-rail scroll region (`useBottomFollowingScroll`) inside the shared
    `CollapsibleContent` (preserving the Radix CSS-var reset barrier).
  - Keyboard `Enter` and `Space` toggle expansion and keep `aria-expanded`, `aria-controls`, and
    `aria-label` synchronized.
- **`SummaryPreviewContext` (`summaryGroupContext.ts`, re-exported from `reasoning.tsx` and
  `ToolSummaryRow.tsx`):**
  - Inside `ToolSummaryRow`, preview mode omits interactive trigger/button chrome and chevron icons
    and applies static shimmer text (`animated-gradient-text animated-gradient-text-subtle`) to the
    kind label.
  - Inside `Reasoning` / `ReasoningTrigger`, preview mode forces the collapsible closed, suppresses
    the interactive `CollapsibleTrigger` and chevron chrome, disables nested `QueuedSummaryContent`
    re-animation, and applies static shimmer text while preserving `resolveReasoningBoldLead`
    (`specs/reasoning-teaser.md`), plain-text `whitespace-pre-wrap` expanded `ReasoningContent`,
    ResizeObserver React #185 guards, and the 300ms delayed unmount on close.
