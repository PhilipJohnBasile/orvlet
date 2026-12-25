# Session info side pane

Owner request 2026-10-20. A side pane tab that shows, for one task, where it runs, how full its
context window is, what it is connected to, what it produced and changed, and what is still
running. It is a read-mostly projection of state that other owners already hold; it keeps no task
state of its own and adds no network traffic, telemetry or polling of remote services.

## Opening

- Tab kind `session-info`, one per task (`rootSessionId`), bound to the task like
  `background-tasks` (`specs/side-pane-layout.md`). Tab id
  `session-info:<workspaceKey>:<rootSessionId>` where `workspaceKey = workspaceIdentity?.trim() ||
  workspacePath`, so a remote workspace never shares a tab with a local folder of the same path.
- Entry points: the **Session info** card of the side pane Tools landing and the **Session info**
  item of the side pane add (+) menu. Both are disabled without a task ("Open a task to see its
  session"). Opening requests go through a bridge store consumed only by the workspace whose key
  matches (same pattern as the device screen bridge); a request nobody takes within 10 s is dropped.
- The tab can be popped out like other non-browser tabs.

## Layout

A single scroll column with seven collapsible sections, in this order. Each section has a header
button (`aria-expanded`, `aria-controls`, keyboard Enter/Space) with a chevron and an optional
trailing summary. Expanded state is per-viewer view memory (localStorage, wrapped in try/catch);
all sections start expanded. Chevron and collapse transitions respect reduced motion
(`motion-reduce:transition-none`, and the app-level `data-reduce-motion` CSS rule). Typography uses
the `text-ui-*` scale only: section titles `text-ui-sm font-medium text-foreground-subtle`,
row text `text-ui-sm`, figures `tabular-nums`, paths and tool names `font-mono`.

### 1. Environment

| Row | Source |
|---|---|
| Host | Local workspace: "This Mac" on macOS, "This computer" elsewhere. Remote: the workspace tab's `remoteTarget` header label (`formatRemoteWorkspaceHeaderHostLabel`); if the target is not known, the remote kind from `parseRemoteWorkspaceIdentity` ("SSH host", "WSL", "Docker", "Dev container"). |
| Folder | Folder name plus the path abbreviated with `~` against the host's own home (`useWorkspaceHomePath`, which asks the workspace's host, so a remote home is never the local one). |
| Branch | `gitState.summary.branchName` of the panel's Git state; a detached head shows the short head label from the same summary; not a repository → row omitted. |
| Remote control | A switch bound to the existing desktop setting through `IPlatformService.getRemoteControlState` / `configureRemoteControl` / `onRemoteControlStateChanged` (`specs/remote-control.md`). It uses the same address choice as Settings (saved address, else first LAN, else Tailscale) and is disabled when no address is usable or the platform lacks the API (web). Turning it on may ask for Keychain access exactly as in Settings; nothing new is stored. |
| Settings gear | Opens Settings → Environments (`setPendingSettingsSectionIntent("environments")` + `openSettingsTab`). |

### 2. Context

Read from the task's conversation projection `snapshot.usage.contextWindow` (session lease, no
copy kept):

- **Headline**: `<used%> used`, `<usedTokens> / <maxTokens> tokens`. `usedTokens` is the provider-reported
  prompt token count of the last main-session request (unchanged meaning, `specs/context-and-doctor.md`).
- **Stacked bar and breakdown**. Categories, in order: Messages, System prompt, System tools,
  MCP tools, Skills, Memory files, Autocompact buffer, Free space. Each row shows tokens and percent
  of the window. The first six come from the runtime's per-request character breakdown
  (`contextUsageBreakdown`) and split the measured `usedTokens` in proportion to characters
  (labelled "estimated split", exactly like `/context`):
  - Messages = `messages`
  - System prompt = `system_prompt` + `meta_user_context` + `tool_prompt`
  - System tools = `system_tool_schemas`
  - MCP tools = `mcp_tool_schemas`
  - Skills = `skills`
  - Memory files = `instructions` + `memory`
  - Autocompact buffer = `maxTokens − autoCompactThresholdTokens` when the runtime reports a threshold
    (auto-compaction enabled); omitted otherwise.
  - Free space = `maxTokens − usedTokens − buffer`, never below 0; past the threshold the buffer is
    capped at what is left of the window.
  A category with 0 tokens is omitted. Without a breakdown (no reply yet, after compaction, an older
  runtime) only the total, the buffer and free space are shown with "Breakdown appears after the next
  reply." Nothing is estimated in the UI.
- **MCP server instructions** are not a category: Orvlet does not put MCP server instructions into
  the prompt, so there is nothing to measure. It is not shown.
- **MCP tools list** (expandable): per offered MCP tool, its server and estimated schema tokens, from
  `contextUsageDetail.mcpTools`.
- **Deferred tools** (separate, expandable): tools held behind ToolSearch for that request
  (`contextUsageDetail.deferredTools`) with their schema tokens; they are not in the context and do
  not count toward used tokens.
- **On-demand skills** (separate, expandable; row 2423): when `skills.onDemand` selects skills
  (`specs/skill-on-demand-loading.md`), each selected skill with the tokens its instructions would cost in
  every request (`contextUsageDetail.onDemandSkills`); the title adds the total kept out. Hidden when no
  skill is selected.
- **Memory files list**: each instruction file (`AGENTS.md`, user defaults, overrides) and the project
  memory index (`MEMORY.md`) with estimated tokens, from `contextUsageDetail.memoryFiles`. Paths are
  `~`-abbreviated.
- **Tokens until auto-compact**: `max(0, autoCompactThresholdTokens − usedTokens)`, shown only when a
  threshold is reported.
- **Compact now**: sends the existing `compact` command for the task (`createCommandEnvelope({type:
  "compact"})`, the same command `/compact` sends; CommandInbox admission and ordering are unchanged).
  Disabled while a compaction runs (`snapshot.control.activeWorks` has `compact`) or when the task
  has no context usage yet. Rejections show the same toasts as `/compact` (duplicate, running);
  acceptance while a turn runs says it was queued.

#### Runtime measurement (`contextUsageDetail`)

Added in the runtime, never in the UI. On each main-session `model_complete` the runtime adds
`contextUsageDetail` (`ModelCompletePayload`, `apps/orvlet-cli/packages/contracts`):

```ts
interface ContextUsageDetailItem { name: string; tokens: number; serverName?: string; path?: string }
interface ContextUsageDetail {
  autoCompactThresholdTokens: number | null; // null when auto-compaction is disabled
  mcpTools: ContextUsageDetailItem[];
  deferredTools: ContextUsageDetailItem[];
  memoryFiles: ContextUsageDetailItem[];
}
```

- `autoCompactThresholdTokens` is `getAutoCompactThreshold` with the same config the auto-compact
  decision uses (model context window, `config.compact`, normal-request output budget). It is null
  when `config.compact.enabled === false`.
- Token figures are the runtime's estimator (`orvlet.estimateTokens.v1`), the same numbers the
  `context_usage_snapshot` debug log records. Lists are sorted by tokens, descending, and capped at
  200 entries each.
- Tools declared with `deferLoading` (deferred-activation providers) are listed as deferred, not as
  MCP or system tool schemas, in both the detail and the character breakdown, because their schemas
  are not in the prompt until loaded.
- Memory files come from the combined user-context section's per-file parts
  (`ContextSection.files`); nested `AGENTS.md` reminders appear as one item with their count.
- The v4 product projection copies it to `snapshot.usage.contextWindow.detail` and sets
  `autoCompactThresholdTokens` from it. Compaction success drops `breakdown` and `detail` (they
  described the old prompt) but keeps the threshold. Old events without the field leave the previous
  threshold (null by default) and no detail.

### 3. Connectors

Connected MCP servers for the workspace, from `mcpSyncService.listWorkspaceMcpServerStatuses({mode:
"status"})` (status only, never connects) and the task's `snapshot.config.disabledMcpServers`, joined
with `buildTaskConnectorRows`. Each row: status dot (`StatusDot`: connected green, connecting amber
spinning, failed/untrusted red, disconnected/disabled muted) plus a text status so color is never the
only signal, and the tool count when reported. The task's runtime holds its own MCP connections, which
the status-only Host read does not see; when the task's last request carried tools of a server
(`contextUsageDetail.mcpTools`/`deferredTools`), the row says "Connected for this task" with that tool
count instead of the Host's status. Read once when the section is shown and again on the
manual refresh button; no polling. A gear opens Settings → MCP. Rows also offer Disable or Enable in this chat, Reconnect, Sign in and Edit (`specs/mcp-chat-controls.md`).

### 4. Outputs

The task's recorded outputs (`ITaskOutputService.listTaskOutputs` via `useTaskContextData`). Up to 5
rows, then **Show more** reveals the rest (and **Show less**). A row opens the output the same way the
Outputs dialog does: artifacts through the artifact opener, links in the embedded browser, files in
the code viewer, with the same confirmation for a path outside the project. Deleted outputs are listed
but not openable.

### 5. Changes

Task-scoped totals from `useTaskContextData().changes`: `+added −removed` over `fileCount` files,
with diff tokens (`text-diff-added`/`text-diff-removed`). **Review** opens the Changes pane.
**Create PR** opens the existing Create pull request dialog (`GitPanePullRequest.tsx`,
`gitService.createPullRequest`), prefilled from the branch; nothing is posted until the user confirms
there. Hidden for remote-less or non-repository workspaces only by the dialog's own errors; the
button is disabled when the workspace is not a Git repository.

### 6. Servers

Running `server` runs of the project's environment (`useProjectEnvironment`, local workspaces), with
name, URL (opens in the embedded browser) and a **Stop** button (`cancelRun`, the same call as the
Background tasks pane). Remote workspaces show "Servers are listed for local projects." Background
commands the task started are listed under Background tasks, not here.

### 7. Background tasks

`buildBackgroundTasksModel` over the same snapshot inputs as the Background tasks pane, without
environment runs (shown under Servers): running commands, agents, workflows and monitors with live
elapsed time (1 s ticker only while visible and something runs) and **Stop** (the same
`cancelBackgroundWork` command). Up to 5 running rows, **Show more** for the rest, a `<n> finished`
count, and **Open** to open the full Background tasks pane.

## Ownership and invariants

- No second owner: the pane reads the conversation projection through a lease, services through
  hooks and platform operations through `IPlatformService`. It never imports repositories or runtime
  implementations and performs no synchronous I/O.
- Stops and compaction reuse the existing commands; owner/lease routing and CommandInbox admission
  are unchanged.
- Nothing is invented: every number is measured by the runtime, the provider or a service; when a
  value is unavailable the row is omitted or says so.
- Logging uses the UI logger without paths, tool arguments or credentials.

## Tests

- `apps/orvlet-cli/packages/core/test/context-usage-detail.test.ts`: threshold, deferred, MCP and
  memory file detail.
- `apps/orvlet-cli/packages/bootstrap/test/session-info-context-detail.test.ts`: the projection's
  `detail` and threshold.
- `packages/ui/test/sessionInfoModel.test.ts`: tab open/dedupe/scope, category mapping, buffer, free
  space, omission rules, connector presentation.
- `packages/ui/test/sessionInfoSidePane.test.tsx`: rendering, collapsible keyboard semantics,
  Compact now and Stop commands, Show more.
- Real app: `tests/fixtures/session-info-pane-real-app.mjs`, light and dark screenshots under
  `docs/parity-workstreams/receipts/session-info-panel-20261020/`.
