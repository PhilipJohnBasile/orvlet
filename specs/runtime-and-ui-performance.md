# Runtime and UI performance

## Goal

Keep Orvlet's local-first desktop workbench responsive under concurrent sessions, rapid streaming bursts, long multi-thousand-row transcripts, and pull-request triage without altering local-first ownership boundaries, workspace-identity isolation (`workspaceIdentity?.trim() || workspacePath`), owner/lease routing, stale-run defenses, tool approvals, or runtime `CommandInbox` ordering.

This specification defines five coordinated performance and responsiveness contracts:

1. **Local Host SQLite commit batching and contention reduction** for `tasks-index.sqlite` burst writes.
2. **Focus-ranked snapshot coalescing** across Local Host and renderer conversation subscriptions.
3. **O(1) long-thread indexing** for delta application, transcript projections, turn/prompt jumping, find-match lookup, quote-anchor resolution, and tool-call pairing.
4. **Optimistic pull-request actions with debounced hover prefetch** across PR lists, badges, detail panels, and watch controls.
5. **Isolated composer-footer and question-card memoization** preventing high-frequency keystrokes and streaming deltas from re-rendering unrelated footer controls or open prompt/question cards.

## Ownership and boundaries

- **Local Host SQLite persistence (`packages/services/src/session/`)**:
  - `TaskIndexRepo` (`packages/services/src/session/taskIndexRepo.ts`) remains the single owner of its `tasks-index.sqlite` connection.
  - `SqliteWriteBatcher` (`packages/services/src/session/tasksDatabase/writeBatcher.ts`) owns the bounded write queue, fixed-deadline timer, atomic `BEGIN IMMEDIATE ... COMMIT` batch transaction, transient `SQLITE_BUSY` retry backoff, error isolation, and read-after-write/shutdown flush barriers.
  - Main still owns native windows/processes, never task or session state.
- **Snapshot coalescing (`packages/client/src/conversation/`, `packages/services/src/orvlet-agent/`, `packages/desktop/src/host/`)**:
  - `FocusRankedSnapshotCoalescer` (`packages/client/src/conversation/focusRankedSnapshotCoalescer.ts`) owns per-topic focus-tier scheduling and contiguous delta/snapshot coalescing inside `SessionDataLayer` (`packages/client/src/conversation/SessionDataLayer.ts`).
  - `SessionPane` (`packages/ui/src/v4/SessionPane.tsx`) reports its pane focus and document visibility state to `SessionDataLayer`; `ConversationProjectionStore` remains the sole owner of sequence/epoch validation and recovery.
  - On the Local Host push side, `createBackgroundSessionEventCoalescer` (`packages/services/src/orvlet-agent/orvletSessionEventCoalescer.ts`) uses O(1) keyed coalescing, and `createWindowHostControllerProjection` (`packages/desktop/src/host/windowHostControllerProjection.ts`) coalesces rapid background task-overlay publishes while immediately flushing focused/critical transitions.
- **Long-thread indexing (`packages/shared/src/orvlet-protocol-v4/`, `packages/ui/src/v4/`)**:
  - `applyConversationDeltas` (`packages/shared/src/orvlet-protocol-v4/apply.ts`) owns immutable row-window delta application backed by an O(1) cached `rowId -> index` map and interior-mutation generation counter (`getConversationRowWindowInteriorGeneration`) per immutable row array.
  - `threadRowIndex.ts` (`packages/ui/src/v4/threadRowIndex.ts`), `threadRenderUnitIndex.ts` (`packages/ui/src/v4/threadRenderUnitIndex.ts`), and `versionedCollections.ts` (`packages/ui/src/v4/versionedCollections.ts`) own the amortized O(1) versioned incremental index over `ConversationRow[]` and `ConversationTurnRenderUnit[]` consumed by `transcriptViews.ts`, `SessionPane.tsx`, `ConversationTimeline.tsx`, `conversationTurnWorkSegments.ts`, `workflowRunCardJoin.ts`, and `ConversationRowView.tsx`.
  - `conversationFindIndex.ts` (`packages/ui/src/v4/conversationFindIndex.ts`) owns its O(1) `firstMatchByRow` lookup map alongside match list construction.
  - Find in conversation indexes user prompts, assistant replies and tool calls. A tool call contributes the masked content available to its card in the loaded snapshot row: the tool name, the string and number values of its arguments (`input`; the raw input text when the input is not an object), its result text (`output.text`, which is already the bounded head and tail the card shows) and, for a failed call, its error message. Secrets are masked exactly as the card masks them (`projectToolCallNodeForDisplay`, `ToolCallBlocks/secretMasking.ts`) before anything is indexed, so a masked value never matches even after the user reveals it in the card. Find never loads more: the full output behind `output.truncated.ref`, the live `outputPreview`, display payloads such as images and media, and subagent transcripts are not indexed. Bounds per call: arguments `TOOL_CALL_FIND_INPUT_MAX_CHARS` (2,000), result and error `TOOL_CALL_FIND_OUTPUT_MAX_CHARS` (4,000), each value masked in full before truncation. If masking would exceed 32,768 characters for an argument set, raw argument text, output or error, index only the tool name. Argument traversal shares a 200-value, 32,768-character budget across nested branches and stops after six levels. Empty queries count rows without reading their text. For cold histories, Find reports that it is searching and yields to input between batches of masked tool projections. Closing Find cancels the work unless a separate search jump still needs it. Navigation uses the current query and snapshot. While older history is being masked or running rows change, keep ready matches, retain the selected occurrence by row identity and keep its disclosure and excerpt mounted. Include the selected row synchronously even when other rows are pending. Receiving the updated match number from the parent preserves this identity through further prepends. Report searching only while waiting for the first available result. The text is cached per immutable row object. A highlight pass scans each mounted card once per query, even for repeated hits. Matches within a turn follow the turn's row order.
  - Each tool-call match carries its `toolCallId`. Highlighting looks inside the card (`[data-tool-call-id]`) when it is mounted, otherwise inside the row. When the active match is a tool call and its occurrence is not visible, `useConversationTimelineFind` sends reveal requests (`requestConversationFindReveal({ rowId, toolCallId })`, `conversationFindHighlightDom.ts`), at most three per match, one step per pass: the work segment in `ConversationTurnGroup.tsx` that holds a collapsed row opens; a group card (Explore, Execute, Changes, Orchestration, computer use) that holds the call opens; the tool card itself (`ToolLayout`) opens its details. After each handled request the highlight pass runs again and scrolls the hit into view. Find opens only the current timeline's matching disclosures. Leaving the result or closing Find restores their prior state without writing a user preference. A user's own toggle takes precedence. Filenames on Read buttons can be highlighted without triggering the buttons. A card that cannot show the indexed occurrence presents a temporary excerpt beside the card with up to 72 characters of context on each side, from the same masked text. Closing Find removes that excerpt. A match never reveals a secret or fetches an omitted file. A section that is not mounted yet (virtualized) is asked again after it mounts. Tests: `packages/ui/test/conversationFindToolCalls.conversationLoop.test.tsx` (indexing, masking, bounds, reveal steps) and `packages/ui/test/toolLayoutFindReveal.test.tsx` (cards and group cards opening).
- **PR hover prefetch and optimistic actions (`packages/ui/src/git-action-menu/`, `packages/ui/src/git-graph/`, `packages/ui/src/settings/`, `packages/ui/src/pull-request-watch/`)**:
  - `pullRequestPrefetchCache.ts` (`packages/ui/src/git-action-menu/pullRequestPrefetchCache.ts`) owns bounded LRU+TTL read-only prefetch caching, in-flight request deduplication, hover debounce scheduling, cancellation, and offline-mode suppression.
  - `optimisticPullRequestAction.ts` (`packages/ui/src/git-action-menu/optimisticPullRequestAction.ts`) owns deterministic optimistic state application, pending tracking, server reconciliation, and rollback with inline English errors.
  - All GitHub/forge operations continue through `IGitService` / `IPullRequestWatchService` hooks; UI never imports repository implementations or bypasses offline mode.
- **Composer and question-card memoization (`packages/ui/src/v4/`)**:
  - `composerFolderScopeTextStore.ts` (`packages/ui/src/v4/composer/composerFolderScopeTextStore.ts`) isolates high-frequency draft text updates needed by `V4ComposerFolderScope` from the memoized composer options popover and model controls.
  - `ConversationComposer.tsx`, `V4ComposerToolbar.tsx`, `ComposerContextUsageBar.tsx`, `InlineComposerPromptHost.tsx`, `AsyncQuestionCard.tsx`, `V4UserInputDialog.tsx`, and `V4InteractionDialogs.tsx` own strict `React.memo` boundaries and stable callback references.

## 1. Local Host SQLite commit batching and contention reduction

### Backpressure and batching bounds

- **Batch window:** `maxDelayMs = 16` ms fixed deadline from the first queued write in an empty queue (never extended on subsequent pushes, preventing write starvation under continuous bursts).
- **Process lifetime:** A queued write and its bounded contention retries keep Node alive until the
  write settles. An empty queue holds no batching timer.
- **Batch size cap:** `maxBatchSize = 32` queued write operations. Reaching `maxBatchSize` triggers an immediate synchronous atomic flush.
- **Eligible bursty writes:** `syncTaskMeta`, `applyAgentPatch`, `seedTaskMetaIfMissing`, and `noteUserMessage` execute through the write batcher inside a single `BEGIN IMMEDIATE ... COMMIT` transaction per flushed batch.
- **Causal ordering:** Operations execute strictly in FIFO admission order within the repository batch queue; per-task and cross-task causal order is preserved because every operation sees writes committed by earlier operations inside the same SQLite transaction.

### Immediate flush boundaries (durability and visibility)

The batcher MUST flush immediately (zero batch delay) whenever any of the following occur:

1. **Terminal turn boundary:** `syncTaskMeta` or `applyAgentPatch` writes a terminal task status (`completed`, `error`, or `stopped`).
2. **Approval or question prompt:** `syncTaskMeta` carries a `pendingInteraction` (permission request, user input question, or plan approval).
3. **Error transition:** `syncTaskMeta` or `applyAgentPatch` records a non-empty `lastError`.
4. **Read-after-write barrier:** Every `TaskIndexRepo` read method (`getTaskMeta`, `listTaskMetas`, `listDeletedTaskIds`, `listSessionsByAutomation`, `queryTaskList`, `searchSessions`, `getTaskReadReceipt`, `listHistoryPurgePending`, `listTaskAnnotations`, `getTaskProviderAccount`, `queryGroupedTaskView`, `queryGroupedTaskViewStructure`, `hasGroupedWorkspaceBootstrapRun`, `listProjectMirrorTaskGroups`, `getCrossSessionMessagePolicy`, `isLiveCrossSessionMessageRoute`, `isLiveCrossSessionTask`, `listCrossSessionMessages`, `countUnreadCrossSessionMessages`) and every immediate structural transaction (`syncTaskMetaAtGroupedTop`, `updateTaskState`, `deleteArchivedTask`, `clearTaskUnreadIfMatches`, `setTaskReadReceipt`, `noteVisibleResult`, `completeAppControlWorker`, `recordAppControlWorkerGate`, `markHistoryPurged`, `clearTaskCompleted`, `moveTaskWorkspace`, `moveTasksWorkspace`, `archiveStaleTasks`, `setChapterPin`, `setTaskProviderAccount`, `addSuggestedTask`, `closeSuggestedTask`, task-group mutations, cross-session message writes) drains pending batched writes before touching SQLite.
5. **Explicit flush and shutdown:** `TaskIndexRepo.flush()` flushes and resolves only after the batch commits. `TaskIndexRepo.close()` drains any pending batch synchronously before closing the SQLite handle so no acknowledged or queued state is lost on Local Host shutdown.

### Contention handling and error isolation

- **SQLite busy handling:** Transient `SQLITE_BUSY` / `SQLITE_LOCKED` failures (SQLite primary error code `5` or `6`, or `database is locked`/`database is busy` message) on `BEGIN IMMEDIATE` or `COMMIT` retry with bounded short backoff (up to 5 retries, 2 ms / 4 ms / 8 ms / 16 ms / 24 ms — bounded total wait under 60 ms on top of SQLite's `busy_timeout`) without blocking callers with unbounded loops.
- **Error isolation:** If a multi-operation batch throws a non-busy domain error inside the batch transaction, the batch transaction rolls back cleanly and each operation in that batch replays individually in FIFO order inside its own `BEGIN IMMEDIATE ... COMMIT` transaction so only the failing caller's promise rejects while all valid sibling operations commit cleanly.
- **No synchronous filesystem I/O regressions:** Directory creation remains asynchronous inside `ensureReady()`; batching uses only the existing `node:sqlite` (`DatabaseSync`, WAL mode, `PRAGMA synchronous = NORMAL`, `PRAGMA secure_delete = ON`) loaded via `createRequire`.

## 2. Focus-ranked snapshot coalescing

### Focus tiers and cadences

Each subscribed conversation topic in `SessionDataLayer` has an explicit focus rank combined with window visibility:

| Tier | Condition | Coalesce cadence |
| --- | --- | --- |
| `focused` | Active focused pane in a visible window (default when unspecified) | `0 ms` (immediate synchronous dispatch) |
| `visible-unfocused` | Mounted pane that is not focused while the window is visible | `50 ms` fixed window |
| `background` | Keep-warm (`refCount === 0`) session, hidden pane, or hidden window (`visibilityState === "hidden"`) | `250 ms` fixed window |

### Coalescing, monotonicity, and critical-edge bypass

- **Strict sequence monotonicity:**
  - Consecutive `deltas` frames for the same `(topic, subscriptionId)` where `next.fromSeq === pending.toSeq` coalesce into a single merged delta frame with `fromSeq = pending.fromSeq`, `toSeq = next.toSeq`, `sentAt = next.sentAt`, and deltas collapsed through the protocol's canonical `coalesceConversationDeltas` (`packages/shared/src/orvlet-protocol-v4/coalesce.ts`), preserving bit-for-bit identical projection semantics and zero false sequence gaps in `ConversationProjectionStore`.
  - A newer `snapshot` frame supersedes any queued earlier `snapshot` or `deltas` frame for the same topic and `subscriptionId`.
  - If `subscriptionId` or `fromSeq !== pending.toSeq` changes (or a snapshot precedes deltas), the pending frame flushes immediately before handling the new frame so `ConversationProjectionStore` processes recovery, gap, and epoch transitions identically to uncoalesced transport.
- **Immediate critical-edge flush (never delayed or dropped):** Any frame matching any of the following flushes any queued prior frame and dispatches immediately regardless of focus tier:
  - `deliveryKind === "initial"` or `deliveryKind === "recovery"`
  - `payload.kind === "snapshot"` when `pendingInteractions.length > 0`, `control.lastError` is non-empty, `interruption !== null`, or `control.phase` is terminal (`completedSuccess`, `completedInterrupted`, `error`)
  - `payload.kind === "deltas"` containing:
    - `op === "row.removed"` (rewind/branch truncation)
    - `op === "state.updated"` carrying `patch.pendingInteractions`, `patch.interruption`, a non-null `patch.control.lastError`, or a terminal `patch.control.phase` (`completedSuccess`, `completedInterrupted`, `error`)
    - `op === "row.upserted"` or `op === "row.appended"` where `row.kind === "toolCall"` and (`row.status === "error"`, `row.status === "pendingApproval"`, or `row.toolName === "AskUserQuestionAsync"`), or `row.kind === "assistantText"` with `row.state === "interrupted"`
- **Focus promotion flush:** When a topic transitions to `focused` (or a window becomes visible and the topic is focused), any buffered frame for that topic flushes immediately so switching tabs or panes never displays stale state.
- **Host-side coalescing:**
  - `createBackgroundSessionEventCoalescer` indexes pending coalescible events by key in a `Map<string, PendingBackgroundSessionEvent>` (O(1) lookup instead of linear array scan) while preserving insertion order and immediate flush on terminal/interaction/tool-result events.
  - `WindowHostControllerProjection` accepts optional focus tracking (`setFocusedTask`) and coalesces rapid non-critical background `replaceSourceSessionOverlays` bursts while flushing immediately for the focused task, removals, terminal status transitions, pending interactions, or errors.

## 3. O(1) long-thread indexing

### Invariants

- **Immutable delta application (`applyConversationDeltas`):**
  - Maintains a `WeakMap<readonly ConversationRow[], Map<number, number>>` mapping each immutable row window to its `rowId -> arrayIndex` map, plus a zero-retention `WeakMap<readonly ConversationRow[], number>` (`getConversationRowWindowInteriorGeneration`) bumped whenever an interior row (`< length - 1`) is mutated or rows are removed, and preserved across tail appends and tail updates.
  - Applies a batch of deltas with at most one shallow window copy per batch and O(1) `rowId` lookup for `row.upserted` and `row.delta` (streaming token updates) instead of O(N) `findIndex` + copy per delta.
  - Output snapshot is semantically identical to single-delta application, including sorted `rowId` ordering on out-of-order inserts and `row.removed` truncation.
- **Maintained thread row & unit index (`packages/ui/src/v4/threadRowIndex.ts`, `packages/ui/src/v4/versionedCollections.ts`):**
  - Backed by persistent/versioned tip-appended `ReadonlyMap` / `ReadonlySet` lineage stores (`VersionedMapStore` / `VersionedSetStore`) plus `WeakMap` memoization (exact array cache and `rows[0]` / `units[0]` predecessor lookup), so unchanged row/unit arrays reuse index structures in O(1) and streaming appends or tail replacements advance in **amortized O(1)** without cloning entire prior `Map`/`Set` instances or rescanning prior rows/turns.
  - Historical `ThreadRowIndex` / `ThreadRenderUnitIndex` snapshots remain strictly immutable at their capture version (`version`), and branching or prefix mutation, truncation, rewind, or session reset explicitly falls back to a clean full rebuild.
  - Exposes O(1) lookup maps:
    - `rowIndexById: ReadonlyMap<number, number>` (`rowId -> index in rows`)
    - `rowIndexByEntityId: ReadonlyMap<string, number>` (`entityId -> index in rows`)
    - `rowIndexByToolCallId: ReadonlyMap<string, number>` (`toolCallId -> index in rows`)
    - `rowIndexBySourceCommandId: ReadonlyMap<string, number>` (`sourceCommandId -> index in rows`)
    - `unitIndexByRowId: ReadonlyMap<number, number>` (`rowId -> index in renderUnits`)
    - `unitIndexByTurnId: ReadonlyMap<string, number>` (`turnId -> index in renderUnits`)
    - `promptQueryRowIds: ReadonlySet<number>` and `promptQueryIndexByRowId: ReadonlyMap<number, number>`
    - `lastAssistantTextRowIdByTurn: ReadonlyMap<string, number>`
  - Provides O(1) helpers: `getRowById`, `getRowByToolCallId`, `getUnitIndexForRowId`, `resolveQuoteAnchor`, and `resolvePromptJumpTargetFromIndex`.
- **Linear scan eliminations:**
  - `transcriptViews.ts` and `SessionPane.tsx` (`createTranscriptViewRowsFilter`) thread the prior `ThreadRowIndex` across renders and use the maintained `lastAssistantTextRowIdByTurn` map instead of rebuilding/rescanning all rows on every streaming commit.
  - `ConversationTimeline.tsx` threads the prior `ThreadRenderUnitIndex` into `getThreadRenderUnitIndex` and resolves `turnNavigatorQueryRowIds`, prompt jumps (`handlePromptJump`), and quote-anchor jumps (`scrollToQuery`) in O(1) via `ThreadRowIndex`.
  - `conversationFindIndex.ts` maintains `firstMatchByRow: ReadonlyMap<string, number>` so `findConversationMatchIndexByKey` executes in O(1).
  - `conversationTurnWorkSegments.ts`, `workflowRunCardJoin.ts`, and `ConversationRowView.tsx` replace `.find()` / `.findIndex()` loops inside per-row/per-item iteration with O(1) `Map` lookups.
  - `ConversationProjectionStore.hasAcceptedInputProjection` checks `sourceCommandId` via an O(1) cached `Set<string>` per immutable `rows.window` instead of scanning all rows on every frame.

## 4. Optimistic pull-request actions with hover prefetch

### Hover prefetch rules

- **Debounce and cancellation:** Hovering or focusing a PR row or PR status badge starts a `150 ms` debounce timer. Leaving (`onMouseLeave` / `onBlur`) or unmounting before `150 ms` cancels the timer and issues zero service requests.
- **Deduplication and bounded TTL cache:**
  - Cache capacity is bounded at `64` entries with LRU eviction and a `30_000 ms` TTL.
  - Concurrent prefetch requests for the same key share a single in-flight Promise (`inFlight` map).
  - Read-only only: prefetch invokes only read methods (`getPullRequest`, `getPullRequestByNumber`, `getPullRequestChecks`, `getPullRequestReviewFiles`, `forgeGetPullRequest`); it NEVER triggers any mutation.
  - **Offline mode:** When `offlineMode === true` (from settings), hover prefetch is strictly a no-op and never schedules or issues network calls.
  - Opening a prefetched PR detail panel or status menu consumes fresh cached summary/checks immediately without duplicate fetches.
- **Surfaces:** `CrossProjectPullRequestsSection`, `GitPullRequestsPane`, `PullRequestStatusMenu`, and `ForgePullRequestPanel`.

### Optimistic action and deterministic rollback rules

- **Covered reversible/fast actions:**
  - Draft/ready toggle (`markPullRequestReady` / `markPullRequestDraft`) in `GitPanePullRequest` and `PullRequestFollowUpBar`.
  - Label add/remove, description task-list checkbox toggle, review-thread resolve/reopen, and comment reply feedback in `PullRequestEngagementPanel`.
  - Review file viewed toggle (`setFileViewed`) in `GitPullRequestsPane`.
  - Watch toggle and reaction/auto-merge/auto-archive preference toggles in `PullRequestWatchControls`.
  - Reopen / resolve-discussion / allow-collaboration toggles in `ForgePullRequestPanel`.
- **Lifecycle:**
  1. Capture exact pre-mutation state snapshot before invoking the service call.
  2. Immediately apply the optimistic state update and mark the action pending (`data-optimistic-pending="true"`, accessible pending label/status).
  3. On service success: reconcile with server result (or confirmed optimistic value), clear pending state, and clear any prior error for that action.
  4. On service failure: deterministically roll back to the exact pre-mutation snapshot (preserving any unrelated concurrent confirmed updates), clear pending state, and display a concise inline English error message (`role="alert"`) next to the control.

## 5. Isolated composer-footer and question-card memoization

### Isolation invariants

- **Draft text isolation:** Typing in `ConversationComposer` updates draft `text` and submit-readiness (`canSend`), which MUST NOT invalidate the `useMemo` outputs or props of `V4ComposerOptions`, `V4ComposerModelControls`, `V4ComposerModeSwitch`, or `ComposerContextUsageBar`.
  - `V4ComposerFolderScope` subscribes to draft text changes through a lightweight per-composer subscription store (`composerFolderScopeTextStore.ts`) rather than receiving `text` through `composerOptionsControlsNode`.
  - Static empty-array fallbacks (`EMPTY_BACKGROUND_WORKS`, `EMPTY_STRING_ARRAY`) replace inline `[]` literals, and footer/context-usage callbacks (`onServiceTierSelectionChange`, `onCompact`, `onSwitchToLargerWindow`, `onToggleWithholdAllTools`, `onEnableInlinePcc`) are stabilized with `useCallback` / refs.
- **Question-card and approval-card isolation:**
  - `AsyncQuestionCard`, `V4UserInputDialog`, `InlineClarifyCard`, `InlineSecretCard`, and `V4InteractionDialogs` are wrapped in `React.memo`.
  - `V4InteractionDialogs` uses a focused prop comparator that ignores snapshot churn caused purely by streaming text/row deltas when `pendingInteractions`, `sessionId`, `workspacePath`, `workspaceIdentity`, `remoteSessionId`, `provider`, `externalAgent`, and `usage.contextWindow` are unchanged, and binds response handlers via stable callbacks/refs.
  - `SessionPane` memoizes `toolbarExtraAction`, `nextPromptGhost`, and diagnostic pin handlers passed into `ConversationComposer` so streaming updates do not force composer footer re-renders.

## 6. CLI inspection and subagent projection

- The CLI storage adapter opens existing inspection databases with SQLite's read-only open flag. Inspection skips parent-directory creation, migrations and task writer guard installation. Session listing, lookup, transcript and subagent inspection, permission rule testing and audit reads use this mode. An absent store keeps the command's empty or missing-session result. A database that requires a schema migration reports that requirement without changing the user's data. Commands that mutate sessions and interactive runtimes retain writable startup and own migration.
- ProductProjection owns the derived subagent index. An unchanged summary or update to one indexed row examines only that row and the prior summary for its child. Running order is descending start time with descending child ID as the tie-breaker. Child order follows first timeline appearance. Multiple rows for a child use the latest timeline row. Rewind, ambiguous row identity or a replacement cold seed may reconcile from rows. Pending interactions and background work can refresh statuses without changing their order.
- The hot path performs amortized constant work for summary-neutral row updates regardless of history length. A changed protocol snapshot still emits complete immutable arrays, so materializing an array whose membership or entries changed takes time proportional to its output.

## Verification matrix

| Deliverable | Automated behavioral tests |
| --- | --- |
| SQLite commit batching & contention | `packages/services/test/taskIndexWriteBatcher.wave3a.test.ts` + existing `taskIndex*.test.ts` |
| Focus-ranked snapshot coalescing | `packages/ui/test/focusRankedSnapshotCoalescer.wave3a.test.ts` |
| O(1) long-thread indexing | `packages/ui/test/longThreadIndexing.wave3a.test.ts` + `packages/ui/test/timelineRenderStability.test.ts` |
| Optimistic PR actions & hover prefetch | `packages/ui/test/pullRequestOptimisticPrefetch.wave3a.test.tsx` + existing PR tests |
| Composer-footer & question-card memoization | `packages/ui/test/composerQuestionMemoization.wave3a.test.tsx` + `packages/ui/test/asyncQuestionCard.test.tsx` |
| Read-only CLI inspection and writable startup | `apps/orvlet-cli/packages/bootstrap/test/session-readonly-startup.test.ts` and `session-catalog-row1774.test.ts` |
| Indexed subagent projection and 512-row steady updates | `apps/orvlet-cli/packages/bootstrap/test/subagent-projection-scaling.test.ts` |
| Repository gates | `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm spec:lint`, `node scripts/check-workspace-freshness.mjs` |

Real Electron multi-window live IPC, live remote provider streaming, and live GitHub/offline OS-network runs are outside headless unit test execution and are reported separately.
