# Composer, Thread, and Sidebar Ergonomics

This specification covers Orvlet's inline external-agent MCP OAuth sign-in from timeline warnings, unified auxiliary-thread viewing with ask-first side-chat `@`-references, and the composer, reading, scheduled-task, and sidebar ergonomics bundle.

## Scope & Boundaries

- Orvlet is a standalone, local-first desktop workbench (`specs/standalone-desktop.md`). None of the features below add telemetry, hosted-service dependencies, fabricated authentication, or hidden network retries.
- External-agent adapter drivers (`cursor-local-driver.ts`, `opencode-external-agent.ts`, `antigravity*`) are out of scope for this surface; external-agent MCP auth warnings are detected purely from timeline row content and handled through shared helpers and services.
- Workspace identity is always `workspaceIdentity?.trim() || workspacePath`. No feature merges local and remote state merely because filesystem paths match.

## 1. Inline External-Agent MCP OAuth Sign-In From Timeline Warnings

External agents (Claude Code, Codex, ACP-backed agents) can emit MCP authentication warnings or tool errors containing a server name and an authorization URL or sign-in prompt directly in the conversation timeline.

### Detection and URL Validation (`@orvlet/shared/external-mcp-signin`)

- `detectExternalMcpSignInPrompt(input)` inspects timeline warning/error text and optional structured metadata (`toolName`, `error.code`, `error.message`, `output`, `text`) for MCP authentication requests.
- Detected prompt fields: `serverName` (bounded, sanitized display label), `authUrl` (optional validated URL), `agentKind` (`"claude-code" | "codex" | "acp" | "generic"`), `reason` (short human-readable summary), and `fingerprint` (stable key for deduplicating status per row/attempt).
- **Strict URL validation** (`validateExternalMcpSignInUrl(rawUrl)`):
  - Accepts only `https://` URLs with a non-empty hostname, OR explicit loopback `http://` URLs whose hostname is strictly `127.0.0.1`, `localhost`, or `[::1]` (with optional port).
  - Rejects all other schemes (`javascript:`, `data:`, `file:`, `ftp:`, custom schemes), non-loopback `http://` URLs, URLs embedding `username`/`password` credentials, control characters, and URLs exceeding 2048 characters.
  - When a warning names an MCP server without a valid URL (for example, "MCP server 'linear' requires authentication"), detection still produces a server-scoped sign-in prompt with `authUrl: undefined` so the user can initiate an Orvlet-managed OAuth sign-in flow or open Settings → MCP.

### Sign-In Service & Consent Boundary (`@orvlet/services/credential/externalMcpSignIn`)

- `createExternalMcpSignInController({ openExternal, startManagedSignIn?, checkManagedCredential?, logger? })` owns the per-attempt sign-in state machine: `idle` → `pending` → `completed` | `error` | `cancelled`.
- **Never fabricates or stores external-agent credentials.**
  - When a validated `authUrl` is present, sign-in opens the URL in the user's system browser via `IPlatformService.openExternal(url)` only after an explicit user click on the inline **Sign in** button.
  - When delegating an Orvlet-managed MCP server without an inline external URL, the controller bridges to the existing `mcpOAuthCredentialHost` / MCP OAuth sign-in entry point (`specs/mcp-oauth-storage.md`) without bypassing `signInConsent` or writing plaintext secrets.
  - Stale attempts are fenced by monotonically increasing attempt IDs; cancelling or starting a newer attempt ignores late resolutions from superseded attempts.
  - Logs use `createServiceLogger("external-mcp-signin")` and record only `serverName`, `agentKind`, host/origin classification, and state transitions — never query strings, state tokens, authorization codes, or credentials.

### Timeline UI (`packages/ui/src/v4/McpSignInAction.tsx`)

- Renders inline inside timeline warning/error rows (`ToolCallRow` with `status === "error"`, `AssistantTextRow` auth warnings, and `TurnFailureNotice`) without navigating away from the task.
- Displays the server name, safe destination host (when an `authUrl` is present), an explicit **Sign in** button, and live status transitions (`Signing in…`, `Browser opened — complete sign-in`, `Sign-in failed` with Retry, or `Open MCP settings` when no valid URL was supplied).

### External-Agent OAuth PKCE Loopback Round-Trip (`@orvlet/shared/external-agent-oauth`, `@orvlet/services/credential/externalAgentOAuth`)

When an external agent (Claude Code, Codex, an ACP agent) can only sign in through an OAuth
authorization-code endpoint, Orvlet can perform the browser redirect and loopback callback on its
behalf and hand the resulting token set to the agent's own sign-in bridge. The flow is local-first,
opt-in per sign-in, and never stores external-agent tokens itself.

- **Authorization URL builder (pure, `packages/shared/src/external-agent-oauth.ts`):**
  - Accepts only an `https://` authorization endpoint, or loopback `http://` for a local test
    server; rejects embedded credentials, fragments, control characters and oversized inputs.
  - A redirect URI must be explicit loopback `http://127.0.0.1:<port><path>` (or `localhost` / IPv6
    loopback), with no query, no fragment, an absolute path and no `..` segment.
  - Builds `response_type=code`, `client_id`, exact `redirect_uri`, a caller-supplied 256-bit
    `state`, `code_challenge`, `code_challenge_method=S256`, optional `scope`, `prompt` and `resource`, and
    only allow-listed extra parameters. A reserved parameter (`redirect_uri`, `state`,
    `code_challenge`, `code_challenge_method`, `response_type`, `client_id`, `scope`, `resource`, `prompt`) can never be
    overridden by extra parameters.
  - `code_challenge` is the base64url SHA-256 of a 43–128 character PKCE verifier (RFC 7636 S256);
    the verifier never leaves the process that runs the flow.
- **Ephemeral loopback callback server (`packages/services/src/credential/externalAgentOAuth.ts`, `externalAgentOAuthCallback.ts`):**
  - Binds `127.0.0.1` on port `0` only (never `0.0.0.0`), at the exact callback path, for one
    transaction; the port is chosen by the OS and the resulting callback URL is the one placed in
    the authorization request.
  - Accepts only HTTP `GET` (`405 Method Not Allowed` for any other method), requires `Host` to
    strictly equal `127.0.0.1:<port>` (DNS-rebinding protection), rejects raw `request.url` path
    traversal sequences (`..`, `%2e%2e`, backslashes, multiple leading slashes) prior to URL
    normalization, and requires the raw pathname to match the registered callback path exactly.
  - Compares `state` byte-for-byte against the 256-bit value generated for this transaction.
    A wrong state, wrong method, invalid Host, wrong path or unknown query gets a static
    `400`/`404`/`405` with no reflected input and leaves the transaction pending, so a stale browser
    tab can never cancel or hijack a live sign-in. A matching `error` response (for example
    `access_denied`) is refused without waiting for the timeout.
  - The first matching callback wins; every later request is refused. The server is always closed in
    a `finally` block, including timeout, cancellation, denial, browser-launch failure, and exchange
    failure, so no port is left listening. Timeout and abort settlement never emit unhandled promise
    rejections even if `onAuthorizationUrl` or `openExternal` throws, rejects, or returns
    `{ opened: false }`, and `options.signal?.aborted` is re-checked after starting the callback
    listener and browser handoff so an abort during startup never hangs waiting for the timeout.
  - Timeout (`timeoutMs`, default 5 minutes) and an `AbortSignal` both settle the transaction as
    `timeout`/`cancelled`, clear the timer and close the listener exactly once.
  - `createExternalMcpSignInController` (`externalMcpSignIn.ts`) wires the hardened PKCE OAuth flow
    (`runExternalAgentOAuth`) into the production managed/PKCE sign-in path with per-fingerprint
    `AbortController` cancellation so cancelling or superseding an attempt aborts the in-flight PKCE
    transaction and shuts down its loopback listener cleanly.
- **Token exchange and handoff:** the authorization code is exchanged at the token endpoint with
  `grant_type=authorization_code`, the exact `redirect_uri`, the public `client_id` and the PKCE
  verifier (no client secret). The response is size-bounded and validated; an `error` response or a
  non-string `access_token` fails the transaction. On success the token set is passed once to the
  caller's `handoff` callback (the agent's own sign-in bridge) and is never returned in the flow
  outcome, persisted by Orvlet or written to a log.
- **Zero-secret logging:** logs contain only the agent kind, server name, destination origin,
  transaction status and a stable failure category. They never contain the authorization URL's
  query, `state`, PKCE verifier or challenge, authorization code, access token or refresh token.
  Errors shown to the user are fixed, sanitized strings with no reflected server input.

### Verification

- `packages/shared/test/externalAgentOAuth.test.ts`: pure URL builder and validators (HTTPS and
  loopback rules, credential/fragment rejection, reserved-parameter protection, S256 shape, state
  bounds, safe error text).
- `tests/external-agent-oauth-row3262.test.ts`: a real loopback HTTP fixture that receives the
  browser redirect, checks the PKCE `code_challenge` against the `code_verifier` presented at the
  token endpoint, completes the handoff, proves a wrong `state` is refused while the transaction
  stays pending, and proves timeout, cancellation and success all shut the callback server down.
  It also asserts no token, code, verifier or state value appears in captured logs.

## 2. Unified Auxiliary-Thread Viewer & Side-Chat `@`-Reference

### Unified Side-Pane Viewer (`packages/ui/src/app-shell/UnifiedAuxThreadViewer.tsx`)

- `SelectionSideChatPane` and `SubagentSessionSidePane` share a unified auxiliary-thread chrome (`UnifiedAuxThreadViewer`) rendered inside `AnimatedSidePanePanel`.
- Header bar provides:
  - A segmented switcher / dropdown across all open auxiliary thread tabs in the current workspace scope: **Side Chats**, **Subagents**, and **Linked Tasks** (workflow runs / sibling sessions).
  - A **Back to parent thread** button returning focus cleanly to the parent task (`parentSessionId` / `rootSessionId`) in the main conversation pane.
  - For side chats, an **Add to chat** button that attaches a bounded `@side-chat` reference chip to the parent task's composer draft.

### Side-Chat `@`-Reference & Ask-First Boundary

- `packages/ui/src/lib/sideChatReference.ts` maintains a workspace-identity-scoped (`workspaceIdentity?.trim() || workspacePath`) registry of active side chats for a parent session and builds bounded context summaries (title, child session ID, and up to 1,200 characters of truncated summary excerpt).
- Users can reference a side chat in the main task composer either via the side-pane **Add to chat** button or by typing `@side-chat` in the composer mention panel (`packages/ui/src/mentions/providers/sideChatMentionProvider.ts`).
- Selecting a side chat attaches a removable `SideChatReferenceChip` (`packages/ui/src/v4/composer/SideChatReferenceChip.tsx`) to the composer draft.
- **Ask-first invariant (preserved from rows 3199/3207)**: attaching a side-chat reference or clicking **Add to chat** ONLY stages a chip in the parent composer draft and focuses the composer. It **never** dispatches `sendText`, mutates the parent transcript, or auto-sends without the user's explicit submission.
- On user submit, `composerPromptContexts.ts` serializes `sideChatReferences` into a structured block at the prompt tail and parses it back cleanly when rendering the sent user message row.

## 3. Composer, Reading & Task/Sidebar Ergonomics Bundle

### 3.1 Non-Blocking Send While Attachments Upload

- State helper: `packages/ui/src/v4/composer/pendingUploadSend.ts` and hook `packages/ui/src/v4/composer/usePendingUploadSend.ts`.
- Composer submission distinguishes **uploading** attachments (`queued`, `waitingSession`, `uploading`, `committing`) from **failed** attachments (`failed`).
- While one or more attachments are uploading (and none have failed), the Send action remains enabled. Submitting stages a `PendingUploadSend` snapshot capturing the draft text, structured prompt contexts, model override, and the frozen set of staged attachment IDs.
- An inline status banner appears above the composer showing upload progress ("Sending once uploads finish…") with an explicit **Cancel send** button.
- Once every staged attachment ID reaches `ready`, the staged send dispatches automatically through the standard submission path (once only; guarded against duplicate dispatch).
- If any staged attachment transitions to `failed` or is removed before completing, the pending send cancels cleanly, restores the draft text/chips without losing user input, and surfaces a clear error message.

### 3.2 `@model` Composer Mentions

- Mention provider: `packages/ui/src/mentions/providers/modelMentionProvider.ts`; override state & chip: `packages/ui/src/v4/composer/modelMentionOverride.ts` and `ModelOverrideChip.tsx`.
- Typing `@model` (or `@model <query>`) in the composer opens a lightweight filtered list of enabled models from the workspace's active `ModelSelectionView`.
- Selecting a model attaches a removable `ModelOverrideChip` to the current composer draft (and clears the `@model…` trigger text) without sending.
- On submit, the chosen `ModelSelection` is passed as the per-message `modelSelection` override for that send only and then cleared from the composer chip tray so subsequent messages continue using the task's normal model unless overridden again.

### 3.3 Hover Reply Inset Quote Cards

- Data & serialization: `packages/ui/src/lib/quoteReplyContext.ts`; chip UI: `packages/ui/src/v4/composer/QuoteReplyChip.tsx`.
- Hovering an assistant message row reveals a **Reply** action in `ConversationAssistantTextActions` (`ConversationRowView.tsx`).
- Clicking **Reply** inserts a bounded inset `QuoteReplyChip` (author label, row reference, truncated quote excerpt) into the composer draft and focuses the editor (never auto-sends).
- Multiple quote replies can be attached and removed individually. `composerPromptContexts.ts` serializes quote replies into a fenced structured block on send and parses them back for clean inset quote display on sent user message rows.

### 3.4 Copy Snapshot Chips Across Composers

- Shared codec: `@orvlet/shared/composer-context-clipboard` (`packages/shared/src/composer-context-clipboard.ts`).
- UI snapshot helper: `packages/ui/src/v4/composer/copySnapshot.ts` wired into `PromptClipboardPlugin.tsx` and `ConversationComposer.tsx`.
- Copying composer content (or using the snapshot copy payload) writes:
  - `text/plain`: readable text plus inline Markdown representations so pasting outside Orvlet remains clean and human-readable.
  - Custom clipboard payload (`application/x-orvlet-composer-snapshot+json`) encoding versioned structured chips: file mentions, conversation selections, quote replies, side-chat references, and code comments (bounded to safe size limits and schema-validated on paste).
- Pasting into any Orvlet task composer (same task or another task in the same/different workspace) validates the snapshot schema, restores compatible structured chips alongside the pasted text, and drops malformed or oversized payloads gracefully without breaking plain-text paste.
- File chips come from live editor mentions and the paths of path-backed attachments. The clipboard carries file references without copying attachment bytes. A snapshot identifies the source workspace so file paths are only restored as live mentions in the same workspace identity. The paste stages conversation selections as excerpts in the receiving draft's existing workspace and task scope, using its deduplication and selection limits.

### 3.5 In-Place `/clear` Fresh Provider Session

- Protocol: `commandPayloadSchemas.compact` (`packages/shared/src/orvlet-protocol-v4/command.ts`) gains an optional `mode: z.enum(["summarize", "clear"]).optional()` field (default `"summarize"` for full backwards compatibility).
- Runtime (`apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/commands/handlers/manual-compact-handlers.ts` and `apps/orvlet-cli/packages/core/src/runtime/methods/compact.ts`):
  - When `mode === "clear"` (triggered by `/clear`), the runtime performs an in-place durable fresh-context cut without calling a summarization model: bumps `promptCacheGeneration`, clears `readFileState` and `pluginInstructions`, writes a durable `CompactBoundary` + `CompactCompleted` timeline event with `reason: "strategy:clear"`, and replaces in-memory `messageHistory` with the fresh-session prefix marker.
  - All prior transcript rows remain intact on disk and visible above the divider in the UI.
  - CommandInbox admission, `compactOperationLock`, and busy/queue barrier semantics apply identically to `/compact`.
- UI (`slashCommands.ts`, `SessionPane.tsx`, `ConversationRowView.tsx`):
  - Typing `/clear` (with no attachments) is parsed as a visible slash command (`kind: "clear"`) and also listed in the `/` command menu.
  - Dispatches `compact` with `{ mode: "clear" }` through the v4 command channel.
  - Renders a distinct horizontal context-reset divider (`Context cleared — fresh session`) for `timelineMarker` rows where `marker.type === "compact" && marker.strategy === "clear" && marker.status === "success"`.

#### 3.5.1 `/clear` Lineage-Boundary Guards Across Fork, Merge-Back, and Scheduled Fresh Turns (row 3301)

- **Single pure domain guard (`packages/services/src/context-transfer/clearLineageBoundary.ts`, exported via `@orvlet/services/context-transfer/clearLineageBoundary` and `@orvlet/services`):**
  - Establishes an explicit `/clear` context boundary whenever a thread records a completed in-place `/clear` marker (`strategy: "clear"` with `status: "success"`, `reason: "strategy:clear"`, `clearMarker: true`, or a started non-cancelled non-scheduled `freshContext: true` run). Queued, failed, or cancelled-before-start clears never advance the boundary.
  - **Scheduled fresh runs are isolated side conversations (`isScheduledFreshRun`):** A scheduled run with `freshContext: true` (identifying a `scheduledTaskId` / `automationId`) receives an empty prior-history slice (`items: []`) so no pre-clear or prior-thread messages/secrets cross into it, and it never advances the thread's own `/clear` boundary or drops an unapplied fork transfer.
  - **Strict post-`/clear` slicing (`sliceContextAfterClearBoundary`):** Pending forks, merge-back summaries, and state-file handoffs slice strictly after the latest effective `/clear` boundary (and exclude scheduled fresh side-conversation entries by default). Pre-clear messages, tool outputs, attachments, and secrets never leak across the boundary. When a cleared thread or fork has no post-`/clear` items, fork preparation yields an empty context slice and merge-back summary preparation returns `null` (`hasContent: false`) instead of falling back to pre-clear history.
  - **Branch tree merge-back:** Read the fork's active protocol messages before flattening visible text for comparison. Only completed clear markers (`strategy:clear` on a context-compaction timeline or the corresponding persisted compaction part) cut the merge source. Failed, interrupted and unfinished markers and ordinary summaries leave eligible results intact. Compare the remaining fork entries against the parent's full visible transcript so inherited replies stay excluded even if the parent has since cleared. Quote only changed assistant results. An empty slice leaves the composer unchanged. Omit a potentially pre-clear fork title from the quoted note after a cut. The read-only branch comparison and visible history retain earlier turns.
  - **Scheduled turns in branch transfers:** A fresh scheduled provider cut persists `reason: "scheduled:fresh"` on the hidden compact summary's compaction part. Exclude that turn from merge-back while retaining eligible user-directed results on both sides. Scheduled cuts keep the provider restart and hydration rules in `specs/scheduled-tasks.md`. They never count as a user `/clear` for transcript transfer. A user writing the marker text cannot create a boundary.
  - **Pending transfer admission guards (`evaluateClearTransferGuard`):**
    - Rejects multiple pending merge-back transfers from distinct fork sources on the same thread.
    - Rejects starting a `/clear` or `freshContext` turn while a pending merge-back transfer has not yet been applied (`"Send a message without /clear to apply the merged context first."`).
    - Rejects starting a scheduled `freshContext` turn while a pending fork transfer is still being applied (`"A fresh session can't start while a fork or merge is still being applied."`).
    - Allows an explicit user `/clear` (non-scheduled) to supersede an unapplied pending fork transfer so pre-clear fork context cannot inject after `/clear`.
  - **Workspace identity isolation:** Every context-transfer check compares canonical workspace identity (`workspaceIdentity?.trim() || workspacePath`) and rejects cross-workspace transfers even when filesystem paths match.
  - **Wiring (`packages/services/src/session/stateFileHandoffService.ts`):** `StateFileHandoffService` exposes boundary-aware transcript slicing via `prepareClearGuardedHandoffMessages` so state-file handoffs respect `/clear` boundaries without altering existing file confinement or `0600` permissions.
  - **Verification (`packages/services/test/clearLineageBoundary.row3301.test.ts`):** Covers `/clear` boundary detection, queued/cancelled clear non-advancement, scheduled fresh side-conversation isolation, fork/merge-back strict post-clear slicing with secret non-leakage, pending fork/merge-back transfer guards, workspace identity mismatch rejection, and `StateFileHandoffService` wiring.

### 3.6 "Hide Tool Calls" Reading Toggle

- State: `hideToolCalls: boolean` (default `false`) added to `ChatReadingSettings` (`packages/ui/src/v4/chatReadingSettings.ts`) and persisted per-viewer in `useChatReadingStore` (`packages/ui/src/store/chatReadingStore.ts`), normalizing invalid stored values to `false` without resetting other reading preferences.
- Control: toggle switch/segment in `ChatReadingMenuSection.tsx` ("Tool calls: Show / Hide").
- Filtering (`filterRowsForHideToolCalls(rows)` in `packages/ui/src/v4/transcriptViews.ts`, applied in `SessionPane.tsx` alongside `transcriptView`):
  - When enabled, hides intermediate `toolCall` rows and `hookInvocation` rows.
  - **Always keeps visible**:
    - `userInput`, `assistantText`, `turnHeader`, `artifact`, `timelineMarker`, `subagent` rows.
    - `toolCall` rows that represent user-facing interactive or visual surfaces: pending approval (`status === "pendingApproval"` or `approvalInteractionId`), `AskUserQuestionAsync`, inline visual replies (`isInlineVisualReplyToolRow`), `AnswerCard` (`toolName === "AnswerCard"`), `PreviewMockup` (`toolName === "PreviewMockup"`), and error tool rows carrying an actionable MCP OAuth sign-in prompt.

### 3.7 Move Scheduled Task to Another Thread (With Back-Links)

- Shared contract: `@orvlet/shared/scheduled-task-move` (`packages/shared/src/scheduled-task-move.ts`) and `OrvletAutomation` / `OrvletAutomationUpdateParams` (`packages/shared/src/automation-types.ts`).
- Persistence: SQLite migration `0027_automation_target_move` adds nullable `previous_target_task_id TEXT` and `target_task_moved_at INTEGER` columns to `automations`.
- Service & Repo (`AutomationRepo.update`, `AutomationService.update`):
  - Accepts `targetTaskId?: string | null` on updates for non-runner, non-idle, non-agent-profile automations.
  - Validates that a non-empty `targetTaskId` differs from invalid whitespace, updates `target_task_id`, preserves the old `target_task_id` in `previous_target_task_id` and records `target_task_moved_at = now` whenever the target thread changes (keeping `previous_target_task_id` intact if moved from an existing thread, and rotating `context_revision` so stale in-flight context operations are fenced).
  - Enforces single-project constraints: binding to a thread rejects `extraProjects` and `baseBranch` conflicts using the existing repository invariants.
- RPC & Store: wired through `orvletAgentPluginParams.ts`, `orvletAgentService.ts`, and `useAutomationManagementStore`.
- UI (`packages/ui/src/settings/AutomationMoveThreadControl.tsx` inside `AutomationEditView.tsx`):
  - Allows picking another task in the automation's workspace (or detaching to a standalone schedule) with clear current-thread and previous-thread back-link buttons to jump straight to either thread.

### 3.8 Sidebar Folder Drag-and-Drop to Add Project

- Pure validation & extraction helper: `packages/ui/src/WorkspaceSidebar/sidebarFolderDrop.ts`.
- Accepts OS file-manager drops (`Files` / `text/uri-list`) onto `WorkspaceSidebar`, ignoring internal Orvlet workspace file drags (`WORKSPACE_FILE_DRAG_MIME`) and non-file drags.
- Resolves local paths via `platform.getPathForFile(file)` (or `file://` URI fallback for synthetic/browser tests) and validates every dropped path via `IFileService.stat({ path })` (`isDirectory === true`).
- Rejects regular files, non-existent paths, or remote URLs with a concise warning toast; adds/opens valid dropped folders via `onOpenProjectFolderPath` wired from `Root.tsx` (`handleSelectProject`).

### 3.9 Delete Archived Tasks From Archive View

- `WorkspaceArchivedTasksFlatSection.tsx` and `DeleteAllArchivedTasksButton.tsx` own archive deletion in the Archive sidebar view.
- Every destructive action requires explicit confirmation via `useConfirmDialog`:
  - Per-row delete names the specific archived task title in the confirmation dialog.
  - Multi-select checkboxes allow selecting multiple archived tasks across local and remote workspaces and invoking **Delete selected (N)** with a single explicit confirmation dialog naming the count and delete mode (Trash vs permanent delete).
  - **Delete all** retains its existing explicit confirmation flow.
- Deletions route through `deleteTaskRecoverably`, respect each task's `workspaceIdentity?.trim() || workspacePath`, and remove deleted tasks cleanly from task caches without flickering or unarchiving.

## State Ownership Summary

| Capability | Authoritative Owner | Scope |
| --- | --- | --- |
| External MCP sign-in attempt state | `ExternalMcpSignInController` (`packages/services/src/credential/externalMcpSignIn.ts`) | In-memory per-window attempt lifecycle; OAuth tokens stay in `mcpOAuthCredentialHost` or external agent |
| Auxiliary thread tabs | `workspaceSidePane` / `WorkspaceShellLayout` | Per workspace scope (`workspaceKey`) |
| Side-chat references & quote replies | Composer draft hooks (`useSideChatReferences`, `useQuoteReplyContexts`) | Per task composer draft; serialized into user message on explicit submit |
| Pending upload send | `usePendingUploadSend` | Per task composer draft; cleared on dispatch, cancel, or failure |
| `@model` per-message override | Composer local draft state | Cleared after single message submit |
| Hide tool calls toggle | `useChatReadingStore` | Per viewer (`localStorage`) |
| `/clear` fresh context cut | Core runtime (`AgentRuntimeInternal`) + session store | Durable per-session `CompactBoundary` |
| Automation `targetTaskId` + back-link | `AutomationRepo` (`tasks-index.sqlite`) | Durable per `automationId` within `workspaceKey` |

## Verification

- `packages/shared/test/externalMcpSignIn.test.ts`: parser detection across Claude Code, Codex, ACP warnings and strict URL validation.
- `packages/shared/test/composerContextClipboard.test.ts`: structured snapshot chip serialization, validation, and degradation.
- `packages/shared/test/scheduledTaskMove.test.ts`: scheduled-task move validation and back-link helpers.
- `packages/services/test/externalMcpSignIn.test.ts`: browser launch, managed credential delegation, stale-attempt cancellation, and no-secret logging.
- `packages/services/test/automationMoveThread.test.ts`: SQLite migration `0027_automation_target_move`, `targetTaskId` rebinding, `previousTargetTaskId`/`targetTaskMovedAt` back-links, and `context_revision` fencing.
- `packages/ui/test/wave2dComposerAndThreadErgonomics.test.tsx`: UI & pure-logic tests covering `McpSignInAction`, `UnifiedAuxThreadViewer` + side-chat ask-first `@side-chat` reference, non-blocking upload send, `@model` mention override, hover Reply quote card, copy/paste snapshot chips across composers, `/clear` slash command & context-reset divider, "Hide tool calls" toggle preserving visual/answer/mockup/approval rows, `AutomationMoveThreadControl`, sidebar folder drop validation, and Archive view single + multi-select deletion confirmation.

## Imported shared context

Above the input, the composer identifies an imported context by title without opening its URL.
When the task snapshot identifies a pending import, the user can discard it through the scoped
Protocol v4 command with its exact context ID. The Host owns the import lifecycle and admission
order. A refusal leaves the banner in place, and the composer waits for the updated snapshot to
remove a discarded import. Legacy snapshots without an ID can display the title only.
Browser ambient context continues to come from the scoped Host send path.

## Desktop polish controls

The side-chat viewer owns its local find query and navigation. With focus inside the viewer, Command+F or Control+F opens its bar and consumes the shortcut, and while the bar is open Command+G / Shift+Command+G (and native Edit → Find Next / Find Previous via `requestFocusedAuxThreadFindStep`) step through side-chat matches instead of hijacking the main task find bar. The native Find in Task action delegates to the focused side chat when applicable. Search inserts whitespace at block boundaries and preserves inline text continuity. Composer helper normalization preserves plain-text line breaks, supports explicitly empty multi-select answers, and emits spoken diff and CPU labels. A thread-link preview presents bounded caller-supplied metadata on hover and focus without network access.
